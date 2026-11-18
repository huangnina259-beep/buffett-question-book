import { MAX_QUOTE_PUNCTUATION_NORMALIZATIONS, MAX_QUOTE_PUNCTUATION_TEXT_LENGTH } from "../pilot-types";
/** Server-only paid inference. One planner/writer/editor (or legacy reviewer) pipeline per session-scoped cache key. */
import { env } from "cloudflare:workers";
import { and, eq, lt, lte, or, sql } from "drizzle-orm";
import { getDb } from "../../db";
import { generationBudget, generationJobs } from "../../db/schema";
import { buildGenerationPrompt, parseGenerationResponse, GENERATION_PROMPT_VERSION } from "../generation-prompt";
import { LIVE_EVIDENCE_VERSION } from "../retrieved-evidence";
import { buildQueryPlanPrompt, parseQueryPlanResponse, QUERY_PLAN_VERSION } from "../query-plan";
import { GenerationValidationError, type GeneratedAnswer } from "../generation-contract";
import { buildGroundingReviewPrompt, parseGroundingReview, GROUNDING_REVIEW_VERSION } from "../grounding-review";
import { callChatCompletion, ProviderError, type ProviderUsage, type ChatMessage } from "../model-provider";
import { readProviderConfig, readStageProfile, type StageProfile, type ProviderConfig } from "../provider-config";
import { buildSourceEditorPrompt, SOURCE_EDITOR_VERSION } from "../source-editor";
import type { PilotResult, GenerationTimings, GenerationStageTiming } from "../pilot-types";

// All stages are bounded at 120s. The recovery lease also covers orchestration.
export const GENERATION_LEASE_MS = 390_000;
const MAX_PLAN_REQUEST_BYTES = 12_000;
const MAX_REQUEST_BYTES = 120_000;
const MAX_RAW_DRAFT_CHARACTERS = 60_000;
// This stable ledger ID is deliberately independent of release/prompt version.
const BUDGET_ID = "private-source-grounded-trial";
const MAX_TOTAL_ATTEMPTS = 10_000;
const MAX_DAILY_ATTEMPTS = 1_000;
const MAX_BUDGET_CNY = 1_000;
export type GenerationPayload = Pick<PilotResult, "kind" | "answer" | "references" | "message" | "retryAfterMs" | "generation" | "timings">;

type LiveConfig = { provider: ProviderConfig; attempts: number; dailyAttempts: number; microCny: number;
  sourceEditor: boolean; stages: { planner: StageProfile; writer: StageProfile; reviewer: StageProfile; editor: StageProfile } };
