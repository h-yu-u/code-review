import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { test } from 'node:test'
import {
  decode,
  executeAgent,
  resolveCommandForPlatform
} from '../src/adapters.ts'
import { compare, matchFindings, validateCases } from '../src/evaluate.ts'
import { addedLines, buildInput, compactInputForAgent, diffLines } from '../src/git.ts'
import { review } from '../src/review.ts'
import { checkRules } from '../src/rules.ts'
import {
  DEFAULT_POLICY,
  readJson,
  selectActiveHeuristics,
  validatePolicy
} from '../src/settings.ts'
import { Store } from '../src/store.ts'
import type { Case, Finding, Report, ReviewInput } from '../src/types.ts'
import { parseFindings, verify } from '../src/verify.ts'
import { buildPairedCasesFromFix } from '../scripts/harvest-oss.ts'

const cli = resolve('src/cli.ts')
const mock = resolve('examples/mock-agent.mjs')

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim()
}

function fixture(fn: (dir: string) => void | Promise<void>): void | Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'cr-test-'))
  let isAsync = false
  try {
    git(dir, 'init', '-q')
    git(dir, 'config', 'user.name', 'Test')
    git(dir, 'config', 'user.email', 'test@example.invalid')
    const res = fn(dir)
    if (res && typeof (res as Promise<void>).then === 'function') {
      isAsync = true
      return (res as Promise<void>).finally(() => {
        rmSync(dir, { recursive: true, force: true })
      })
    }
  } finally {
    if (!isAsync) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

const write = (dir: string, path: string, content: string | Buffer) =>
  writeFileSync(join(dir, path), content)

function commit(dir: string): void {
  git(dir, 'add', '-A')
  git(dir, 'commit', '-qm', 'fixture')
}

function cmd(dir: string, ...args: string[]) {
  return JSON.parse(
    execFileSync(process.execPath, [cli, ...args, '--repo', dir], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    })
  )
}

const sampleFinding: Finding = {
  path: 'app.ts',
  line: 1,
  category: 'demo-bug',
  severity: 'P2',
  evidence: 'DEMO_BUG',
  reason: 'reachable defect',
  suggestion: 'remove marker'
}

const sampleInput: ReviewInput = {
  base: null,
  head: 'test',
  files: [
    {
      path: 'app.ts',
      before: null,
      after: 'DEMO_BUG\nnormal\n',
      added: [1]
    }
  ],
  skipped: []
}

test('hunk parsing handles file headers, shifts, and removed lines', () => {
  const diff = '+++ b/a\n@@ -2,2 +2,3 @@\n-old\n+new\n other\n++starts plus\n'
  assert.deepEqual(addedLines(diff), [2, 4])
  assert.deepEqual(diffLines(diff), { added: [2, 4], removed: [2] })
})

test('root commit and immutable snapshot ignore dirty tree', () =>
  fixture((d) => {
    write(d, 'app.ts', 'DEMO_BUG\n')
    commit(d)
    write(d, 'app.ts', 'dirty\n')
    const i = buildInput(d)
    assert.equal(i.base, null)
    assert.equal(i.files[0].after, 'DEMO_BUG\n')
    assert.deepEqual(i.files[0].added, [1])
  }))

test('parent baseline tracks deletions, handles valid U+FFFD UTF-8, and excludes binary/secrets', () =>
  fixture((d) => {
    write(d, 'app.ts', 'let x=1\nREMOVED_GUARD()\nlet y=2\n')
    write(d, 'old.ts', 'export const legacy = true\n')
    commit(d)

    write(d, 'app.ts', 'let x=2\nlet y=2\n')
    rmSync(join(d, 'old.ts'))
    write(d, 'replacement-char.ts', 'const replacement = "\uFFFD"\n')
    write(d, 'invalid.bin', Buffer.from([0xff, 0xfe, 0x80]))
    write(d, '.env', 'PRIVATE_VALUE=secret')
    commit(d)

    const i = buildInput(d)
    const appFile = i.files.find((f) => f.path === 'app.ts')!
    const deletedFile = i.files.find((f) => f.path === 'old.ts')!
    const utf8File = i.files.find((f) => f.path === 'replacement-char.ts')!

    assert.equal(appFile.before, 'let x=1\nREMOVED_GUARD()\nlet y=2\n')
    assert.deepEqual(appFile.added, [1])
    assert.deepEqual(appFile.removed, [1, 2])

    assert.equal(deletedFile.after, null)
    assert.equal(deletedFile.before, 'export const legacy = true\n')
    assert.deepEqual(deletedFile.removed, [1])

    assert.ok(utf8File.after?.includes('\uFFFD'))
    assert.equal(i.skipped.length, 2)
    assert.ok(i.skipped.some((s) => s.path === '.env' && /sensitive/.test(s.reason)))
    assert.ok(i.skipped.some((s) => s.path === 'invalid.bin' && /non-UTF-8/.test(s.reason)))
    assert.ok(!JSON.stringify(i).includes('PRIVATE_VALUE'))
  }))

