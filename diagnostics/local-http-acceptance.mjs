/** Actual loopback HTTP only. One submission; no provider retries or credentials on disk. */
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";

const MAX_DEADLINE_MS = 420_000, MAX_BODY = 1_048_576;
const COOKIE = "buffett_beta_session";
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
class Failure extends Error { constructor(code) { super(code); this.code = code; } }
function requireValue(condition, code) { if (!condition) throw new Failure(code); }
function only(value, fields) {
  requireValue(object(value) && Object.keys(value).every(key => fields.includes(key)), "nonpublic_or_invalid_response_fields");
}
function privateFields(value) {
  if (!value || typeof value !== "object") return;
  for (const [key, item] of Object.entries(value)) {
    requireValue(!/^(?:sessionId|csrfToken|requestFingerprint|requestId|generationJobId|responseJson|storageVersion|apiKey|authorization|cookie|token|messages|context_text|source_contexts|rawEvidence|provider|model|modelName|promptHash|requestHash|debug|stack)$/i.test(key), "private_response_field");
    privateFields(item);
  }
}
function publicResult(value) {
  only(value, ["id", "question", "kind", "elapsedMs", "timings", "recorded", "message", "retryAfterMs", "generation", "suggestions", "answer", "references"]);
  privateFields(value);
  requireValue(typeof value.id === "string" && typeof value.question === "string" && Number.isFinite(value.elapsedMs), "invalid_result_identity");
  if (value.answer) only(value.answer, ["title", "lead", "sections", "prompt", "prompt_refs", "reference_keys", "next"]);
  if (value.generation) {
    only(value.generation, ["label", "checks", "humanReviewed", "scope", "cached", "quotePunctuationNormalizations"]);
    for (const entry of value.generation.quotePunctuationNormalizations ?? []) only(entry, ["kind", "before", "after", "referenceKey"]);
  }
  if (value.timings) {
    const timing = value.timings;
    only(timing, ["version", "scope", "planning", "retrieval", "writer", "reviewer", "editor", "totalMs"]);
    requireValue(timing.version === 1 && timing.scope === "original_preparation" &&
      (timing.totalMs === null || Number.isSafeInteger(timing.totalMs) && timing.totalMs >= 0), "invalid_public_timings");
    for (const name of ["planning", "retrieval", "writer", "reviewer", "editor"]) {
      const stage = timing[name];
      if (stage === undefined && ["planning", "editor"].includes(name)) continue;
      only(stage, ["status", "durationMs"]);
      requireValue(["not_started", "completed", "failed", "unknown"].includes(stage.status), "invalid_timing_status");
      const measured = stage.status === "completed" || stage.status === "failed";
      requireValue(measured ? Number.isSafeInteger(stage.durationMs) && stage.durationMs >= 0 : stage.durationMs === null, "invalid_timing_duration");
    }
  }
  if (value.references) {
    requireValue(object(value.references), "invalid_references");
    for (const source of Object.values(value.references)) {
      only(source, ["context_id", "context_title", "date", "date_basis", "date_kind", "event_date", "label", "paragraph_ids", "publication_date", "publisher_reading_url", "publisher_url", "report_year", "signature_date", "source_id", "speakers", "excerpt", "paragraphs"]);
      for (const paragraph of source.paragraphs ?? []) {
        only(paragraph, ["id", "unit_id", "speaker", "speaker_basis", "locator"]);
        if (paragraph.locator) only(paragraph.locator, ["bbox", "canonical_text_character_end_exclusive", "canonical_text_character_start", "canonical_unit_id", "chapter_number", "extracted_text_character_end", "extracted_text_character_start", "geometry_block_index", "html_line_end", "html_line_start", "json_path", "paragraph", "paragraph_index", "paragraph_on_page", "physical_pdf_page", "printed_page", "source_line_ids", "timestamp_seconds", "timestamp_status", "type"]);
      }
    }
  }
  for (const suggestion of value.suggestions ?? []) only(suggestion, ["slug", "title", "short"]);
}
async function readJson(response) {
  requireValue(response.headers.get("content-type")?.toLowerCase().includes("application/json"), "non_json_response");
  requireValue(response.body, "empty_response");
  const reader = response.body.getReader(), chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY) { await reader.cancel(); throw new Failure("response_too_large"); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))); }
  catch { throw new Failure("invalid_json_response"); }
}