function boundedInteger(value: string | undefined, fallback: number, maximum: number) {
  const result = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(result) || result < 1 || result > maximum) throw new Error("Invalid generation limit.");
  return result;
}
export function liveConfigFrom(values: Record<string, string | undefined>): LiveConfig | null {
  const provider = readProviderConfig(values);
  if (!provider) return null;
  if (provider.protocol !== "chat-completions" || provider.baseURL !== "https://openapi.wtsht.cn/v1") throw new Error("The provider endpoint is not verified.");
  if (values.SOURCE_EDITOR_ENABLED !== undefined && !["true", "false"].includes(values.SOURCE_EDITOR_ENABLED)) throw new Error("Invalid editor configuration.");
  const amount = values.MODEL_TOTAL_BUDGET_CNY === undefined ? 5 : Number(values.MODEL_TOTAL_BUDGET_CNY);
  if (!Number.isFinite(amount) || amount <= 0 || amount > MAX_BUDGET_CNY) throw new Error("Invalid generation budget.");
  const sourceEditor = values.SOURCE_EDITOR_ENABLED === "true";
  const planner = readStageProfile(values, "planner", provider.model);
  const writer = readStageProfile(values, "writer", provider.model);
  // Inactive stages never block an otherwise complete active configuration.
  const reviewer = sourceEditor ? writer : readStageProfile(values, "reviewer", provider.model);
  const editor = sourceEditor ? readStageProfile(values, "editor", provider.model) : writer;
  return { provider, sourceEditor, stages: { planner, writer, reviewer, editor },
    attempts: boundedInteger(values.MODEL_TOTAL_REQUEST_LIMIT, 20, MAX_TOTAL_ATTEMPTS),
    dailyAttempts: boundedInteger(String(provider.dailyRequestLimit), 20, MAX_DAILY_ATTEMPTS), microCny: Math.floor(amount * 1_000_000) };
}
function config() {
  const values = Object.fromEntries(Object.entries(env as unknown as Record<string, unknown>).filter(([, value]) => typeof value === "string"));
  return liveConfigFrom(values as Record<string, string>);
}
export function generationEnabled() {
  try { return config() !== null; } catch { return false; }
}
async function digest(value: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
/** Client wait includes orchestration and final delivery; not a latency promise. */
export function generationDeadlineMs() {
  try {
    const active = config();
    return active ? active.stages.planner.timeoutMs + active.stages.writer.timeoutMs +
      (active.sourceEditor ? active.stages.editor.timeoutMs : active.stages.reviewer.timeoutMs) + 45_000 : 150_000;
  } catch { return 150_000; }
}
export function reservedMicroCny(messageBytes: number, maxOutputTokens = 4096, inputRate = 2, outputRate = 4) {
  return Math.ceil(((messageBytes + 4096) * inputRate + maxOutputTokens * outputRate) * 1.5);
}
function stageRequest(profile: StageProfile, messages: ChatMessage[], signal?: AbortSignal) {
  return { model: profile.model, messages, maxTokens: profile.maxTokens, timeoutMs: profile.timeoutMs, stream: true,
    ...(profile.jsonObject === undefined ? {} : { jsonObject: profile.jsonObject }),
    ...(profile.enableThinking === undefined ? {} : { enableThinking: profile.enableThinking }),
    ...(profile.reasoningEffort === undefined ? {} : { reasoningEffort: profile.reasoningEffort }), signal };
}
/** Match the adapter payload, including only explicitly opted-in provider flags. */
function requestBytesFor(profile: StageProfile, messages: ChatMessage[]) {
  return new TextEncoder().encode(JSON.stringify({ model: profile.model, messages, max_tokens: profile.maxTokens,
    stream: true, stream_options: { include_usage: true },
    ...(profile.jsonObject ? { response_format: { type: "json_object" } } : {}),
    ...(profile.enableThinking === undefined ? {} : { chat_template_kwargs: { enable_thinking: profile.enableThinking } }),
    ...(profile.reasoningEffort === undefined ? {} : { reasoning_effort: profile.reasoningEffort }) })).byteLength;
}
function aggregateUsage(stages: (ProviderUsage | undefined)[]): ProviderUsage | undefined {
  if (!stages.length) return undefined;
  if (stages.some(usage => !usage?.reported || usage.inputTokens === null || usage.outputTokens === null)) {
    return { inputTokens: null, outputTokens: null, totalTokens: null, reported: false };
  }
  const inputTokens = stages.reduce((sum, usage) => sum + usage!.inputTokens!, 0);
  const outputTokens = stages.reduce((sum, usage) => sum + usage!.outputTokens!, 0);
  return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, reported: true };
}
class GroundingReviewValidationError extends Error {}
class QueryPlanValidationError extends Error {}
class EvidencePreparationError extends Error {}
const MAX_DIAGNOSTIC_BYTES = 32 * 1024;
type PrivateDiagnosticInput = {
  model: string;
  failureCode: string | null;
  planner: ReturnType<typeof parseQueryPlanResponse> | null;
  selection: { bundleHash: string; contextIds: string[] } | null;
  draft: GeneratedAnswer | null;
  groundingVerdict: ReturnType<typeof parseGroundingReview> | null;
  stageUsage: Record<"planning" | "writer" | "reviewer", { attempted: boolean; usage: ProviderUsage | null }> & { editor?: { attempted: boolean; usage: ProviderUsage | null } };
  rawDraft?: string | null;
  editedAnswer?: GeneratedAnswer | null;
  rawEditedAnswer?: string | null;
  profiles?: LiveConfig["stages"];
  sourceEditor?: boolean;
};
/** Private storage only. Retain bounded answer text and parsed diagnostics, never prompts, reasoning-channel text or credentials. */
export function serializeGenerationDiagnostics(input: PrivateDiagnosticInput, providerSecret: string): string {
  const retention: { completeWithinScope: boolean; omittedFields: { field: string; reason: string; originalUtf8Bytes?: number }[]; redactedFields: string[] } = {
    completeWithinScope: true, omittedFields: [], redactedFields: [],
  };
  const redact = (value: unknown, field: string): unknown => {
    if (typeof value === "string") {
      if (providerSecret && value.includes(providerSecret)) {
        retention.completeWithinScope = false;
        retention.redactedFields.push(field);
        return value.split(providerSecret).join("[REDACTED_PROVIDER_CREDENTIAL]");
      }
      return value;
    }
    if (Array.isArray(value)) return value.map((item, i) => redact(item, `${field}[${i}]`));
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redact(item, field ? `${field}.${key}` : key)]));
    return value;
  };
  // Explicit projection prevents accidental future addition of raw provider data.
  const stage = (value: PrivateDiagnosticInput["stageUsage"]["writer"]) => ({
    attempted: value.attempted,
    usage: value.attempted ? { inputTokens: value.usage?.inputTokens ?? null, outputTokens: value.usage?.outputTokens ?? null,
      totalTokens: value.usage?.totalTokens ?? null, reported: value.usage?.reported === true } : null,
  });
  const draft = input.draft ? { title: input.draft.title, lead: input.draft.lead, sections: input.draft.sections, reference_keys: input.draft.reference_keys,
    ...(input.draft.prompt !== undefined ? { prompt: input.draft.prompt } : {}),
    ...(input.draft.prompt_refs !== undefined ? { prompt_refs: input.draft.prompt_refs } : {}),
    ...(input.draft.next !== undefined ? { next: input.draft.next } : {}),
  } : null;
  const parsed = redact({ model: input.model, failureCode: input.failureCode,
    planner: input.planner ? { inScope: input.planner.inScope, queries: input.planner.queries, usePreviousQuestion: input.planner.usePreviousQuestion } : null,
    selection: input.selection ? { bundleHash: input.selection.bundleHash, contextIds: input.selection.contextIds } : null,
    draft, groundingVerdict: input.groundingVerdict ? { supported: input.groundingVerdict.supported, issues: input.groundingVerdict.issues, issueCount: input.groundingVerdict.issues.length } : null,
    stageUsage: { planning: stage(input.stageUsage.planning), writer: stage(input.stageUsage.writer), reviewer: stage(input.stageUsage.reviewer), ...(input.stageUsage.editor ? { editor: stage(input.stageUsage.editor) } : {}) },
    ...(input.sourceEditor ? { rawDraft: input.rawDraft ?? null, rawEditedAnswer: input.rawEditedAnswer ?? null, editedAnswer: input.editedAnswer ?? null } : {}),
    ...(input.profiles ? { profiles: input.profiles } : {}),
  }, "") as Record<string, unknown>;
  const record: Record<string, unknown> = { schemaVersion: input.sourceEditor ? 2 : 1, scope: "private_parsed_generation_diagnostics",
    versions: { planner: QUERY_PLAN_VERSION, writer: GENERATION_PROMPT_VERSION, reviewer: GROUNDING_REVIEW_VERSION, ...(input.sourceEditor ? { editor: SOURCE_EDITOR_VERSION } : {}), evidence: LIVE_EVIDENCE_VERSION }, retention, ...parsed };
  const encode = () => JSON.stringify(record);
  const bytes = (value: string) => new TextEncoder().encode(value).byteLength;
  const omit = (field: "rawDraft" | "rawEditedAnswer" | "editedAnswer" | "draft" | "groundingVerdict" | "planner" | "selection") => {
    if (record[field] === null || record[field] === undefined) return;
    const originalUtf8Bytes = bytes(JSON.stringify(record[field]));
    if (field === "groundingVerdict") {
      const verdict = record[field] as { supported: boolean; issueCount: number; issues: unknown };
      record[field] = { supported: verdict.supported, issueCount: verdict.issueCount, issues: null };
      retention.omittedFields.push({ field: "groundingVerdict.issues", reason: "storage_byte_limit", originalUtf8Bytes });
    } else {
      record[field] = null;
      retention.omittedFields.push({ field, reason: "storage_byte_limit", originalUtf8Bytes });
    }
    retention.completeWithinScope = false;
  };
  for (const field of ["rawDraft", "rawEditedAnswer", "draft", "editedAnswer", "groundingVerdict", "planner", "selection"] as const) {
    if (bytes(encode()) <= MAX_DIAGNOSTIC_BYTES) break;
    omit(field);
  }
  let encoded = encode();
  // Defensive fallback must not prevent saving the public result or imply that
  // a complete replay record survived an unexpected shape/size expansion.
  if (bytes(encoded) > MAX_DIAGNOSTIC_BYTES) encoded = JSON.stringify({ schemaVersion: 1, scope: record.scope,
    retention: { completeWithinScope: false, omittedFields: [{ field: "record", reason: "storage_byte_limit" }], redactedFields: [] } });
  return encoded;
}
const unavailable = (message: string): GenerationPayload => ({ kind: "unavailable", message });
/** An interrupted worker has no trustworthy completed stage measurements. */
export function unknownGenerationTimings(): GenerationTimings {
  const unknown = (): GenerationStageTiming => ({ status: "unknown", durationMs: null });
  return { version: 1, scope: "original_preparation", planning: unknown(), retrieval: unknown(), writer: unknown(), reviewer: unknown(), totalMs: null };
}
const editorUnavailable = () => unavailable("Source editing could not produce a complete answer that passed the required checks. No draft was published. Your question and saved history remain available.");
const reviewUnavailable = () => unavailable("The draft did not pass its source-support check, so it was withheld. This does not establish that the archive has no answer. You can submit the question again.");
const processing = (): GenerationPayload => ({ kind: "processing", message: "An answer is being prepared from the selected sources.", retryAfterMs: 2000 });

