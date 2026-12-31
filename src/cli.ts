#!/usr/bin/env node
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { executeAgent } from './adapters.ts'
import { compare, validateCases } from './evaluate.ts'
import {
  buildInput,
  gitDir,
  readAnchorLine,
  readSnippetContext,
  resolveCommitPair,
  root
} from './git.ts'
import { review } from './review.ts'
import {
  CATEGORY_PATTERN,
  config,
  DEFAULT_POLICY,
  DEFAULT_TIMEOUT,
  readJson,
  SEVERITIES,
  validateAgent,
  validatePolicy
} from './settings.ts'
import { Store } from './store.ts'
import type { AnchorSide, Feedback, MissedDefect, Severity } from './types.ts'
import { anchor, hash, normalizeSide } from './verify.ts'

const help = `review run [commit] [--base SHA] [--repo DIR] [--config FILE] [--agent codex|claude|opencode|rules] [--policy FILE]
review list [--limit N] [--repo DIR]
review show [REPORT_ID|commit] [--base SHA] [--repo DIR]
review feedback REPORT_ID FINDING_ID confirmed|false-positive|deferred --note TEXT [--repo DIR]
review miss [commit] --path FILE --line N --category CAT --note TEXT [--side after|before] [--severity P0|P1|P2|P3] [--base SHA] [--repo DIR]
review learn --out candidate.json [--policy FILE] [--config FILE] [--repo DIR]
review evaluate --cases cases.json --candidate candidate.json [--policy FILE] [--split dev|holdout] [--line-tolerance N] [--trials N] [--config FILE] [--agent rules]
All reports are local JSON. A completed agent report is reused for the same base + commit; rules-only reports can be upgraded by a full agent run.
`

const print = (x: unknown) => console.log(JSON.stringify(x, null, 2))

function parseIntOption(name: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined) {
    return fallback
  }
  const n = Number(raw)
  if (!Number.isSafeInteger(n)) {
    throw Error(`Invalid integer for --${name}`)
  }
  return n
}

