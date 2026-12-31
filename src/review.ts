import { executeAgent } from './adapters.ts'
import { checkRules } from './rules.ts'
import type { AgentConfig, Policy, Report, ReviewInput } from './types.ts'
import { hash, parseFindings, verify } from './verify.ts'

export async function review(
  input: ReviewInput,
  policy: Policy,
  agent: AgentConfig
): Promise<Report> {
  const start = Date.now()
  const agentFindings =
    input.files.length && agent.provider !== 'rules'
      ? parseFindings(await executeAgent(agent, { kind: 'review', input, policy }))
      : []

  const checked = verify(input, checkRules(input, policy), agentFindings)
  const coverage: Report['coverage'] =
    agent.provider === 'rules'
      ? 'rules-only'
      : input.skipped.length || checked.rejected
        ? 'partial'
        : 'complete'

  return {
    id: hash([input.base, input.head]).slice(0, 24),
    base: input.base,
    head: input.head,
    policyVersion: policy.version,
    policyHash: hash(policy),
    agent: agent.provider,
    createdAt: new Date().toISOString(),
    coverage,
    skipped: input.skipped,
    rejected: checked.rejected,
    deduped: checked.deduped,
    findings: checked.findings,
    elapsedMs: Date.now() - start
  }
}