/** History recovery reads a stored result only; it can never start inference. */
export async function storedGeneration(sessionId: string, jobId: string) {
  const [job] = await getDb().select({ responseJson: generationJobs.responseJson, finishedAt: generationJobs.finishedAt })
    .from(generationJobs).where(and(eq(generationJobs.id, jobId), eq(generationJobs.sessionId, sessionId))).limit(1);
  return job?.responseJson ? { payload: JSON.parse(job.responseJson) as GenerationPayload, finishedAt: job.finishedAt } : null;
}

/** Poll a pinned job without rebuilding a prompt, creating a job, or charging. */
export async function pollGeneration(sessionId: string, jobId: string, requestCreatedAt: number): Promise<GenerationPayload> {
  const db = getDb();
  const [job] = await db.select().from(generationJobs).where(and(eq(generationJobs.id, jobId), eq(generationJobs.sessionId, sessionId))).limit(1);
  if (job?.responseJson) return JSON.parse(job.responseJson) as GenerationPayload;
  if ((job?.createdAt ?? requestCreatedAt) + GENERATION_LEASE_MS > Date.now()) return processing();
  const result = { ...unavailable("This answer did not finish. You can submit the same question again to start a new attempt."), timings: unknownGenerationTimings() };
  await db.update(generationJobs).set({ state: "unavailable", responseJson: JSON.stringify(result), failureCode: "expired_processing", finishedAt: Date.now() })
    .where(and(eq(generationJobs.id, jobId), eq(generationJobs.state, "processing")));
  return (await storedGeneration(sessionId, jobId))?.payload ?? result;
}

