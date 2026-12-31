import type { Finding, Policy, ReviewInput } from './types.ts'
export function checkRules(input:ReviewInput,policy:Policy):Finding[]{
  const results:Finding[]=[]
  if(policy.rules.includes('conflict-marker')) for (const f of input.files) {
    // Require a complete conflict-marker sequence, not a standalone string literal.
    if (!/\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|vue|json|yaml|yml|css|html)$/.test(f.path))continue
    const rows=f.after.split('\n');let start=-1,split=false
    for(let i=0;i<rows.length;i++){
      if(/^<<<<<<< .+/.test(rows[i])){start=i;split=false}
      else if(start>=0 && /^=======$/.test(rows[i].trimEnd()))split=true
      else if(start>=0 && split && /^>>>>>>> .+/.test(rows[i])){
        if(f.added.includes(start+1)&&f.added.includes(i+1))results.push({path:f.path,line:start+1,category:'conflict-marker',severity:'P1',evidence:rows[start].trim(),reason:'Unresolved merge conflict markers were introduced in a source file.',suggestion:'Resolve the conflict and run the relevant build/tests.'})
        start=-1;split=false
      }
    }
  }
  return results
}
