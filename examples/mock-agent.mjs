// Illustrative offline adapter. Never use this as a real reviewer.
let raw=''
for await (const chunk of process.stdin)raw+=chunk
const req=JSON.parse(raw)
if(req.protocolVersion!==1)process.exit(3)
if(req.kind==='learn'){
  console.log(JSON.stringify({...req.policy,version:'example-candidate',instructions:[...req.policy.instructions,'Inspect validated feedback patterns before reporting.']}))
}else{
  const findings=[]
  for(const f of req.input.files) for(const line of f.added){
    const text=f.after.split('\n')[line-1]
    if(text?.includes('DEMO_BUG'))findings.push({path:f.path,line,category:'demo-bug',severity:'P2',evidence:text,reason:'Synthetic marker for adapter testing.',suggestion:'Remove the marker.'})
  }
  console.log(JSON.stringify({findings}))
}
