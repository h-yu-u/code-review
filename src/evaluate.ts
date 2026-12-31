import { review } from './review.ts'
import { anchor,hash } from './verify.ts'
import type { AgentConfig,Case,Policy } from './types.ts'
export function validateCases(value:unknown):Case[]{
  if(!Array.isArray(value)||!value.length||value.length>100)throw Error('Expected 1–100 labeled cases')
  const ids=new Set<string>(),families=new Map<string,string>(),snapshots=new Map<string,string>()
  for(const c of value){
    if(!c||typeof c.id!=='string'||!c.id||ids.has(c.id)||typeof c.family!=='string'||!c.family||!['dev','holdout'].includes(c.split)||!Array.isArray(c.input?.files)||!Array.isArray(c.input?.skipped)||!Array.isArray(c.expected))throw Error('Invalid case')
    if(c.input.skipped.length)throw Error('Evaluation cases must have full supplied context')
    for(const f of c.input.files)if(typeof f.path!=='string'||typeof f.after!=='string'||!(f.before===null||typeof f.before==='string')||!Array.isArray(f.added)||!f.added.every((n:unknown)=>Number.isSafeInteger(n)&&Number(n)>0&&Number(n)<=f.after.split('\n').length))throw Error('Invalid case file')
    const a=new Set<string>()
    for(const f of c.expected){if(!c.input.files.some((x:Case['input']['files'][number])=>x.path===f.path&&x.added.includes(f.line))||typeof f.category!=='string'||a.has(anchor(f)))throw Error('Invalid/duplicate expected anchor');a.add(anchor(f))}
    if(families.has(c.family)&&families.get(c.family)!==c.split)throw Error('Defect family leaks across splits')
    const fingerprint=hash(c.input.files.map((f:Case['input']['files'][number])=>[f.path,f.before,f.after]))
    if(snapshots.has(fingerprint)&&snapshots.get(fingerprint)!==c.split)throw Error('Duplicate code snapshot across splits')
    snapshots.set(fingerprint,c.split);families.set(c.family,c.split);ids.add(c.id)
  }
  return value as Case[]
}
export async function evaluate(cases:Case[],policy:Policy,agent:AgentConfig,split:Case['split']){
  const selected=cases.filter(c=>c.split===split)
  if(!selected.length)throw Error('No cases for selected split')
  let tp=0,fp=0,fn=0,elapsedMs=0
  const results=[]
  for(const c of selected){
    // Expected answers are never included in the request.
    const r=await review(c.input,policy,agent)
    const truth=new Set(c.expected.map(anchor)), predicted=new Set(r.findings.map(anchor))
    const good=[...predicted].filter(x=>truth.has(x)).length
    const bad=predicted.size-good,missed=truth.size-good
    tp+=good;fp+=bad;fn+=missed;elapsedMs+=r.elapsedMs
    results.push({id:c.id,tp:good,fp:bad,fn:missed,rejected:r.rejected})
  }
  return {split,policyVersion:policy.version,tp,fp,fn,precision:tp+fp?tp/(tp+fp):null,recall:tp+fn?tp/(tp+fn):null,elapsedMs,results}
}
export async function compare(cases:Case[],baseline:Policy,candidate:Policy,agent:AgentConfig,split:Case['split']){
  const a=await evaluate(cases,baseline,agent,split),b=await evaluate(cases,candidate,agent,split)
  const regression=b.results.some((x,i)=>x.fp>a.results[i].fp||x.fn>a.results[i].fn||x.rejected>a.results[i].rejected)
  const improved=!regression&&(b.fp<a.fp||b.fn<a.fn)
  const eligible=split==='holdout'&&improved
  return {baseline:a,candidate:b,regression,improved,eligibleForHumanPromotion:eligible}
}