test('context budget compacts large files into line-numbered patches instead of skipping', () =>
  fixture((d) => {
    const padding = Array.from({ length: 500 }, (_, idx) => `const line_${idx} = ${idx};`).join('\n')
    for (let k = 1; k <= 4; k++) {
      write(d, `mod${k}.ts`, `${padding}\nexport const v = 1;\n`)
    }
    commit(d)

    for (let k = 1; k <= 4; k++) {
      write(d, `mod${k}.ts`, `${padding}\nexport const v = ${k + 1};\n`)
    }
    commit(d)

    const i = buildInput(d)
    assert.equal(i.files.length, 4)
    assert.equal(i.skipped.length, 0)

    const compacted = compactInputForAgent(i)
    for (const cf of compacted.files) {
      assert.equal(cf.before, undefined)
      assert.equal(cf.after, undefined)
      assert.match(cf.patch ?? '', /\[after:501\] \+export const v =/)
    }
  }))

test('validates malformed findings rather than treating them as clean', () => {
  assert.throws(() => parseFindings({ findings: [{ ...sampleFinding, severity: 'bad' }] }))
  assert.throws(() => parseFindings({ findings: [{ ...sampleFinding, side: 'middle' }] }))
})

test('separates fabricated anchor rejections from valid deduplication and verifies before-side deletions', async () => {
  const r = verify(
    sampleInput,
    [],
    [
      sampleFinding,
      sampleFinding,
      { ...sampleFinding, line: 2, evidence: 'normal' },
      { ...sampleFinding, evidence: 'wrong' }
    ]
  )
  assert.equal(r.findings.length, 1)
  assert.equal(r.deduped, 1)
  assert.equal(r.rejected, 2)

  // Rule + agent reporting the same conflict marker (even via alias) should dedupe without partial/rejection penalty.
  const conflictInput: ReviewInput = {
    base: 'a',
    head: 'b',
    files: [
      {
        path: 'app.ts',
        before: 'const x = 1\n',
        after: '<<<<<<< HEAD\nconst x = 1\n=======\nconst x = 2\n>>>>>>> branch\n',
        added: [1, 2, 3, 4, 5]
      }
    ],
    skipped: []
  }
  const overlap = verify(conflictInput, checkRules(conflictInput, DEFAULT_POLICY), [
    {
      path: 'app.ts',
      line: 1,
      side: 'after',
      category: 'merge-conflict',
      severity: 'P1',
      evidence: '<<<<<<< HEAD',
      reason: 'Merge conflict left in file',
      suggestion: 'Resolve conflict'
    }
  ])
  assert.equal(overlap.findings.length, 1)
  assert.equal(overlap.rejected, 0)
  assert.equal(overlap.deduped, 1)

  // Verify before-side deletion anchor via mock agent.
  const deletionInput: ReviewInput = {
    base: 'base1',
    head: 'head1',
    files: [
      {
        path: 'auth.ts',
        before: 'function run() {\n  REMOVED_GUARD()\n  doAction()\n}\n',
        after: 'function run() {\n  doAction()\n}\n',
        added: [],
        removed: [2]
      }
    ],
    skipped: []
  }
  const deletionReport = await review(deletionInput, DEFAULT_POLICY, {
    provider: 'custom',
    command: process.execPath,
    args: [mock]
  })
  assert.equal(deletionReport.coverage, 'complete')
  assert.equal(deletionReport.rejected, 0)
  assert.equal(deletionReport.findings.length, 1)
  assert.equal(deletionReport.findings[0].side, 'before')
  assert.equal(deletionReport.findings[0].line, 2)
})