async function main(): Promise<void> {
  const { positionals: p, values: v } = parseArgs({
    allowPositionals: true,
    options: {
      base: { type: 'string' },
      repo: { type: 'string' },
      config: { type: 'string' },
      agent: { type: 'string' },
      policy: { type: 'string' },
      note: { type: 'string' },
      out: { type: 'string' },
      cases: { type: 'string' },
      candidate: { type: 'string' },
      split: { type: 'string' },
      limit: { type: 'string' },
      path: { type: 'string' },
      line: { type: 'string' },
      side: { type: 'string' },
      category: { type: 'string' },
      severity: { type: 'string' },
      'line-tolerance': { type: 'string' },
      trials: { type: 'string' },
      help: { type: 'boolean' }
    }
  })

  if (v.help || !p.length) {
    console.log(help)
    return
  }

  const policy = v.policy ? validatePolicy(readJson(v.policy)) : DEFAULT_POLICY
  const cfg = config(v.config)
  const agent = v.agent ? validateAgent({ provider: v.agent as typeof cfg.reviewer.provider }) : cfg.reviewer

  if (p[0] === 'evaluate') {
    if (!v.cases || !v.candidate) {
      throw Error('--cases and --candidate required')
    }
    const split = v.split ?? 'dev'
    if (split !== 'dev' && split !== 'holdout') {
      throw Error('Invalid split')
    }
    const lineTolerance = parseIntOption('line-tolerance', v['line-tolerance'], 1)
    const trials = parseIntOption('trials', v.trials, 1)
    print(
      await compare(
        validateCases(readJson(v.cases)),
        policy,
        validatePolicy(readJson(v.candidate)),
        agent,
        split,
        { lineTolerance, trials }
      )
    )
    return
  }

  const repo = root(v.repo ?? process.cwd())
  const store = new Store(join(gitDir(repo), 'code-review.sqlite'))

  try {
    if (p[0] === 'run') {
      const input = buildInput(repo, p[1] ?? 'HEAD', v.base)
      const id = hash([input.base, input.head]).slice(0, 24)
      const canReuse = (cached: ReturnType<typeof store.get>) =>
        Boolean(cached && (cached.coverage !== 'rules-only' || agent.provider === 'rules'))

      const initialCached = store.get(id)
      if (canReuse(initialCached)) {
        print({ ...initialCached, cached: true })
        return
      }

      const token = store.claim(id, (agent.timeoutMs ?? DEFAULT_TIMEOUT) + 60_000)
      try {
        const rechecked = store.get(id)
        if (canReuse(rechecked)) {
          print({ ...rechecked, cached: true })
          return
        }
        const result = await review(input, policy, agent)
        store.save(result, token)
        print({
          ...result,
          cached: false,
          ...(rechecked?.coverage === 'rules-only' ? { upgradedFromRulesOnly: true } : {})
        })
      } finally {
        store.release(id, token)
      }
    } else if (p[0] === 'list') {
      const limit = parseIntOption('limit', v.limit, 20)
      if (limit < 1 || limit > 200) {
        throw Error('--limit must be between 1 and 200')
      }
      print({ reports: store.list(limit) })
    } else if (p[0] === 'show') {
      const target = p[1]
      let report = target && !v.base ? store.get(target) : undefined
      if (!report) {
        const pair = resolveCommitPair(repo, target ?? 'HEAD', v.base)
        const id = hash([pair.base, pair.head]).slice(0, 24)
        report = store.get(id)
      }
      if (!report) {
        throw Error('No saved report found')
      }
      print({
        ...report,
        feedback: store.reportFeedback(report.id),
        missed: store.reportMissed(report.head, report.base)
      })
    } else if (p[0] === 'feedback') {
      const verdict = p[3]
      if (
        !p[1] ||
        !p[2] ||
        !['confirmed', 'false-positive', 'deferred'].includes(verdict) ||
        !v.note?.trim()
      ) {
        throw Error('Provide report ID, finding ID, verdict and --note')
      }
      const feedback: Feedback = {
        reportId: p[1],
        findingId: p[2],
        verdict: verdict as Feedback['verdict'],
        note: v.note.slice(0, 2000),
        at: new Date().toISOString()
      }
      store.setFeedback(feedback)
      print(feedback)
    } else if (p[0] === 'miss') {
      const line = parseIntOption('line', v.line, -1)
      const sideRaw = v.side ?? 'after'
      const severityRaw = (v.severity ?? 'P2') as Severity
      if (
        !v.path?.trim() ||
        line < 1 ||
        (sideRaw !== 'after' && sideRaw !== 'before') ||
        !v.category ||
        !CATEGORY_PATTERN.test(v.category) ||
        !SEVERITIES.includes(severityRaw) ||
        !v.note?.trim()
      ) {
        throw Error(
          'Provide --path, --line, kebab-case --category, --note (and optional --side after|before, --severity P0..P3)'
        )
      }
      const side: AnchorSide = normalizeSide(sideRaw)
      const { base, head } = resolveCommitPair(repo, p[1] ?? 'HEAD', v.base)
      const evidence = readAnchorLine(repo, base, head, v.path.trim(), line, side)
      const key = anchor({ path: v.path.trim(), line, side, category: v.category })
      const missed: MissedDefect = {
        id: hash([base, head, key]).slice(0, 24),
        base,
        head,
        path: v.path.trim(),
        line,
        side,
        category: v.category,
        severity: severityRaw,
        evidence,
        note: v.note.trim().slice(0, 2000),
        at: new Date().toISOString()
      }
      store.addMissed(missed)
      print(missed)
    } else if (p[0] === 'learn') {
      if (!v.out) {
        throw Error('--out required; active policy is never overwritten')
      }
      const feedback = store
        .feedback((rep, f) =>
          readSnippetContext(repo, rep.base, rep.head, f.path, f.line, f.side)
        )
        .slice(-30)
      const missed = store.missed().slice(-30)
      if (!feedback.length && !missed.length) {
        throw Error('No confirmed/false-positive feedback or missed defects')
      }
      const proposed = validatePolicy(
        await executeAgent(cfg.learner, { kind: 'learn', policy, feedback, missed })
      )
      if (proposed.version === policy.version) {
        throw Error('Candidate must have a new version')
      }
      writeFileSync(v.out, `${JSON.stringify(proposed, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
      print({
        candidate: v.out,
        status: 'unvalidated',
        next: 'evaluate on dev then independent holdout; explicit human adoption'
      })
    } else {
      throw Error(`Unknown command: ${p[0]}`)
    }
  } finally {
    store.close()
  }
}

main().catch((e) => {
  console.error('review:', e instanceof Error ? e.message : String(e))
  process.exitCode = 1
})
