// Illustrative offline adapter. Never use this as a real reviewer.
let raw = ''
for await (const chunk of process.stdin) {
  raw += chunk
}

const req = JSON.parse(raw)
if (req.protocolVersion !== 1) {
  process.exit(3)
}

if (req.kind === 'learn') {
  const missedCount = Array.isArray(req.missed) ? req.missed.length : 0
  const extra =
    missedCount > 0
      ? `Inspect validated feedback patterns and ${missedCount} missed defect(s) before reporting.`
      : 'Inspect validated feedback patterns before reporting.'
  console.log(
    JSON.stringify({
      ...req.policy,
      version: 'example-candidate',
      instructions: [...req.policy.instructions, extra]
    })
  )
} else {
  const findings = []
  for (const f of req.input.files) {
    if (f.after !== null) {
      const afterRows = f.after.split('\n')
      for (const line of f.added) {
        const text = afterRows[line - 1]
        if (text?.includes('DEMO_BUG')) {
          findings.push({
            path: f.path,
            line,
            side: 'after',
            category: 'demo-bug',
            severity: 'P2',
            evidence: text.trim(),
            reason: 'Synthetic marker for adapter testing.',
            suggestion: 'Remove the marker.'
          })
        }
      }
    }
    if (f.before !== null && Array.isArray(f.removed)) {
      const beforeRows = f.before.split('\n')
      for (const line of f.removed) {
        const text = beforeRows[line - 1]
        if (text?.includes('REMOVED_GUARD')) {
          findings.push({
            path: f.path,
            line,
            side: 'before',
            category: 'authorization',
            severity: 'P1',
            evidence: text.trim(),
            reason: 'Synthetic authorization guard was deleted.',
            suggestion: 'Restore the authorization check before performing the privileged action.'
          })
        }
      }
    }
  }
  console.log(JSON.stringify({ findings }))
}