async function reserve(limits: LiveConfig, amount: number) {
  const db = getDb();
  const day = new Date().toISOString().slice(0, 10);
  await db.insert(generationBudget).values({ id: BUDGET_ID, attempts: 0, reservedMicroCny: 0, day, dayAttempts: 0 }).onConflictDoNothing();
  const [reserved] = await db.update(generationBudget).set({
    attempts: sql`${generationBudget.attempts} + 1`,
    reservedMicroCny: sql`${generationBudget.reservedMicroCny} + ${amount}`,
    day,
    dayAttempts: sql`case when ${generationBudget.day} = ${day} then ${generationBudget.dayAttempts} + 1 else 1 end`,
  }).where(and(eq(generationBudget.id, BUDGET_ID), lt(generationBudget.attempts, limits.attempts),
    lte(generationBudget.reservedMicroCny, limits.microCny - amount),
    or(sql`${generationBudget.day} <> ${day}`, lt(generationBudget.dayAttempts, limits.dailyAttempts))))
    .returning({ attempts: generationBudget.attempts });
  return Boolean(reserved);
}

/**
 * No automatic retry or cross-user cache. Explicit new submissions may retry a
 * failed base job; the same submission remains pinned to its original outcome.
 * Budget counters survive session expiry and never refund failed/unknown usage.
 */
