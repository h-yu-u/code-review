import { review } from './review.ts'
import { canonicalCategory, CATEGORY_PATTERN } from './settings.ts'
import type {
  AgentConfig,
  Case,
  ExpectedFinding,
  Policy,
  VerifiedFinding
} from './types.ts'
import { anchor, hash, normalizeSide } from './verify.ts'

export type EvaluateOptions = {
  lineTolerance?: number
  trials?: number
}

export function validateCases(value: unknown): Case[] {
  if (!Array.isArray(value) || !value.length || value.length > 100) {
    throw Error('Expected 1–100 labeled cases')
  }

  const ids = new Set<string>()
  const families = new Map<string, string>()
  const snapshots = new Map<string, string>()

  for (const rawCase of value) {
    const c = rawCase as Case
    if (
      !c ||
      typeof c.id !== 'string' ||
      !c.id ||
      ids.has(c.id) ||
      typeof c.family !== 'string' ||
      !c.family ||
      !['dev', 'holdout'].includes(c.split) ||
      !Array.isArray(c.input?.files) ||
      !Array.isArray(c.input?.skipped) ||
      !Array.isArray(c.expected)
    ) {
      throw Error('Invalid case')
    }

    if (c.input.skipped.length) {
      throw Error('Evaluation cases must have full supplied context')
    }

    for (const f of c.input.files) {
      const validStrings =
        typeof f.path === 'string' &&
        Boolean(f.path) &&
        (f.before === null || typeof f.before === 'string') &&
        (f.after === null || typeof f.after === 'string') &&
        !(f.before === null && f.after === null)
      const afterLen = f.after === null ? 0 : f.after.split('\n').length
      const beforeLen = f.before === null ? 0 : f.before.split('\n').length
      const validAdded =
        Array.isArray(f.added) &&
        f.added.every((n: unknown) => Number.isSafeInteger(n) && Number(n) > 0 && Number(n) <= afterLen)
      const validRemoved =
        f.removed === undefined ||
        (Array.isArray(f.removed) &&
          f.removed.every(
            (n: unknown) => Number.isSafeInteger(n) && Number(n) > 0 && Number(n) <= beforeLen
          ))

      if (!validStrings || !validAdded || !validRemoved) {
        throw Error('Invalid case file')
      }
    }

    const expectedAnchors = new Set<string>()
    for (const exp of c.expected) {
      const side = normalizeSide(exp.side)
      const validCategory = typeof exp.category === 'string' && CATEGORY_PATTERN.test(exp.category)
      const validAliases =
        exp.aliases === undefined ||
        (Array.isArray(exp.aliases) &&
          exp.aliases.every((a) => typeof a === 'string' && CATEGORY_PATTERN.test(a)))
      const validEndLine =
        exp.endLine === undefined ||
        (Number.isSafeInteger(exp.endLine) && exp.endLine >= exp.line)
      const matchingFile = c.input.files.find((x) => x.path === exp.path)
      const changedLines = side === 'before' ? (matchingFile?.removed ?? []) : matchingFile?.added
      const key = anchor(exp)

      if (
        !validCategory ||
        !validAliases ||
        !Number.isSafeInteger(exp.line) ||
        exp.line < 1 ||
        !validEndLine ||
        !matchingFile ||
        !changedLines?.includes(exp.line) ||
        expectedAnchors.has(key)
      ) {
        throw Error('Invalid/duplicate expected anchor')
      }
      expectedAnchors.add(key)
    }

    if (families.has(c.family) && families.get(c.family) !== c.split) {
      throw Error('Defect family leaks across splits')
    }

    const fingerprint = hash(
      c.input.files.map((f) => [f.path, f.before, f.after, f.added, f.removed ?? []])
    )
    if (snapshots.has(fingerprint)) {
      throw Error(
        snapshots.get(fingerprint) !== c.split
          ? 'Duplicate code snapshot across splits'
          : 'Duplicate code snapshot within split'
      )
    }

    snapshots.set(fingerprint, c.split)
    families.set(c.family, c.split)
    ids.add(c.id)
  }

  return value as Case[]
}

