import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {writeReport} from './report-output.mjs';

globalThis.fetch=()=>{throw Error('No network allowed.');};
const compiled=await build({entryPoints:['lib/generation-prompt.ts'],bundle:true,platform:'node',format:'esm',write:false});
const api=await import('data:text/javascript;base64,'+Buffer.from(compiled.outputFiles[0].text).toString('base64'));
// Exact original excerpt from the 1984 letter, section read009/P03-003 in the
// captured Nov18 owner-earnings selection. Full captured evidence is replayed separately.
const references={'P01-001':{text:'The ersatz portion - let’s \ncall these earnings “restricted” - cannot, if the business is to \nretain its economic position, be distributed as dividends.'},'P01-002':{text:'A different original passage.'}};
const prepared={messages:[],promptVersion:api.GENERATION_PROMPT_VERSION,evidence:{referencesForValidation:references}};
const shape=(text,citations=['P01-001'])=>({title:'Quotation boundary fixture',lead:{text,citations},sections:[]});
const parse=value=>api.parseGenerationResponse(JSON.stringify(value),prepared);
const rejected=(value,code)=>assert.throws(()=>parse(value),error=>error.name==='GenerationValidationError'&&error.code===code);
const checks=[];
const check=(name,fn)=>{try{fn();checks.push({name,passed:true});}catch(error){checks.push({name,passed:false,message:error.message});}};
check('exact original single-quoted term followed by em or en dash is preserved',()=>{
  for(const dash of ['—','–']){
    const text=`The source calls these earnings 'restricted'${dash}the exact term is retained.`;
    const out=parse(shape(text));assert.equal(out.answer.lead,text+' [[P01-001]]');
    assert.deepEqual(out.checks.exactQuotes,[{text:'restricted',referenceKey:'P01-001'}]);
    assert.deepEqual(out.checks.normalizations,[]);assert.equal(out.checks.semanticGroundingChecked,false);
  }
});
check('inexact quotation with either dash remains rejected',()=>{
  for(const dash of ['—','–'])rejected(shape(`The source says 'always restricted'${dash}an invented word.`),'quotation');
});
check('dash boundary never permits an uncited source to authorize a quote',()=>{
  rejected(shape("The source says 'restricted'—same word, wrong cited passage.",['P01-002']),'quotation');
});
check('ordinary possessive apostrophes remain ordinary prose',()=>{
  const text="The owner's account and Buffett's wording remain ordinary prose—no quotation is implied.";
  const out=parse(shape(text));assert.equal(out.answer.lead,text+' [[P01-001]]');assert.deepEqual(out.checks.exactQuotes,[]);
});
check('existing terminal period/comma normalization still records its exact movement',()=>{
  for(const mark of ['.',','])for(const dash of ['—','–']){
    const out=parse(shape(`The source says 'restricted${mark}'${dash}its term.`));
    assert.equal(out.answer.lead,`The source says 'restricted'${mark}${dash}its term. [[P01-001]]`);
    assert.deepEqual(out.checks.normalizations,[{kind:'quote_terminal_punctuation_moved',before:`'restricted${mark}'`,after:`'restricted'${mark}`,referenceKey:'P01-001'}]);
  }
});
check('duplicate-marker masking recognizes the same dash boundary without editing quoted material',()=>{
  const out=parse(shape("The source says 'restricted'—its term (P01-001)."));
  assert.equal(out.answer.lead,"The source says 'restricted'—its term. [[P01-001]]");
  assert.equal(out.checks.duplicateCitationMarkers.length,1);
  rejected(shape("The source says 'restricted (P01-001)'—quoted marker."),'unsupported_format');
  rejected(shape("The source says 'invented'—bad quote (P01-001)."),'quotation');
});
check('unclosed quotes still fail closed',()=>{
  for(const text of ["The source says 'restricted—without a closing mark.","The source says 'restricted–without a closing mark."])rejected(shape(text),'quotation');
});
const report={version:'straight-quote-dash-boundary-1',promptVersion:api.GENERATION_PROMPT_VERSION,modelCalls:0,scope:'Delimiter recognition, exact cited quotation and unchanged punctuation rules only. No semantic approval.',passed:checks.every(c=>c.passed),checks};
await writeReport('quote-dash-boundary.json',report);console.log(JSON.stringify(report,null,2));assert.ok(report.passed);