export async function resolveGeneration(input: { sessionId: string; question: string; attemptId?: string; previousQuestion?: string; previousAnswerText?: string; previousIdentity?: string; signal?: AbortSignal; onJob?: (jobId: string) => Promise<boolean> }): Promise<GenerationPayload> {
  const runStarted = performance.now();
  const untouched = (): GenerationStageTiming => ({ status: "not_started", durationMs: null });
  const timings: GenerationTimings = { version: 1, scope: "original_preparation", planning: untouched(), retrieval: untouched(), writer: untouched(), reviewer: untouched(), totalMs: null };
  const elapsed = (start: number) => Math.max(0, Math.round(performance.now() - start));
  const finish = (payload: GenerationPayload): GenerationPayload => ({ ...payload, timings: { ...timings, totalMs: elapsed(runStarted) } });
  const measureCall = async (stage: "planning" | "writer" | "reviewer" | "editor", call: () => ReturnType<typeof callChatCompletion>) => {
    const started = performance.now();
    try { const response = await call(); timings[stage]!.status = "completed"; return response; }
    catch (error) { timings[stage]!.status = "failed"; throw error; }
    finally { timings[stage]!.durationMs = elapsed(started); }
  };
  let settings: LiveConfig | null;
  try { settings = config(); } catch { return finish(unavailable("The answer service is not configured correctly. The reviewed answers remain available.")); }
  if (!settings) return finish(unavailable("Live answers are currently unavailable. You can still read the reviewed questions."));
  const profiles = settings.stages;
  const model = profiles.writer.model;
  if (settings.sourceEditor) timings.editor = untouched();
  // The job is claimed before query planning. A duplicate cannot start another
  // paid planner merely because retrieval has not finished yet.
  const baseId = await digest(JSON.stringify([input.sessionId, input.question.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " "), input.previousQuestion ?? null, input.previousIdentity ?? null, input.previousAnswerText ?? null, LIVE_EVIDENCE_VERSION, QUERY_PLAN_VERSION, GENERATION_PROMPT_VERSION, settings.sourceEditor ? SOURCE_EDITOR_VERSION : GROUNDING_REVIEW_VERSION, settings.sourceEditor, profiles]));
  const db = getDb();
  let id = baseId;
  if (input.attemptId) {
    const [base] = await db.select({ state: generationJobs.state, responseJson: generationJobs.responseJson })
      .from(generationJobs).where(and(eq(generationJobs.id, baseId), eq(generationJobs.sessionId, input.sessionId))).limit(1);
    // The base failure is immutable. A user-initiated new submission receives a
    // distinct deterministic job, while replay of that submission reuses it.
    // Different new retry submissions are separate, separately charged attempts.
    if (base?.state === "unavailable" && base.responseJson) {
      id = await digest(JSON.stringify([baseId, "explicit_submission_retry", input.attemptId]));
    }
  }
  if (input.onJob && !await input.onJob(id)) return processing();
  const now = Date.now();
  const [claimed] = await db.insert(generationJobs).values({ id, sessionId: input.sessionId, state: "processing", createdAt: now })
    .onConflictDoNothing({ target: generationJobs.id }).returning({ id: generationJobs.id });
  if (!claimed) {
    const [job] = await db.select().from(generationJobs).where(and(eq(generationJobs.id, id), eq(generationJobs.sessionId, input.sessionId))).limit(1);
    if (!job) return unavailable("The answer could not be recovered. You can submit the same question again.");
    if (job.responseJson) {
      const result = JSON.parse(job.responseJson) as GenerationPayload;
      return { ...result, ...(result.generation ? { generation: { ...result.generation, cached: true } } : {}) };
    }
    if (job.createdAt + GENERATION_LEASE_MS > Date.now()) return processing();
    const failure = { ...unavailable("This answer did not finish. No answer was published. You can submit the same question again to start a new attempt."), timings: unknownGenerationTimings() };
    await db.update(generationJobs).set({ state: "unavailable", responseJson: JSON.stringify(failure), failureCode: "expired_processing", finishedAt: Date.now() })
      .where(and(eq(generationJobs.id, id), eq(generationJobs.state, "processing")));
    return failure;
  }
  let plannerUsage: ProviderUsage | undefined;
  let writerUsage: ProviderUsage | undefined;
  let reviewerUsage: ProviderUsage | undefined;
  let editorUsage: ProviderUsage | undefined;
  let plannerAttempted = false;
  let writerAttempted = false;
  let reviewerAttempted = false;
  let editorAttempted = false;
  let diagnosticRawDraft: string | null = null;
  let diagnosticRawEditedAnswer: string | null = null;
  let diagnosticEditedAnswer: GeneratedAnswer | null = null;
  let diagnosticPlan: PrivateDiagnosticInput["planner"] = null;
  let diagnosticSelection: PrivateDiagnosticInput["selection"] = null;
  let diagnosticDraft: PrivateDiagnosticInput["draft"] = null;
  let diagnosticVerdict: PrivateDiagnosticInput["groundingVerdict"] = null;
  let reservedAmount = 0;
  let failureCode: string | null = null;
  let result: GenerationPayload;
  const planningUnavailable = () => unavailable("The search-planning step failed before the archive could be searched. No answer was generated. You can submit the question again.");
  const reserveStage = async (bytes: number, profile: StageProfile) => {
    const amount = reservedMicroCny(bytes, profile.maxTokens, profile.inputMicroCnyPerToken, profile.outputMicroCnyPerToken);
    if (!await reserve(settings, amount)) return false;
    reservedAmount += amount;
    // Persist each permanent reservation before the corresponding network call.
    await db.update(generationJobs).set({ reservedMicroCny: reservedAmount }).where(eq(generationJobs.id, id));
    return true;
  };
  try {
    result = await (async (): Promise<GenerationPayload> => {
      const plannerMessages = buildQueryPlanPrompt(input.question, input.previousQuestion);
      const plannerBytes = requestBytesFor(profiles.planner, plannerMessages);
      if (plannerBytes > MAX_PLAN_REQUEST_BYTES) { failureCode = "planning_input_limit"; return planningUnavailable(); }
      if (!await reserveStage(plannerBytes, profiles.planner)) {
        failureCode = "planning_budget";
        return unavailable("This private trial has reached its shared answer budget. The reviewed answers and your saved history remain available.");
      }
      plannerAttempted = true;
      const planned = await measureCall("planning", () => callChatCompletion(settings.provider, stageRequest(profiles.planner, plannerMessages, input.signal)));
      plannerUsage = planned.usage;
      let plan;
      try { plan = parseQueryPlanResponse(planned.text); } catch { throw new QueryPlanValidationError(); }
      diagnosticPlan = plan;
      if (!plan.inScope) {
        failureCode = "out_of_scope";
        return unavailable("This question was not matched to this site's Buffett and Munger source material. No answer was generated. Please ask about their ideas or historical discussions.");
      }
      const retrievalStarted = performance.now();
      let prepared: ReturnType<typeof buildGenerationPrompt>;
      try {
        // Planner terms guide retrieval only; they are never answer evidence.
        prepared = buildGenerationPrompt(input.question, input.previousQuestion, input.previousAnswerText, { queries: plan.queries, usePreviousQuestion: plan.usePreviousQuestion });
        diagnosticSelection = { bundleHash: prepared.evidence.bundleHash, contextIds: [...prepared.evidence.contextIds] };
        timings.retrieval.status = "completed";
      } catch { timings.retrieval.status = "failed"; throw new EvidencePreparationError(); }
      finally { timings.retrieval.durationMs = elapsed(retrievalStarted); }
      if (!prepared.evidence.contextIds.length) { failureCode = "retrieval_empty"; return unavailable("I could not find relevant original passages for this question in the indexed collection. Please ask a more focused question."); }
      const requestBytes = requestBytesFor(profiles.writer, prepared.messages);
      if (requestBytes > MAX_REQUEST_BYTES) { failureCode = "writer_input_limit"; return unavailable("The relevant source material exceeds this trial's reading limit. Please ask a more focused question."); }
      if (!await reserveStage(requestBytes, profiles.writer)) {
        failureCode = "global_budget";
        return unavailable("This private trial has insufficient shared allowance to prepare an answer. The reviewed answers and your saved history remain available.");
      }
      writerAttempted = true;
      const response = await measureCall("writer", () => callChatCompletion(settings.provider, stageRequest(profiles.writer, prepared.messages, input.signal)));
      writerUsage = response.usage;
      let finalText = response.text;
      if (settings.sourceEditor) {
        if (response.text.length > MAX_RAW_DRAFT_CHARACTERS) { failureCode = "editor_draft_limit"; return editorUnavailable(); }
        diagnosticRawDraft = response.text;
        const editing = buildSourceEditorPrompt(input.question, response.text, prepared);
        const editorBytes = requestBytesFor(profiles.editor, editing.messages);
        if (editorBytes > MAX_REQUEST_BYTES) { failureCode = "editor_input_limit"; return editorUnavailable(); }
        if (!await reserveStage(editorBytes, profiles.editor)) {
          failureCode = "editor_budget";
          return unavailable("The shared allowance cannot cover source editing of this draft. No answer was published. Your saved history remains available.");
        }
        editorAttempted = true;
        const edited = await measureCall("editor", () => callChatCompletion(settings.provider, stageRequest(profiles.editor, editing.messages, input.signal)));
        editorUsage = edited.usage;
        finalText = edited.text;
        diagnosticRawEditedAnswer = edited.text;
      }
      const parsed = parseGenerationResponse(finalText, prepared);
      if ("unavailable" in parsed) {
        failureCode = "evidence_gap";
        return unavailable("The selected sources do not support a sufficiently complete answer to this question. Please ask a more focused question or read the original references in a reviewed answer.");
      }
      if (settings.sourceEditor) diagnosticEditedAnswer = parsed.answer;
      else diagnosticDraft = parsed.answer;
      const references = Object.fromEntries(parsed.answer.reference_keys.map((key) => {
        const metadata = prepared.evidence.publicReferences[key];
        const text = prepared.evidence.referencesForValidation[key].text;
        if (!metadata) throw new GenerationValidationError("references");
        return [key, { ...metadata, ...(text.length <= 6000 ? { excerpt: text } : {}) }];
      }));
      const normalizations = parsed.checks.normalizations;
      if (normalizations.length > MAX_QUOTE_PUNCTUATION_NORMALIZATIONS || normalizations.some((item) =>
        item.before.length > MAX_QUOTE_PUNCTUATION_TEXT_LENGTH || item.after.length > MAX_QUOTE_PUNCTUATION_TEXT_LENGTH)) throw new GenerationValidationError("length");
      if (!settings.sourceEditor) {
        const reviewPrompt = buildGroundingReviewPrompt(input.question, parsed.answer, prepared);
        const reviewBytes = requestBytesFor(profiles.reviewer, reviewPrompt.messages);
        if (reviewBytes > MAX_REQUEST_BYTES) { failureCode = "grounding_input_limit"; return reviewUnavailable(); }
        if (!await reserveStage(reviewBytes, profiles.reviewer)) {
          failureCode = "grounding_budget";
          return unavailable("This private trial has insufficient shared allowance to check the draft against its sources. No answer was published. The reviewed answers remain available.");
        }
        reviewerAttempted = true;
        const reviewed = await measureCall("reviewer", () => callChatCompletion(settings.provider, stageRequest(profiles.reviewer, reviewPrompt.messages, input.signal)));
        reviewerUsage = reviewed.usage;
        let verdict;
        try { verdict = parseGroundingReview(reviewed.text); } catch { throw new GroundingReviewValidationError(); }
        diagnosticVerdict = verdict;
        if (!verdict.supported || verdict.issues.length) { failureCode = "grounding_rejected"; return reviewUnavailable(); }
      }
      return { kind: "generated", answer: parsed.answer, references,
        generation: { label: "AI-generated from selected sources", checks: parsed.checks.kind, humanReviewed: false,
          scope: `Based on ${prepared.evidence.contextIds.length} selected original contexts in the indexed collection. ${settings.sourceEditor ? "A separate AI pass edited the draft against the supplied originals" : "A separate automated pass checked source support"}; it may still miss errors and is not human review. Historical sources do not establish today's valuation or suitability.`, cached: false,
          ...(normalizations.length ? { quotePunctuationNormalizations: normalizations.map(({ kind, before, after, referenceKey }) => ({ kind, before, after, referenceKey })) } : {}) } };
    })();
  } catch (error) {
    if (error instanceof ProviderError) {
      if (editorAttempted) editorUsage = error.usage;
      else if (reviewerAttempted) reviewerUsage = error.usage;
      else if (writerAttempted) writerUsage = error.usage;
      else if (plannerAttempted) plannerUsage = error.usage;
      failureCode = editorAttempted ? `editor_${error.code}` : reviewerAttempted ? `grounding_${error.code}` : writerAttempted ? error.code : `planning_${error.code}`;
      result = editorAttempted ? editorUnavailable() : reviewerAttempted ? reviewUnavailable() : writerAttempted ? unavailable(`${error.message} No answer was published. You can submit the same question again to start a new attempt.`) : planningUnavailable();
    }
    else if (error instanceof QueryPlanValidationError) { failureCode = "planning_validation"; result = planningUnavailable(); }
    else if (error instanceof EvidencePreparationError) { failureCode = "retrieval_failed"; result = unavailable("The source material could not be prepared. No answer was published."); }
    else if (error instanceof GroundingReviewValidationError) { failureCode = "grounding_validation"; result = reviewUnavailable(); }
    else if (error instanceof GenerationValidationError) { failureCode = `${editorAttempted ? "editor_validation" : "validation"}_${error.code}`; result = unavailable("The draft did not pass its required citation and format checks, so it was withheld. This is not evidence that the archive lacks relevant material. You can submit the question again."); }
    else { failureCode = "internal"; result = unavailable("The answer could not be completed. No answer was published."); }
  }
  result = finish(result);
  if (failureCode) console.warn("answer_unavailable", failureCode);
  const usage = aggregateUsage([...(plannerAttempted ? [plannerUsage] : []), ...(writerAttempted ? [writerUsage] : []), ...(reviewerAttempted ? [reviewerUsage] : []), ...(editorAttempted ? [editorUsage] : [])]);
  const diagnosticsJson = serializeGenerationDiagnostics({ model, failureCode, planner: diagnosticPlan, selection: diagnosticSelection,
    draft: diagnosticDraft, groundingVerdict: diagnosticVerdict,
    stageUsage: { planning: { attempted: plannerAttempted, usage: plannerUsage ?? null }, writer: { attempted: writerAttempted, usage: writerUsage ?? null }, reviewer: { attempted: reviewerAttempted, usage: reviewerUsage ?? null }, ...(settings.sourceEditor ? { editor: { attempted: editorAttempted, usage: editorUsage ?? null } } : {}) },
    sourceEditor: settings.sourceEditor, rawDraft: diagnosticRawDraft, rawEditedAnswer: diagnosticRawEditedAnswer, editedAnswer: diagnosticEditedAnswer, profiles,
  }, settings.provider.apiKey);
  const [saved] = await db.update(generationJobs).set({ state: result.kind, responseJson: JSON.stringify(result), failureCode,
    diagnosticsJson,
    inputTokens: usage?.inputTokens ?? null, outputTokens: usage?.outputTokens ?? null, usageReported: usage?.reported ?? false, finishedAt: Date.now() })
    .where(and(eq(generationJobs.id, id), eq(generationJobs.state, "processing"))).returning({ id: generationJobs.id });
  if (!saved) {
    const [job] = await db.select({ responseJson: generationJobs.responseJson }).from(generationJobs).where(eq(generationJobs.id, id)).limit(1);
    return job?.responseJson ? JSON.parse(job.responseJson) as GenerationPayload : unavailable("The answer could not be saved.");
  }
  return result;
}
