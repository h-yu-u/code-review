export type Severity = 'P0' | 'P1' | 'P2' | 'P3'
export type AnchorSide = 'after' | 'before'

export type Finding = {
  path: string
  line: number
  side?: AnchorSide
  category: string
  severity: Severity
  evidence: string
  reason: string
  suggestion: string
}

export type VerifiedFinding = Finding & {
  id: string
  side: AnchorSide
  source: 'rule' | 'agent'
}

export type ChangedFile = {
  path: string
  before: string | null
  after: string | null
  added: number[]
  removed?: number[]
  patch?: string
}

export type SkippedFile = {
  path: string
  reason: string
}

export type ReviewInput = {
  base: string | null
  head: string
  files: ChangedFile[]
  skipped: SkippedFile[]
}

export type ScopedHeuristic = {
  id: string
  appliesTo: {
    extensions?: string[]
    keywords?: string[]
  }
  category: string
  instruction: string
  source?: string
}

export type Policy = {
  version: string
  instructions: string[]
  rules: string[]
  heuristics?: ScopedHeuristic[]
}

export type Provider = 'codex' | 'claude' | 'opencode' | 'custom' | 'rules'

export type AgentConfig = {
  provider: Provider
  command?: string
  args?: string[]
  timeoutMs?: number
}

export type AgentResult = {
  findings: Finding[]
}

export type Report = {
  id: string
  base: string | null
  head: string
  policyVersion: string
  policyHash: string
  agent: string
  createdAt: string
  coverage: 'complete' | 'partial' | 'rules-only'
  skipped: SkippedFile[]
  rejected: number
  deduped: number
  findings: VerifiedFinding[]
  elapsedMs: number
}

export type FeedbackVerdict = 'confirmed' | 'false-positive' | 'deferred'

export type Feedback = {
  reportId: string
  findingId: string
  verdict: FeedbackVerdict
  note: string
  at: string
}

export type MissedDefect = {
  id: string
  base: string | null
  head: string
  path: string
  line: number
  side: AnchorSide
  category: string
  severity: Severity
  evidence: string
  note: string
  at: string
}

export type FeedbackRecord = {
  feedback: Feedback
  finding: VerifiedFinding
  report: Pick<Report, 'id' | 'base' | 'head' | 'policyVersion' | 'agent'>
  context?: string
}

export type ExpectedFinding = {
  path: string
  line: number
  endLine?: number
  side?: AnchorSide
  category: string
  aliases?: string[]
}

export type Case = {
  id: string
  family: string
  split: 'dev' | 'holdout'
  input: ReviewInput
  expected: ExpectedFinding[]
}
