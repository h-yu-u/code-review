#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { join } from 'node:path'
import { writeFileSync } from 'node:fs'
import { root,gitDir,buildInput } from './git.ts'
import { config,DEFAULT_POLICY,DEFAULT_TIMEOUT,readJson,validateAgent,validatePolicy } from './settings.ts'
import { review } from './review.ts'
import { Store } from './store.ts'
import { hash } from './verify.ts'
import { compare,validateCases } from './evaluate.ts'
import { executeAgent } from './adapters.ts'
import type { Feedback } from './types.ts'
const help=`review run [commit] [--base SHA] [--repo DIR] [--config FILE] [--agent codex|claude|opencode|rules] [--policy FILE]
review feedback REPORT_ID FINDING_ID confirmed|false-positive|deferred --note TEXT [--repo DIR]
review learn --out candidate.json [--policy FILE] [--config FILE] [--repo DIR]
review evaluate --cases cases.json --candidate candidate.json [--policy FILE] [--split dev|holdout] [--config FILE] [--agent rules]
All reports are local JSON. A successful report is reused for the same base + commit.
`
const print=(x:unknown)=>console.log(JSON.stringify(x,null,2))
async function main(){
  const {positionals:p,values:v}=parseArgs({allowPositionals:true,options:{base:{type:'string'},repo:{type:'string'},config:{type:'string'},agent:{type:'string'},policy:{type:'string'},note:{type:'string'},out:{type:'string'},cases:{type:'string'},candidate:{type:'string'},split:{type:'string'},help:{type:'boolean'}}})
  if(v.help||!p.length){console.log(help);return}
  const policy=v.policy?validatePolicy(readJson(v.policy)):DEFAULT_POLICY
  const cfg=config(v.config)
  const agent=v.agent?validateAgent({provider:v.agent}):cfg.reviewer
  if(p[0]==='evaluate'){
    if(!v.cases||!v.candidate)throw Error('--cases and --candidate required')
    const split=v.split??'dev'
    if(split!=='dev'&&split!=='holdout')throw Error('Invalid split')
    print(await compare(validateCases(readJson(v.cases)),policy,validatePolicy(readJson(v.candidate)),agent,split));return
  }
  const repo=root(v.repo??process.cwd()),store=new Store(join(gitDir(repo),'code-review.sqlite'))
  try{
    if(p[0]==='run'){
      const input=buildInput(repo,p[1]??'HEAD',v.base)
      const id=hash([input.base,input.head]).slice(0,24)
      const cached=store.get(id);if(cached){print({...cached,cached:true});return}
      const token=store.claim(id,(agent.timeoutMs??DEFAULT_TIMEOUT)+60_000)
      try{
        const cached=store.get(id);if(cached){print({...cached,cached:true});return}
        const result=await review(input,policy,agent);store.save(result,token);print({...result,cached:false})
      }finally{store.release(id,token)}
    } else if(p[0]==='feedback'){
      if(!p[1]||!p[2]||!['confirmed','false-positive','deferred'].includes(p[3])||!v.note?.trim())throw Error('Provide report ID, finding ID, verdict and --note')
      const feedback:Feedback={reportId:p[1],findingId:p[2],verdict:p[3] as Feedback['verdict'],note:v.note.slice(0,2000),at:new Date().toISOString()}
      store.setFeedback(feedback);print(feedback)
    } else if(p[0]==='learn'){
      if(!v.out)throw Error('--out required; active policy is never overwritten')
      const feedback=store.feedback().slice(-30)
      if(!feedback.length)throw Error('No confirmed or false-positive feedback')
      const proposed=validatePolicy(await executeAgent(cfg.learner,{kind:'learn',policy,feedback}))
      if(proposed.version===policy.version)throw Error('Candidate must have a new version')
      writeFileSync(v.out,JSON.stringify(proposed,null,2)+'\n',{flag:'wx',mode:0o600})
      print({candidate:v.out,status:'unvalidated',next:'evaluate on dev then independent holdout; explicit human adoption'})
    }else throw Error('Unknown command: '+p[0])
  }finally{store.close()}
}
main().catch(e=>{console.error('review:',e.message);process.exitCode=1})