test('does not report incomplete conflict marker and handles CRLF conflict markers', () => {
  assert.equal(
    checkRules(
      { ...sampleInput, files: [{ ...sampleInput.files[0], after: '<<<<<<< LEFT\n' }] },
      DEFAULT_POLICY
    ).length,
    0
  )
  assert.equal(
    checkRules(
      {
        ...sampleInput,
        files: [
          {
            ...sampleInput.files[0],
            after: '<<<<<<< LEFT\r\n1\r\n=======\r\n2\r\n>>>>>>> RIGHT\r\n',
            added: [1, 2, 3, 4, 5]
          }
        ]
      },
      DEFAULT_POLICY
    ).length,
    1
  )
})

test('policy cannot introduce executable rules', () =>
  assert.throws(() => validatePolicy({ ...DEFAULT_POLICY, rules: ['exec-anything'] })))

test('provider event normalization handles chunked OpenCode streams and fenced JSON', () => {
  assert.deepEqual(
    decode(
      'codex',
      `${JSON.stringify({
        type: 'item.completed',
        item: { type: 'agent_message', text: '```json\n{"findings":[]}\n```' }
      })}\n{"type":"turn.completed"}`
    ),
    { findings: [] }
  )
  assert.deepEqual(decode('claude', '{"structured_output":{"findings":[]}}'), { findings: [] })
  assert.deepEqual(
    decode(
      'opencode',
      '{"type":"text","part":{"text":"{\\"find"}}\n{"type":"text","part":{"text":"ings\\":[]}"}}'
    ),
    { findings: [] }
  )
  assert.throws(() => decode('codex', '{"type":"turn.failed"}'))
})