export async function runLocalAcceptance({ origin, output, question }) {
  let url;
  try { url = new URL(origin); } catch { throw new Failure("invalid_origin"); }
  requireValue(url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname) && url.port &&
    url.origin === origin && !url.username && !url.password && !url.search && !url.hash, "explicit_loopback_http_origin_required");
  requireValue(typeof output === "string" && path.isAbsolute(output) && output.endsWith(".json"), "absolute_new_json_output_required");
  requireValue(typeof question === "string" && question === question.trim() && question.length > 0 && question.length <= 2000 &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(question), "invalid_question");
  let file;
  try { file = await fs.open(output, "wx", 0o600); }
  catch (error) { throw new Failure(error.code === "EEXIST" ? "output_exists_no_requests_made" : "output_create_failed_no_requests_made"); }
  const requestId = randomUUID(), body = JSON.stringify({ question, requestId });
  const report = {
    version: "local-http-acceptance-1", status: "running", startedAt: new Date().toISOString(), origin,
    scope: "Actual local Worker HTTP responses. Semantic answer quality and D1/provider-ledger deltas require independent review.",
    submission: { question, requestId, uniqueSubmissions: 0, automaticRetries: 0 },
    requests: [], checks: { noPrivateResponseFields: true, noCredentialsSaved: true },
  };
  let writes = Promise.resolve(), cookie = "", csrf = "", endsAt = 0, firstTask;
  const controllers = new Set();
  const persist = () => {
    const bytes = Buffer.from(JSON.stringify(report, null, 2) + "\n");
    writes = writes.then(async () => { await file.write(bytes, 0, bytes.length, 0); await file.truncate(bytes.length); await file.sync(); });
    return writes;
  };
  const request = async (phase, endpoint, method = "GET") => {
    const remaining = endsAt ? Math.floor(endsAt - performance.now()) : 20_000;
    requireValue(remaining > 0, "generation_deadline_no_retry");
    const headers = new Headers({ Accept: "application/json", Origin: origin, "Sec-Fetch-Site": "same-origin" });
    if (cookie) headers.set("Cookie", cookie);
    if (csrf) headers.set("X-CSRF-Token", csrf); // GET history also requires CSRF.
    if (method === "POST") headers.set("Content-Type", "application/json");
    const row = { phase, endpoint, method, startedAt: new Date().toISOString(), status: "started" };
    report.requests.push(row); await persist();
    const started = performance.now(), controller = new AbortController();
    controllers.add(controller);
    const timer = setTimeout(() => controller.abort(), remaining);
    try {
      const response = await fetch(new URL(endpoint, origin), { method, headers, ...(method === "POST" ? { body } : {}), redirect: "manual", cache: "no-store", signal: controller.signal });
      row.httpStatus = response.status;
      requireValue(response.status === 200 || method === "POST" && response.status === 202,
        response.status >= 300 && response.status < 400 ? "redirect_refused" : "unexpected_http_status_no_retry");
      const data = await readJson(response), encoded = JSON.stringify(data);
      requireValue(![cookie.split("=")[1], csrf].some(secret => secret && encoded.includes(secret)), "credential_echo_not_saved");
      const timing = /^request;dur=(\d+(?:\.\d+)?)$/.exec(response.headers.get("server-timing") ?? "");
      if (timing) row.serverRequestMs = Number(timing[1]);
      if (endpoint !== "/api/session") {
        if (method === "POST") publicResult(data);
        else {
          only(data, ["results", "feedback"]);
          requireValue(Array.isArray(data.results) && object(data.feedback), "invalid_history");
          data.results.forEach(publicResult); privateFields(data);
          for (const feedback of Object.values(data.feedback)) only(feedback, ["helpful", "reason", "comment"]);
        }
        row.response = data; // Only validated public fields; never session response or headers.
      }
      row.status = "received";
      return { status: response.status, data, headers: response.headers };
    } catch (error) {
      const code = error instanceof Failure ? error.code : controller.signal.aborted ? "http_timeout_no_retry" : "http_network_or_invalid_payload_no_retry";
      if (code.includes("private") || code.includes("nonpublic")) report.checks.noPrivateResponseFields = false;
      row.status = "failed"; row.failure = code;
      throw new Failure(code); // Do not persist arbitrary errors or credential-bearing responses.
    } finally {
      clearTimeout(timer); controllers.delete(controller); row.httpElapsedMs = Math.round(performance.now() - started); await persist();
    }
  };
  try {
    await persist();
    const session = await request("session", "/api/session");
    only(session.data, ["csrfToken", "generationEnabled", "generationDeadlineMs", "contentVersion", "feedbackEnabled"]);
    requireValue(/^[a-f0-9]{64}$/.test(session.data.csrfToken), "invalid_csrf_token");
    const cookies = session.headers.getSetCookie().filter(value => value.startsWith(`${COOKIE}=`));
    requireValue(cookies.length === 1, "missing_or_duplicate_session_cookie");
    const parts = cookies[0].split(";").map(value => value.trim());
    requireValue(new RegExp(`^${COOKIE}=[a-f0-9]{64}$`).test(parts[0]) &&
      ["httponly", "samesite=lax", "path=/"].every(flag => parts.slice(1).some(value => value.toLowerCase() === flag)) &&
      !parts.some(value => /^domain=/i.test(value)), "invalid_session_cookie");
    cookie = parts[0]; csrf = session.data.csrfToken;
    requireValue(Number.isSafeInteger(session.data.generationDeadlineMs) && session.data.generationDeadlineMs > 0, "missing_generation_deadline");
    const deadlineMs = Math.min(MAX_DEADLINE_MS, session.data.generationDeadlineMs);
    const publicSession = { generationEnabled: session.data.generationEnabled === true, contentVersion: session.data.contentVersion,
      generationDeadlineMs: session.data.generationDeadlineMs, effectiveDeadlineMs: deadlineMs };
    requireValue(![cookie.split("=")[1], csrf].some(secret => JSON.stringify(publicSession).includes(secret)), "session_credential_echo_not_saved");
    report.session = publicSession;
    requireValue(report.session.generationEnabled, "generation_disabled_no_submission");
    endsAt = performance.now() + deadlineMs;
    report.submission.uniqueSubmissions = 1;
    await persist();
    let firstSettled = false, firstOutcome;
    // Attach rejection handling immediately; the two HTTP requests may overlap.
    const first = firstTask = request("initial", "/api/questions", "POST").then(value => {
      firstSettled = true; return firstOutcome = { value };
    }, error => { firstSettled = true; return firstOutcome = { error }; });
    await sleep(Math.min(1000, deadlineMs));
    if (firstOutcome?.error) throw firstOutcome.error; // Never retry an ambiguous failed POST.
    report.checks.duplicateSentWhilePending = !firstSettled || firstOutcome?.value.data.kind === "processing";
    const duplicate = await request("pending_duplicate", "/api/questions", "POST");
    report.checks.duplicateReturned202 = duplicate.status === 202 && duplicate.data.kind === "processing";
    const original = await first;
    if (original.error) throw original.error;
    let terminal;
    for (const response of [original.value, duplicate]) {
      requireValue(response.data.question === question, "question_changed");
      requireValue(response.status === 202 ? response.data.kind === "processing" : response.data.kind !== "processing", "status_kind_mismatch");
      if (response.status === 200) {
        if (terminal) requireValue(isDeepStrictEqual(terminal, response.data), "concurrent_terminal_results_differ");
        terminal = response.data;
      }
    }
    let pending = duplicate;
    while (!terminal) {
      const delay = Math.max(1000, Math.min(10_000, Number.isFinite(pending.data.retryAfterMs) ? pending.data.retryAfterMs : 2000));
      requireValue(performance.now() + delay < endsAt, "generation_deadline_no_retry");
      await sleep(delay);
      pending = await request("same_id_poll", "/api/questions", "POST");
      requireValue(pending.data.question === question && pending.data.id === original.value.data.id, "poll_identity_changed");
      if (pending.status === 200) {
        requireValue(pending.data.kind !== "processing", "status_kind_mismatch"); terminal = pending.data;
      } else requireValue(pending.data.kind === "processing", "status_kind_mismatch");
    }
    report.result = terminal;
    report.checks.sameAnswerIdentity = [original.value.data, duplicate.data].every(value => value.id === terminal.id && value.question === question);
    report.checks.freshFreeformGenerated = terminal.kind === "generated" && terminal.generation?.cached === false;
    report.checks.answerAndReferencesPresent = typeof terminal.answer?.title === "string" && typeof terminal.answer?.lead === "string" &&
      Array.isArray(terminal.answer.sections) && Array.isArray(terminal.answer.reference_keys) && terminal.answer.reference_keys.length > 0 &&
      terminal.answer.reference_keys.every(key => object(terminal.references?.[key]));
    report.checks.publicOriginalTimings = Number.isSafeInteger(terminal.timings?.totalMs) && terminal.timings.totalMs >= 0 &&
      terminal.elapsedMs === terminal.timings.totalMs && terminal.timings.writer?.status === "completed";
    await persist();
    const replay = await request("completed_replay", "/api/questions", "POST");
    report.checks.exactCompletedReplay = replay.status === 200 && isDeepStrictEqual(replay.data, terminal);
    const history = await request("restore_history", "/api/questions");
    const restored = history.data.results.filter(value => value.id === terminal.id);
    report.checks.exactHistoryRestoration = restored.length === 1 && isDeepStrictEqual(restored[0], terminal);
    report.status = Object.values(report.checks).every(value => value === true)
      ? "completed_pending_semantic_and_ledger_review" : "failed_checks";
  } catch (error) {
    report.status = "stopped";
    report.failure = error instanceof Failure ? error.code : "local_harness_failure";
  } finally {
    for (const controller of controllers) controller.abort();
    if (firstTask) await firstTask; // Finish its sanitized request log before closing the artifact.
    report.finishedAt = new Date().toISOString();
    try { await persist(); } finally { await file.close(); cookie = ""; csrf = ""; }
  }
  return { status: report.status, output, uniqueSubmissions: report.submission.uniqueSubmissions,
    httpRequests: report.requests.length, checks: report.checks, ...(report.failure ? { failure: report.failure } : {}) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const args = process.argv.slice(2);
    if (args.length === 1 && ["--help", "-h"].includes(args[0])) {
      process.stdout.write("Usage: node diagnostics/local-http-acceptance.mjs --origin http://127.0.0.1:PORT --output /absolute/NEW.json --question 'Fresh free-form question'\nStarts ONE real generation through the local Worker and may incur live paid inference charges.\nSends one duplicate after about 1 second, then only identical-ID polls/replay; verifies history.\nOnly explicit numeric loopback HTTP origins are accepted. Refuses an existing output; no automatic retry or resume.\nDeadline comes from /api/session, capped at 420 seconds. No cookies or CSRF tokens are saved.\n");
    } else {
      requireValue(args.length === 6, "expected_origin_output_question");
      const options = {};
      for (let at = 0; at < args.length; at += 2) {
        const key = args[at].slice(2);
        requireValue(["--origin", "--output", "--question"].includes(args[at]) && !(key in options), "invalid_or_duplicate_argument");
        options[key] = args[at + 1];
      }
      const summary = await runLocalAcceptance(options);
      process.stdout.write(JSON.stringify(summary) + "\n");
      if (summary.status !== "completed_pending_semantic_and_ledger_review") process.exitCode = 1;
    }
  } catch (error) {
    process.stderr.write(JSON.stringify({ status: "stopped", failure: error instanceof Failure ? error.code : "local_harness_failure" }) + "\n");
    process.exitCode = 1;
  }
}
