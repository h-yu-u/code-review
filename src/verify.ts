import { createHash } from 'node:crypto'
import type { Finding, ReviewInput, VerifiedFinding } from './types.ts'
export const hash=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex')
export function parseFindings(v:unknown):Finding[] {
  const a=(v as {findings?:unknown})?.findings
  if(!Array.isArray(a)||a.length>100)throw Error('Invalid finding list')
  for(const f of a){
    if(!f||typeof f.path!=='string'||!Number.isSafeInteger(f.line)||f.line<1||!['P0','P1','P2','P3'].includes(f.severity)||!['category','evidence','reason','suggestion'].every(k=>typeof f[k]==='string'&&f[k].trim()&&f[k].length<=2500)||! /^[a-z0-9][a-z0-9-]{0,63}$/.test(f.category))throw Error('Invalid finding schema')
  }
  return a.map(({path,line,category,severity,evidence,reason,suggestion})=>({path,line,category,severity,evidence,reason,suggestion}))
}
export const anchor=(f:Pick<Finding,'path'|'line'|'category'>)=>JSON.stringify([f.path,f.line,f.category])
export function verify(input:ReviewInput,rules:Finding[],agent:Finding[]) {
  const findings:VerifiedFinding[]=[],seen=new Set<string>();let rejected=0
  for(const [source,items] of [['rule',rules],['agent',agent]] as const)for(const f of items){
    const file=input.files.find(x=>x.path===f.path)
    const line=file?.after.split('\n')[f.line-1]?.replace(/\r$/,'')
    if(!file||!file.added.includes(f.line)||!line||!f.evidence.trim()||!line.includes(f.evidence.trim())){rejected++;continue}
    const key=anchor(f)
    if(seen.has(key)){rejected++;continue}
    seen.add(key); findings.push({...f,source,id:hash([input.head,key]).slice(0,16)})
  }
  return {findings:findings.sort((a,b)=>a.severity.localeCompare(b.severity)||a.path.localeCompare(b.path)||a.line-b.line),rejected}
}