test('Windows .cmd shim resolution and relative ./ command execution', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cr-shim-'))
  try {
    const jsEntry = join(dir, 'node_modules', 'pkg', 'cli.js')
    rmSync(join(dir, 'node_modules'), { recursive: true, force: true })
    execFileSync(process.execPath, [
      '-e',
      `import('node:fs').then(fs => { fs.mkdirSync(${JSON.stringify(join(dir, 'node_modules', 'pkg'))}, { recursive: true }); fs.writeFileSync(${JSON.stringify(jsEntry)}, 'console.log(1)'); })`
    ])
    writeFileSync(
      join(dir, 'codex.cmd'),
      '@ECHO off\r\n"%dp0%\\node_modules\\pkg\\cli.js" %*\r\n'
    )
    writeFileSync(join(dir, 'custom-tool.cmd'), '@ECHO off\r\necho hello\r\n')

    const npmResolved = resolveCommandForPlatform(
      'codex',
      ['exec', '-'],
      { PATH: dir },
      'win32',
      '/usr/bin/node'
    )
    assert.equal(npmResolved.command, '/usr/bin/node')
    assert.deepEqual(npmResolved.args, [jsEntry, 'exec', '-'])
    assert.equal(npmResolved.windowsVerbatimArguments, false)

    const batResolved = resolveCommandForPlatform(
      'custom-tool',
      ['--flag', 'a b'],
      { PATH: dir, ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      'win32'
    )
    assert.equal(batResolved.command, 'C:\\Windows\\System32\\cmd.exe')
    assert.equal(batResolved.windowsVerbatimArguments, true)
    assert.equal(batResolved.args[0], '/d')

    if (process.platform !== 'win32') {
      const localScript = join(dir, 'rel-agent.mjs')
      writeFileSync(
        localScript,
        `#!${process.execPath}\n${readFileSync(mock, 'utf8')}`
      )
      chmodSync(localScript, 0o755)
      const relCmd = `./${relative(process.cwd(), localScript)}`
      const out = await executeAgent(
        { provider: 'custom', command: relCmd },
        { kind: 'review', input: sampleInput, policy: DEFAULT_POLICY }
      )
      assert.equal(parseFindings(out).length, 1)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('custom adapter real subprocess, stderr diagnostics, and timeout cleanup', async () => {
  const result = await executeAgent(
    { provider: 'custom', command: process.execPath, args: [mock] },
    { kind: 'review', input: sampleInput, policy: DEFAULT_POLICY }
  )
  assert.equal(parseFindings(result).length, 1)

  await assert.rejects(
    executeAgent(
      {
        provider: 'custom',
        command: process.execPath,
        args: ['-e', 'console.error("auth token expired"); process.exit(2)']
      },
      { kind: 'review', input: sampleInput, policy: DEFAULT_POLICY }
    ),
    /exited with code 2: auth token expired/
  )

  await assert.rejects(
    executeAgent(
      {
        provider: 'custom',
        command: process.execPath,
        args: ['-e', 'setInterval(()=>{},1000)'],
        timeoutMs: 100
      },
      { kind: 'review', input: sampleInput, policy: DEFAULT_POLICY }
    ),
    /timed out/
  )
})

test('CLI upgrades rules-only report to full agent review, supports list/show/miss, and learns without mutation', () =>
  fixture((d) => {
    write(d, 'app.ts', 'DEMO_BUG\nconst unguarded = true\n')
    commit(d)

    const cfgPath = join(d, '.git', 'config-review.json')
    const outPath = join(d, '.git', 'candidate.json')
    writeFileSync(
      cfgPath,
      JSON.stringify({
        agents: {
          reviewer: { provider: 'custom', command: process.execPath, args: [mock] },
          learner: { provider: 'custom', command: process.execPath, args: [mock] }
        }
      })
    )

    // 1. Offline rules-only trial does NOT permanently lock out full agent review.
    const rulesOnly = cmd(d, 'run', 'HEAD', '--agent', 'rules')
    assert.equal(rulesOnly.coverage, 'rules-only')
    assert.equal(rulesOnly.cached, false)

    // 2. Full agent review upgrades the rules-only placeholder.
    const full = cmd(d, 'run', 'HEAD', '--config', cfgPath)
    assert.equal(full.id, rulesOnly.id)
    assert.equal(full.cached, false)
    assert.equal(full.upgradedFromRulesOnly, true)
    assert.equal(full.agent, 'custom')
    assert.equal(full.findings.length, 1)

    // 3. Subsequent runs (even with --agent rules) reuse the completed agent report.
    const again = cmd(d, 'run', 'HEAD', '--agent', 'rules', '--config', cfgPath)
    assert.equal(again.id, full.id)
    assert.equal(again.cached, true)
    assert.equal(again.agent, 'custom')

    // 4. Record feedback and a missed defect, inspect via list and show.
    cmd(
      d,
      'feedback',
      full.id,
      full.findings[0].id,
      'confirmed',
      '--note',
      'Verified synthetic marker',
      '--config',
      cfgPath
    )
    const missed = cmd(
      d,
      'miss',
      'HEAD',
      '--path',
      'app.ts',
      '--line',
      '2',
      '--category',
      'authorization',
      '--note',
      'Missing permission guard'
    )
    assert.equal(missed.evidence, 'const unguarded = true')

    const listed = cmd(d, 'list')
    assert.equal(listed.reports.length, 1)
    assert.equal(listed.reports[0].feedbackCount, 1)

    const shown = cmd(d, 'show', 'HEAD')
    assert.equal(shown.id, full.id)
    assert.equal(shown.feedback.length, 1)
    assert.equal(shown.missed.length, 1)

    // 5. Learn proposes a candidate incorporating feedback and missed defects without git worktree mutation.
    const learned = cmd(d, 'learn', '--out', outPath, '--config', cfgPath)
    assert.equal(learned.status, 'unvalidated')
    const candidatePolicy = JSON.parse(readFileSync(outPath, 'utf8'))
    assert.ok(
      candidatePolicy.instructions.some((s: string) => s.includes('1 missed defect(s)'))
    )
    assert.equal(git(d, 'status', '--porcelain'), '')
  }))

test('feedback ordering is strictly chronological rather than sorted by report SHA hash', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cr-store-'))
  try {
    const store = new Store(join(dir, 'code-review.sqlite'))
    try {
      // Insert 35 reports whose IDs intentionally invert chronological order (older reports have 'zz...' hashes, newest has '00...').
      for (let idx = 0; idx < 35; idx++) {
        const prefix = String(35 - idx).padStart(2, '0')
        const reportId = `${prefix}_report_hash`
        const findingId = `f_${idx}`
        const token = store.claim(reportId, 10_000)
        const report: Report = {
          id: reportId,
          base: null,
          head: `commit_${idx}`,
          policyVersion: 'baseline-1',
          policyHash: 'h',
          agent: 'custom',
          createdAt: new Date(1_700_000_000_000 + idx * 1000).toISOString(),
          coverage: 'complete',
          skipped: [],
          rejected: 0,
          deduped: 0,
          findings: [
            {
              ...sampleFinding,
              id: findingId,
              side: 'after',
              source: 'agent'
            }
          ],
          elapsedMs: 10
        }
        store.save(report, token)
        store.release(reportId, token)
        store.setFeedback({
          reportId,
          findingId,
          verdict: 'confirmed',
          note: `note-${idx}`,
          at: new Date(1_700_000_000_000 + idx * 1000).toISOString()
        })
      }

      const recent30 = store.feedback().slice(-30)
      assert.equal(recent30.length, 30)
      assert.equal(recent30[0].feedback.note, 'note-5')
      assert.equal(recent30[29].feedback.note, 'note-34')
    } finally {
      store.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('failure does not become a clean cached report', () =>
  fixture((d) => {
    write(d, 'app.ts', 'DEMO_BUG\n')
    commit(d)
    const c = join(d, '.git', 'bad-review.json')
    writeFileSync(
      c,
      JSON.stringify({
        agents: {
          reviewer: {
            provider: 'custom',
            command: process.execPath,
            args: ['-e', 'console.log("not JSON")']
          }
        }
      })
    )
    assert.throws(() => cmd(d, 'run', 'HEAD', '--config', c))
    assert.equal(cmd(d, 'run', 'HEAD', '--agent', 'rules').cached, false)
  }))

test('eval supports category aliases, line tolerance, multi-trial runs, and detects leaks/duplicates', async () => {
  const matched = matchFindings(
    [{ path: 'app.ts', line: 10, category: 'race-condition' }],
    [
      {
        ...sampleFinding,
        id: 'p1',
        side: 'after',
        source: 'agent',
        path: 'app.ts',
        line: 11,
        category: 'data-race'
      }
    ],
    1
  )
  assert.deepEqual(matched, { tp: 1, fp: 0, fn: 0 })

  const strictMismatch = matchFindings(
    [{ path: 'app.ts', line: 10, category: 'race-condition' }],
    [
      {
        ...sampleFinding,
        id: 'p1',
        side: 'after',
        source: 'agent',
        path: 'app.ts',
        line: 11,
        category: 'data-race'
      }
    ],
    0
  )
  assert.deepEqual(strictMismatch, { tp: 0, fp: 1, fn: 1 })

  const c: Case = {
    id: 'c1',
    family: 'f1',
    split: 'holdout',
    input: {
      ...sampleInput,
      files: [
        {
          path: 'app.ts',
          before: null,
          after: '<<<<<<< A\n=======\n>>>>>>> B\n',
          added: [1, 2, 3]
        }
      ]
    },
    expected: [{ path: 'app.ts', line: 1, category: 'conflict-marker' }]
  }

  const cases = validateCases([c])
  const a = await compare(
    cases,
    DEFAULT_POLICY,
    { ...DEFAULT_POLICY, version: 'new', rules: [] },
    { provider: 'rules' },
    'holdout',
    { trials: 2, lineTolerance: 1 }
  )
  assert.equal(a.baseline.tp, 1)
  assert.equal(a.candidate.fn, 1)
  assert.equal(a.eligibleForHumanPromotion, false)

  const b = await compare(
    cases,
    { ...DEFAULT_POLICY, rules: [] },
    DEFAULT_POLICY,
    { provider: 'rules' },
    'holdout'
  )
  assert.equal(b.eligibleForHumanPromotion, true)

  // Family leak across splits.
  assert.throws(() => validateCases([c, { ...c, id: 'c2', split: 'dev' }]), /leaks/)
  // Duplicate snapshot within the same split.
  assert.throws(() => validateCases([c, { ...c, id: 'c2', family: 'f2' }]), /Duplicate code snapshot/)
  // Invalid expected category schema.
  assert.throws(
    () =>
      validateCases([
        { ...c, expected: [{ path: 'app.ts', line: 1, category: 'INVALID CATEGORY!' }] }
      ]),
    /Invalid\/duplicate expected anchor/
  )
})

test('OSS base rules benchmark achieves 100% precision and recall across TS/Python/Go/Rust over legacy baseline', async () => {
  const ossBaseCases = validateCases(readJson(resolve('benchmarks/oss-base-cases.json')))
  const legacyBaseline = validatePolicy(readJson(resolve('examples/legacy-baseline-1.json')))

  const devComparison = await compare(
    ossBaseCases,
    legacyBaseline,
    DEFAULT_POLICY,
    { provider: 'rules' },
    'dev',
    { lineTolerance: 0 }
  )
  assert.equal(devComparison.candidate.tp, 5)
  assert.equal(devComparison.candidate.fp, 0)
  assert.equal(devComparison.candidate.fn, 0)
  assert.equal(devComparison.regression, false)
  assert.equal(devComparison.improved, true)

  const holdoutComparison = await compare(
    ossBaseCases,
    legacyBaseline,
    DEFAULT_POLICY,
    { provider: 'rules' },
    'holdout',
    { lineTolerance: 0 }
  )
  assert.equal(holdoutComparison.baseline.tp, 1)
  assert.equal(holdoutComparison.baseline.fn, 5)
  assert.equal(holdoutComparison.candidate.tp, 6)
  assert.equal(holdoutComparison.candidate.fp, 0)
  assert.equal(holdoutComparison.candidate.fn, 0)
  assert.equal(holdoutComparison.regression, false)
  assert.equal(holdoutComparison.eligibleForHumanPromotion, true)
})

test('Scoped Heuristics dynamically mount only ecosystem-matching rules without cross-language dilution', () => {
  const semanticCases = validateCases(readJson(resolve('benchmarks/oss-semantic-cases.json')))
  const byId = new Map(semanticCases.map((c) => [c.id, c]))

  const honoActive = selectActiveHeuristics(
    byId.get('hono-d245cab-src-utils-stream-ts-buggy')!.input,
    DEFAULT_POLICY
  ).map((h) => h.id)
  assert.ok(honoActive.includes('late-subscriber-race'))
  assert.ok(!honoActive.includes('go-http-body-and-loop-cancel'))
  assert.ok(!honoActive.includes('rust-poll-unwind-and-lock-await'))

  const vitestActive = selectActiveHeuristics(
    byId.get('vitest-b2ffa06-kages-mocker-src-registry-ts-buggy')!.input,
    DEFAULT_POLICY
  ).map((h) => h.id)
  assert.ok(vitestActive.includes('multi-index-desync'))

  const httpxActive = selectActiveHeuristics(
    byId.get('httpx-89599a9-httpx-config-py-buggy')!.input,
    DEFAULT_POLICY
  ).map((h) => h.id)
  assert.ok(httpxActive.includes('early-return-bypasses-setup'))

  const myceliumActive = selectActiveHeuristics(
    byId.get('mycelium-871c0ec-v7-client-client-go-buggy')!.input,
    DEFAULT_POLICY
  ).map((h) => h.id)
  assert.ok(myceliumActive.includes('go-http-body-and-loop-cancel'))
  assert.ok(!myceliumActive.includes('js-ts-async-lifecycle'))

  const tokioActive = selectActiveHeuristics(
    byId.get('tokio-d527a07-eam-ext-timeout-repeating-rs-buggy')!.input,
    DEFAULT_POLICY
  ).map((h) => h.id)
  assert.ok(tokioActive.includes('rust-poll-unwind-and-lock-await'))
  assert.ok(!tokioActive.includes('python-task-and-context-lifetime'))
})

test('OSS harvester pairs pre-fix buggy snapshots with post-fix clean FP controls', () => {
  const paired = buildPairedCasesFromFix({
    idPrefix: 'demo-fix',
    family: 'py-def-mutable',
    split: 'dev',
    path: 'pkg/util.py',
    parentContent: 'def collect(items: list[str] = []):\n    items.append("x")\n    return items\n',
    fixedContent:
      'def collect(items: list[str] | None = None):\n    items = [] if items is None else list(items)\n    items.append("x")\n    return items\n',
    patch:
      '@@ -1,3 +1,4 @@\n-def collect(items: list[str] = []):\n+def collect(items: list[str] | None = None):\n+    items = [] if items is None else list(items)\n     items.append("x")\n     return items\n',
    autoLabel: true
  })

  assert.equal(paired.length, 2)
  validateCases(paired)
  assert.equal(paired[0].id, 'demo-fix-buggy')
  assert.equal(paired[0].expected.length, 1)
  assert.equal(paired[0].expected[0].line, 1)
  assert.equal(paired[1].id, 'demo-fix-fixed')
  assert.equal(paired[1].expected.length, 0)
  assert.equal(checkRules(paired[1].input, DEFAULT_POLICY).length, 0)
})

