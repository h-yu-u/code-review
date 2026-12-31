import { DatabaseSync } from 'node:sqlite'
import { chmodSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import type { Feedback, Report } from './types.ts'
export class Store {
  private db:DatabaseSync
  constructor(path:string){
    this.db=new DatabaseSync(path)
    if(process.platform!=='win32')chmodSync(path,0o600)
    this.db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS reports (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS leases (id TEXT PRIMARY KEY, token TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS feedback (report_id TEXT, finding_id TEXT, data TEXT NOT NULL, PRIMARY KEY(report_id,finding_id));`)
  }
  get(id:string):Report|undefined{const row=this.db.prepare('SELECT data FROM reports WHERE id=?').get(id);return row?JSON.parse(String(row.data)):undefined}
  claim(id:string,ttl:number){
    const token=randomUUID(),now=Date.now()
    const r=this.db.prepare('INSERT INTO leases VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET token=excluded.token,expires=excluded.expires WHERE leases.expires<?').run(id,token,now+ttl,now)
    if(r.changes!==1)throw Error('Review already running for this baseline/commit')
    return token
  }
  release(id:string,token:string){this.db.prepare('DELETE FROM leases WHERE id=? AND token=?').run(id,token)}
  save(report:Report,token:string){
    const r=this.db.prepare('INSERT INTO reports SELECT ?,? WHERE EXISTS(SELECT 1 FROM leases WHERE id=? AND token=?) ON CONFLICT DO NOTHING').run(report.id,JSON.stringify(report),report.id,token)
    if(r.changes!==1)throw Error('Review already saved or lease lost')
  }
  setFeedback(f:Feedback){
    if(!this.get(f.reportId)?.findings.some(x=>x.id===f.findingId))throw Error('Unknown finding')
    this.db.prepare('INSERT INTO feedback VALUES(?,?,?) ON CONFLICT(report_id,finding_id) DO UPDATE SET data=excluded.data').run(f.reportId,f.findingId,JSON.stringify(f))
  }
  feedback():{feedback:Feedback; finding:Report['findings'][number]}[]{
    return this.db.prepare('SELECT data FROM feedback ORDER BY report_id,finding_id').all().map(row=>JSON.parse(String(row.data)) as Feedback).filter(f=>f.verdict!=='deferred').map(f=>({feedback:f,finding:this.get(f.reportId)!.findings.find(x=>x.id===f.findingId)!}))
  }
  close(){this.db.close()}
}
