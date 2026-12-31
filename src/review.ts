import { executeAgent } from './adapters.ts'
import { checkRules } from './rules.ts'
import { hash,parseFindings,verify } from './verify.ts'
import type { AgentConfig,Policy,Report,ReviewInput } from './types.ts'
export async function review(input:ReviewInput,policy:Policy,agent:AgentConfig):Promise<Report>{
  const start=Date.now()
  const result=input.files.length&&agent.provider!=='rules'?parseFindings(await executeAgent(agent,{kind:'review',input,policy})): []
  const checked=verify(input,checkRules(input,policy),result)
  return {id:hash([input.base,input.head]).slice(0,24),base:input.base,head:input.head,policyVersion:policy.version,policyHash:hash(policy),agent:agent.provider,createdAt:new Date().toISOString(),coverage:agent.provider==='rules'?'rules-only':input.skipped.length||checked.rejected?'partial':'complete',skipped:input.skipped,...checked,elapsedMs:Date.now()-start}
}
