import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { MAX_CONTEXT_BYTES, MAX_FILE_BYTES, MAX_FILES } from './settings.ts'
import type { ReviewInput } from './types.ts'

function git(repo:string,args:string[],maxBuffer=8_000_000): string {
  return execFileSync('git',['--literal-pathspecs','-C',repo,...args],{encoding:'utf8',maxBuffer,timeout:30_000,env:{...process.env,GIT_OPTIONAL_LOCKS:'0',GIT_TERMINAL_PROMPT:'0'}})
}
export function root(repo:string) { return git(resolve(repo),['rev-parse','--show-toplevel']).trim() }
export function gitDir(repo:string) {return git(repo,['rev-parse','--path-format=absolute','--git-common-dir']).trim()}
function sha(repo:string,ref:string) { const s=git(repo,['rev-parse','--verify','--end-of-options',ref+'^{commit}']).trim(); if(!/^[a-f0-9]{40,64}$/.test(s))throw Error('Invalid commit');return s}
function blob(repo:string,ref:string,path:string) {
  const entry=git(repo,['ls-tree','--full-tree',ref,'--',path]).trim()
  if(!entry) return null
  if(!/^100(?:644|755) blob [a-f0-9]+\t/.test(entry)) throw Error('not a regular file')
  const object=ref+':'+path
  const size=Number(git(repo,['cat-file','-s',object]).trim())
  if(size>MAX_FILE_BYTES)throw Error('file exceeds context limit')
  const data=git(repo,['cat-file','blob',object],MAX_FILE_BYTES+100)
  if(data.includes('\0')||data.includes('\uFFFD'))throw Error('binary or non-UTF-8')
  return data
}
export function addedLines(diff:string): number[] {
  const lines:number[]=[]; let n=0, inHunk=false
  for(const row of diff.split('\n')){
    const m=/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(row)
    if(m){n=Number(m[1]);inHunk=true;continue}
    if(!inHunk)continue
    if(row.startsWith('+')){lines.push(n++);}
    else if(row.startsWith(' '))n++
    else if(!row.startsWith('-')&&!row.startsWith('\\'))inHunk=false
  }
  return lines
}
const sensitive=/(^|\/)(?:\.env(?:\.|$)|\.ssh(?:\/|$)|\.aws(?:\/|$)|id_(?:rsa|ed25519)(?:\.|$)|credentials(?:\.|$)|[^/]+\.(?:pem|key|p12|pfx)$)/i
export function buildInput(repo:string,ref='HEAD',baseRef?:string):ReviewInput {
  const head=sha(repo,ref)
  const parents=git(repo,['rev-list','--parents','-n','1',head]).trim().split(' ').slice(1)
  const base=baseRef?sha(repo,baseRef):parents[0]??null
  if(base===head)throw Error('Base equals target')
  const paths=(base?git(repo,['diff','--no-renames','--name-only','-z',base,head,'--']):git(repo,['diff-tree','--root','--no-commit-id','-r','--no-renames','--name-only','-z',head,'--'])).split('\0').filter(Boolean)
  const files:ReviewInput['files']=[],skipped:ReviewInput['skipped']=[]
  let budget=0
  for(const path of paths) {
    try{
      if(sensitive.test(path))throw Error('sensitive filename excluded')
      if(files.length>=MAX_FILES)throw Error('file count limit')
      const after=blob(repo,head,path)
      if(after===null)throw Error('deleted-only file (MVP)')
      const before=base?blob(repo,base,path):null
      const diff=base?git(repo,['diff','--no-ext-diff','--no-textconv','--no-renames','--unified=0',base,head,'--',path]):git(repo,['show','--format=','--root','--no-ext-diff','--no-textconv','--no-renames','--unified=0',head,'--',path])
      const added=addedLines(diff)
      if(!added.length)throw Error('no added/modified line anchor')
      const file={path,before,after,added}
      const size=Buffer.byteLength(JSON.stringify(file))
      if(budget+size>MAX_CONTEXT_BYTES)throw Error('total context limit')
      budget+=size;files.push(file)
    } catch(e){skipped.push({path,reason:e instanceof Error?e.message:'unreadable file'})}
  }
  return {base,head,files,skipped}
}
