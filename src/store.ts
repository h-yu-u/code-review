import { randomUUID } from 'node:crypto'
import { chmodSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import type {
  Feedback,
  FeedbackRecord,
  MissedDefect,
  Report,
  VerifiedFinding
} from './types.ts'
import { normalizeSide } from './verify.ts'

export type ReportSummary = {
  id: string
  base: string | null
  head: string
  agent: string
  policyVersion: string
  coverage: Report['coverage']
  findingsCount: number
  rejected: number
  deduped: number
  feedbackCount: number
  createdAt: string
}

export class Store {
  private db: DatabaseSync

  constructor(path: string) {
    this.db = new DatabaseSync(path)
    if (process.platform !== 'win32') {
      chmodSync(path, 0o600)
    }
    this.db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS reports (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS leases (id TEXT PRIMARY KEY, token TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS feedback (report_id TEXT, finding_id TEXT, data TEXT NOT NULL, PRIMARY KEY(report_id,finding_id));
      CREATE TABLE IF NOT EXISTS missed (id TEXT PRIMARY KEY, data TEXT NOT NULL);`)
  }

  private parseReport(raw: string): Report {
    const parsed = JSON.parse(raw) as Report
    return {
      ...parsed,
      deduped: parsed.deduped ?? 0,
      findings: parsed.findings.map((f) => ({
        ...f,
        side: normalizeSide(f.side)
      }))
    }
  }

  get(id: string): Report | undefined {
    const row = this.db.prepare('SELECT data FROM reports WHERE id = ?').get(id)
    return row ? this.parseReport(String(row.data)) : undefined
  }

  list(limit = 20): ReportSummary[] {
    const reportRows = this.db.prepare('SELECT data FROM reports').all()
    const feedbackCounts = new Map<string, number>()
    for (const row of this.db
      .prepare('SELECT report_id, COUNT(*) AS cnt FROM feedback GROUP BY report_id')
      .all()) {
      feedbackCounts.set(String(row.report_id), Number(row.cnt))
    }

    return reportRows
      .map((row) => this.parseReport(String(row.data)))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit)
      .map((r) => ({
        id: r.id,
        base: r.base,
        head: r.head,
        agent: r.agent,
        policyVersion: r.policyVersion,
        coverage: r.coverage,
        findingsCount: r.findings.length,
        rejected: r.rejected,
        deduped: r.deduped,
        feedbackCount: feedbackCounts.get(r.id) ?? 0,
        createdAt: r.createdAt
      }))
  }

  claim(id: string, ttl: number): string {
    const token = randomUUID()
    const now = Date.now()
    const r = this.db
      .prepare(
        'INSERT INTO leases VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET token=excluded.token,expires=excluded.expires WHERE leases.expires<?'
      )
      .run(id, token, now + ttl, now)
    if (r.changes !== 1) {
      throw Error('Review already running for this baseline/commit')
    }
    return token
  }

  release(id: string, token: string): void {
    this.db.prepare('DELETE FROM leases WHERE id = ? AND token = ?').run(id, token)
  }

  save(report: Report, token: string): void {
    const r = this.db
      .prepare(
        `INSERT INTO reports (id, data)
         SELECT ?, ?
         WHERE EXISTS(SELECT 1 FROM leases WHERE id = ? AND token = ?)
         ON CONFLICT(id) DO UPDATE SET data = excluded.data
         WHERE json_extract(reports.data, '$.coverage') = 'rules-only'
           AND json_extract(excluded.data, '$.coverage') != 'rules-only'`
      )
      .run(report.id, JSON.stringify(report), report.id, token)
    if (r.changes !== 1) {
      throw Error('Review already saved or lease lost')
    }
  }

  setFeedback(f: Feedback): void {
    if (!this.get(f.reportId)?.findings.some((x) => x.id === f.findingId)) {
      throw Error('Unknown finding')
    }
    this.db
      .prepare(
        'INSERT INTO feedback VALUES(?,?,?) ON CONFLICT(report_id,finding_id) DO UPDATE SET data=excluded.data'
      )
      .run(f.reportId, f.findingId, JSON.stringify(f))
  }

  reportFeedback(reportId: string): Feedback[] {
    return this.db
      .prepare('SELECT rowid, data FROM feedback WHERE report_id = ?')
      .all(reportId)
      .map((row) => ({
        rowid: Number(row.rowid),
        feedback: JSON.parse(String(row.data)) as Feedback
      }))
      .sort((a, b) => a.feedback.at.localeCompare(b.feedback.at) || a.rowid - b.rowid)
      .map((x) => x.feedback)
  }

  feedback(
    contextLoader?: (report: Report, finding: VerifiedFinding) => string | undefined
  ): FeedbackRecord[] {
    const entries = this.db
      .prepare('SELECT rowid, data FROM feedback')
      .all()
      .map((row) => ({
        rowid: Number(row.rowid),
        feedback: JSON.parse(String(row.data)) as Feedback
      }))
      .filter((x) => x.feedback.verdict !== 'deferred')
      .sort((a, b) => a.feedback.at.localeCompare(b.feedback.at) || a.rowid - b.rowid)

    const out: FeedbackRecord[] = []
    for (const { feedback } of entries) {
      const report = this.get(feedback.reportId)
      const finding = report?.findings.find((x) => x.id === feedback.findingId)
      if (!report || !finding) {
        continue
      }
      const context = contextLoader?.(report, finding)
      out.push({
        feedback,
        finding,
        report: {
          id: report.id,
          base: report.base,
          head: report.head,
          policyVersion: report.policyVersion,
          agent: report.agent
        },
        ...(context ? { context } : {})
      })
    }
    return out
  }

  addMissed(defect: MissedDefect): void {
    this.db
      .prepare('INSERT INTO missed VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data')
      .run(defect.id, JSON.stringify(defect))
  }

  reportMissed(head: string, base: string | null): MissedDefect[] {
    return this.missed().filter((m) => m.head === head && m.base === base)
  }

  missed(): MissedDefect[] {
    return this.db
      .prepare('SELECT rowid, data FROM missed')
      .all()
      .map((row) => ({
        rowid: Number(row.rowid),
        defect: JSON.parse(String(row.data)) as MissedDefect
      }))
      .sort((a, b) => a.defect.at.localeCompare(b.defect.at) || a.rowid - b.rowid)
      .map((x) => x.defect)
  }

  close(): void {
    this.db.close()
  }
}
