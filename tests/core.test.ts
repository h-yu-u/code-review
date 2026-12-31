import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdirSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {execFileSync} from 'node:child_process'
import {addedLines,buildInput} from '../src/git.ts'
import {DEFAULT_POLICY,validatePolicy} from '../src/settings.ts'
import {parseFindings,verify} from '../src/verify.ts'
import {checkRules} from '../src/rules.ts'
import {decode,executeAgent} from '../src/adapters.ts'
import {compare,validateCases} from '../src/evaluate.ts'
import type {Finding,ReviewInput} from '../src/types.ts'
const cli=resolve('src/cli.ts'),mock=resolve('examples/mock-agent.mjs')
function git(dir:string,...a:string[]){return execFileSync('git',['-C',dir,...a],{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim()}
function fixture(fn:(dir:string)=>void){
 const dir=mkdtempSync(join(tmpdir(),'cr-test-'))
 try{git(dir,'init','-q');git(dir,'config','user.name','Test');git(dir,'config','user.email','test@example.invalid');fn(dir)}finally{rmSync(dir,{recursive:true,force:true})}
}
const write=(d:string,p:string,s:string)=>writeFileSync(join(d,p),s)
function commit(d:string){git(d,'add','.');git(d,'commit','-qm','fixture')}
function cmd(dir:string,...a:string[]){return JSON.parse(execFileSync(process.execPath,[cli,...a,'--repo',dir],{encoding:'utf8',stdio:['ignore','pipe','pipe']}))}
const f:Finding={path:'app.ts',line:1,category:'demo-bug',severity:'P2',evidence:'DEMO_BUG',reason:'reachable defect',suggestion:'remove marker'}
const input:ReviewInput={base:null,head:'test',files:[{path:'app.ts',before:null,after:'DEMO_BUG\nnormal\n',added:[1]}],skipped:[]}
test('hunk parsing handles file headers and shifts',()=>assert.deepEqual(addedLines('+++ b/a\n@@ -2,2 +2,3 @@\n-old\n+new\n other\n++starts plus\n'),[2,4]))
test('root commit and immutable snapshot ignore dirty tree',()=>fixture(d=>{
 write(d,'app.ts','DEMO_BUG\n');commit(d);write(d,'app.ts','dirty\n')
 const i=buildInput(d);assert.equal(i.base,null);assert.equal(i.files[0].after,'DEMO_BUG\n');assert.deepEqual(i.files[0].added,[1])
}))
test('parent baseline, deletion and excluded secret report coverage',()=>fixture(d=>{
 write(d,'app.ts','let x=1\nlet y=2\n');write(d,'old.ts','a\n');commit(d)
 write(d,'app.ts','let x=2\nlet y=2\n');rmSync(join(d,'old.ts'));write(d,'.env','PRIVATE_VALUE=secret');commit(d)
 const i=buildInput(d);assert.equal(i.files[0].before,'let x=1\nlet y=2\n');assert.deepEqual(i.files[0].added,[1]);assert.equal(i.skipped.length,2);assert.ok(!JSON.stringify(i).includes('PRIVATE_VALUE'))
}))
test('validates malformed findings rather than treating them as clean',()=>assert.throws(()=>parseFindings({findings:[{...f,severity:'bad'}]})))
test('rejects fabricated anchors, unchanged lines, duplicate opinions',()=>{
 const r=verify(input,[],[f,f,{...f,line:2,evidence:'normal'},{...f,evidence:'wrong'}]);assert.equal(r.findings.length,1);assert.equal(r.rejected,3)
})
test('does not report incomplete conflict marker',()=>assert.equal(checkRules({...input,files:[{...input.files[0],after:'<<<<<<< LEFT\n'}]},DEFAULT_POLICY).length,0))
test('policy cannot introduce executable rules',()=>assert.throws(()=>validatePolicy({...DEFAULT_POLICY,rules:['exec-anything']})))
test('provider event normalization',()=>{
 assert.deepEqual(decode('codex',JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'{"findings":[]}'}})+'\n{"type":"turn.completed"}'),{findings:[]})
 assert.deepEqual(decode('claude','{"structured_output":{"findings":[]}}'),{findings:[]})
 assert.deepEqual(decode('opencode','{"type":"text","part":{"text":"{\\"findings\\":[]}"}}'),{findings:[]})
 assert.throws(()=>decode('codex','{"type":"turn.failed"}'))
})
test('custom adapter real subprocess and timeout',async()=>{
 const result=await executeAgent({provider:'custom',command:process.execPath,args:[mock]},{kind:'review',input,policy:DEFAULT_POLICY})
 assert.equal(parseFindings(result).length,1)
 await assert.rejects(executeAgent({provider:'custom',command:process.execPath,args:['-e','setInterval(()=>{},1000)'],timeoutMs:100},{kind:'review',input}),/timed out/)
})
test('CLI commit review once, feedback and learner candidate without mutation',()=>fixture(d=>{
 write(d,'app.ts','DEMO_BUG\n');commit(d)
 const c=join(d,'.git','config-review.json'),out=join(d,'.git','candidate.json')
 writeFileSync(c,JSON.stringify({agents:{reviewer:{provider:'custom',command:process.execPath,args:[mock]},learner:{provider:'custom',command:process.execPath,args:[mock]}}}))
 const r=cmd(d,'run','HEAD','--config',c);assert.equal(r.findings.length,1);assert.equal(r.cached,false)
 const again=cmd(d,'run','HEAD','--agent','rules','--config',c);assert.equal(again.id,r.id);assert.equal(again.cached,true);assert.equal(again.agent,'custom')
 cmd(d,'feedback',r.id,r.findings[0].id,'confirmed','--note','Verified synthetic marker','--config',c)
 const learned=cmd(d,'learn','--out',out,'--config',c);assert.equal(learned.status,'unvalidated')
 assert.equal(git(d,'status','--porcelain'),'')
}))
test('failure does not become a clean cached report',()=>fixture(d=>{
 write(d,'app.ts','DEMO_BUG\n');commit(d)
 const c=join(d,'.git','bad-review.json')
 writeFileSync(c,JSON.stringify({agents:{reviewer:{provider:'custom',command:process.execPath,args:['-e','console.log("not JSON")']}}}))
 assert.throws(()=>cmd(d,'run','HEAD','--config',c))
 assert.equal(cmd(d,'run','HEAD','--agent','rules').cached,false)
}))
test('eval gold answers separated; regression and family leakage are detected',async()=>{
 const c={id:'c1',family:'f1',split:'holdout',input:{...input,files:[{path:'app.ts',before:null,after:'<<<<<<< A\n=======\n>>>>>>> B\n',added:[1,2,3]}]},expected:[{path:'app.ts',line:1,category:'conflict-marker'}]}
 const cases=validateCases([c])
 const a=await compare(cases,DEFAULT_POLICY,{...DEFAULT_POLICY,version:'new',rules:[]},{provider:'rules'},'holdout')
 assert.equal(a.baseline.tp,1);assert.equal(a.candidate.fn,1);assert.equal(a.eligibleForHumanPromotion,false)
 const b=await compare(cases,{...DEFAULT_POLICY,rules:[]},DEFAULT_POLICY,{provider:'rules'},'holdout')
 assert.equal(b.eligibleForHumanPromotion,true)
 assert.throws(()=>validateCases([c,{...c,id:'c2',split:'dev'}]),/leaks/)
})
