import { createHash } from 'node:crypto'
import { canonicalCategory, CATEGORY_PATTERN, SEVERITIES } from './settings.ts'
import type { AnchorSide, Finding, ReviewInput, Severity, VerifiedFinding } from './types.ts'

export const hash = (v: unknown): string =>
  createHash('sha256').update(JSON.stringify(v)).digest('hex')

export function normalizeSide(side?: AnchorSide): AnchorSide {
  return side === 'before' ? 'before' : 'after'
}

export function parseFindings(v: unknown): Finding[] {
  const rawList = (v as { findings?: unknown })?.findings
  if (!Array.isArray(rawList) || rawList.length > 100) {
    throw Error('Invalid finding list')
  }

  const textFields = ['category', 'evidence', 'reason', 'suggestion'] as const
  return rawList.map((entry) => {
    const f = entry as Record<string, unknown>
    const validPath = Boolean(f) && typeof f.path === 'string' && Boolean(f.path.trim())
    const validLine = typeof f?.line === 'number' && Number.isSafeInteger(f.line) && f.line >= 1
    const validSide = f?.side === undefined || f.side === 'after' || f.side === 'before'
    const validSeverity =
      typeof f?.severity === 'string' && SEVERITIES.includes(f.severity as Severity)
    const validStrings = textFields.every(
      (k) => typeof f?.[k] === 'string' && Boolean((f[k] as string).trim()) && (f[k] as string).length <= 2500
    )
    const validCategory = typeof f?.category === 'string' && CATEGORY_PATTERN.test(f.category)

    if (!validPath || !validLine || !validSide || !validSeverity || !validStrings || !validCategory) {
      throw Error('Invalid finding schema')
    }

    return {
      path: f.path as string,
      line: f.line as number,
      side: normalizeSide(f.side as AnchorSide | undefined),
      category: f.category as string,
      severity: f.severity as Severity,
      evidence: f.evidence as string,
      reason: f.reason as string,
      suggestion: f.suggestion as string
    }
  })
}

export function anchor(f: Pick<Finding, 'path' | 'line' | 'category' | 'side'>): string {
  const side = normalizeSide(f.side)
  const category = canonicalCategory(f.category)
  return side === 'before'
    ? JSON.stringify([f.path, f.line, category, 'before'])
    : JSON.stringify([f.path, f.line, category])
}

export function verify(
  input: ReviewInput,
  rules: Finding[],
  agent: Finding[]
): { findings: VerifiedFinding[]; rejected: number; deduped: number } {
  const findings: VerifiedFinding[] = []
  const seen = new Set<string>()
  let rejected = 0
  let deduped = 0

  for (const [source, items] of [
    ['rule', rules],
    ['agent', agent]
  ] as const) {
    for (const f of items) {
      const file = input.files.find((x) => x.path === f.path)
      const side = normalizeSide(f.side)
      const allowedLines = side === 'before' ? (file?.removed ?? []) : file?.added
      const content = side === 'before' ? file?.before : file?.after
      const lineText = content?.split('\n')[f.line - 1]?.replace(/\r$/, '')
      const quote = f.evidence.trim()

      if (!file || !allowedLines?.includes(f.line) || !lineText || !quote || !lineText.includes(quote)) {
        rejected++
        continue
      }

      const key = anchor({ ...f, side })
      if (seen.has(key)) {
        deduped++
        continue
      }

      seen.add(key)
      findings.push({
        ...f,
        side,
        source,
        id: hash([input.head, key]).slice(0, 16)
      })
    }
  }

  findings.sort(
    (a, b) =>
      a.severity.localeCompare(b.severity) ||
      a.path.localeCompare(b.path) ||
      a.side.localeCompare(b.side) ||
      a.line - b.line ||
      a.category.localeCompare(b.category)
  )

  return { findings, rejected, deduped }
}