export function matchFindings(
  expected: ExpectedFinding[],
  predicted: VerifiedFinding[],
  lineTolerance = 1
): { tp: number; fp: number; fn: number } {
  type Pair = { ei: number; pi: number; distance: number; exactCategory: boolean }
  const pairs: Pair[] = []

  for (let ei = 0; ei < expected.length; ei++) {
    const exp = expected[ei]
    const expSide = normalizeSide(exp.side)
    const startLine = exp.line
    const endLine = exp.endLine ?? exp.line
    const accepted = new Set<string>([
      canonicalCategory(exp.category),
      ...(exp.aliases ?? []).map(canonicalCategory)
    ])

    for (let pi = 0; pi < predicted.length; pi++) {
      const pred = predicted[pi]
      if (pred.path !== exp.path || normalizeSide(pred.side) !== expSide) {
        continue
      }
      const predCat = canonicalCategory(pred.category)
      if (!accepted.has(predCat) && pred.category !== exp.category) {
        continue
      }
      const distance =
        pred.line >= startLine && pred.line <= endLine
          ? 0
          : Math.min(Math.abs(pred.line - startLine), Math.abs(pred.line - endLine))
      if (distance <= lineTolerance) {
        pairs.push({
          ei,
          pi,
          distance,
          exactCategory: pred.category === exp.category
        })
      }
    }
  }

  pairs.sort(
    (a, b) =>
      a.distance - b.distance ||
      Number(b.exactCategory) - Number(a.exactCategory) ||
      a.ei - b.ei ||
      a.pi - b.pi
  )

  const matchedExp = new Set<number>()
  const matchedPred = new Set<number>()
  for (const p of pairs) {
    if (!matchedExp.has(p.ei) && !matchedPred.has(p.pi)) {
      matchedExp.add(p.ei)
      matchedPred.add(p.pi)
    }
  }

  const tp = matchedExp.size
  const fp = predicted.length - matchedPred.size
  const fn = expected.length - matchedExp.size
  return { tp, fp, fn }
}

function normalizeOptions(options?: EvaluateOptions): { lineTolerance: number; trials: number } {
  const lineTolerance = options?.lineTolerance ?? 1
  const trials = options?.trials ?? 1
  if (!Number.isSafeInteger(lineTolerance) || lineTolerance < 0 || lineTolerance > 5) {
    throw Error('lineTolerance must be an integer between 0 and 5')
  }
  if (!Number.isSafeInteger(trials) || trials < 1 || trials > 10) {
    throw Error('trials must be an integer between 1 and 10')
  }
  return { lineTolerance, trials }
}

export async function evaluate(
  cases: Case[],
  policy: Policy,
  agent: AgentConfig,
  split: Case['split'],
  options?: EvaluateOptions
) {
  const { lineTolerance, trials } = normalizeOptions(options)
  const selected = cases.filter((c) => c.split === split)
  if (!selected.length) {
    throw Error('No cases for selected split')
  }

  const perCaseTotals = selected.map((c) => ({
    id: c.id,
    tp: 0,
    fp: 0,
    fn: 0,
    rejected: 0
  }))

  let totalTp = 0
  let totalFp = 0
  let totalFn = 0
  let elapsedMs = 0

  for (let t = 0; t < trials; t++) {
    for (let i = 0; i < selected.length; i++) {
      const c = selected[i]
      // Expected answers are never included in the request.
      const r = await review(c.input, policy, agent)
      const matched = matchFindings(c.expected, r.findings, lineTolerance)
      totalTp += matched.tp
      totalFp += matched.fp
      totalFn += matched.fn
      elapsedMs += r.elapsedMs

      perCaseTotals[i].tp += matched.tp
      perCaseTotals[i].fp += matched.fp
      perCaseTotals[i].fn += matched.fn
      perCaseTotals[i].rejected += r.rejected
    }
  }

  const scale = (n: number) => (trials === 1 ? n : Number((n / trials).toFixed(4)))
  const results = perCaseTotals.map((row) => ({
    id: row.id,
    tp: scale(row.tp),
    fp: scale(row.fp),
    fn: scale(row.fn),
    rejected: scale(row.rejected)
  }))

  return {
    split,
    policyVersion: policy.version,
    trials,
    lineTolerance,
    tp: scale(totalTp),
    fp: scale(totalFp),
    fn: scale(totalFn),
    precision: totalTp + totalFp ? totalTp / (totalTp + totalFp) : null,
    recall: totalTp + totalFn ? totalTp / (totalTp + totalFn) : null,
    elapsedMs,
    results
  }
}

export async function compare(
  cases: Case[],
  baseline: Policy,
  candidate: Policy,
  agent: AgentConfig,
  split: Case['split'],
  options?: EvaluateOptions
) {
  const a = await evaluate(cases, baseline, agent, split, options)
  const b = await evaluate(cases, candidate, agent, split, options)
  const regression = b.results.some(
    (x, i) =>
      x.fp > a.results[i].fp || x.fn > a.results[i].fn || x.rejected > a.results[i].rejected
  )
  const improved = !regression && (b.fp < a.fp || b.fn < a.fn)
  const eligible = split === 'holdout' && improved

  return {
    baseline: a,
    candidate: b,
    regression,
    improved,
    eligibleForHumanPromotion: eligible
  }
}
