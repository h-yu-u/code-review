import type { ChangedFile, Finding, Policy, ReviewInput } from './types.ts'

const SOURCE_FILE_EXT =
  /\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|vue|svelte|json|yaml|yml|toml|css|html|sh)$/i
const JS_TS_EXT = /\.(?:ts|tsx|js|jsx|mjs|cjs)$/i
const PY_EXT = /\.py$/i
const GO_EXT = /\.go$/i
const RS_EXT = /\.rs$/i
const DOC_EXT = /\.(?:md|mdx|txt|rst)$/i

const TEST_FILE_PATH =
  /(?:^|\/)(?:__tests__|__mocks__|tests?|specs?|e2e|cypress)(?:\/|$)|\.(?:test|spec|cy)\.[^/]+$|(?:^|\/)(?:test_[^/]+\.py|[^/]+_test\.(?:py|go))$/i
const FIXTURE_OR_DOC_PATH =
  /(?:^|\/)(?:fixtures?|examples?|benchmarks?|testdata|mocks?|__fixtures__|__mocks__|docs?)(?:\/|$)/i

function stripStringsAndComments(rawLine: string, style: 'c' | 'py'): string {
  const trimmed = rawLine.trim()
  if (style === 'c' && (trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*'))) {
    return ''
  }
  if (style === 'py' && trimmed.startsWith('#')) {
    return ''
  }

  let out = ''
  let quote: '"' | "'" | '`' | null = null
  for (let i = 0; i < rawLine.length; i++) {
    const ch = rawLine[i]
    const next = rawLine[i + 1]

    if (quote) {
      if (ch === '\\') {
        i++
        continue
      }
      if (ch === quote) {
        quote = null
        out += '""'
      }
      continue
    }

    if (style === 'c' && ch === '/' && next === '/') {
      break
    }
    if (style === 'c' && ch === '/' && next === '*') {
      const closeIdx = rawLine.indexOf('*/', i + 2)
      if (closeIdx === -1) {
        break
      }
      i = closeIdx + 1
      continue
    }
    if (style === 'py' && ch === '#') {
      break
    }

    if (ch === '"' || ch === "'" || (style === 'c' && ch === '`')) {
      quote = ch
      continue
    }
    out += ch
  }
  return out
}

function checkConflictMarkers(f: ChangedFile, addedSet: Set<number>, results: Finding[]): void {
  if (f.after === null || !SOURCE_FILE_EXT.test(f.path)) {
    return
  }
  const rows = f.after.split('\n')
  let start = -1
  let split = false

  for (let i = 0; i < rows.length; i++) {
    const line = rows[i].replace(/\r$/, '')
    if (/^<<<<<<< .+/.test(line)) {
      start = i
      split = false
    } else if (start >= 0 && /^=======$/.test(line.trimEnd())) {
      split = true
    } else if (start >= 0 && split && /^>>>>>>> .+/.test(line)) {
      if (addedSet.has(start + 1) && addedSet.has(i + 1)) {
        results.push({
          path: f.path,
          line: start + 1,
          side: 'after',
          category: 'conflict-marker',
          severity: 'P1',
          evidence: rows[start].trim(),
          reason: 'Unresolved merge conflict markers were introduced in a source file.',
          suggestion: 'Resolve the conflict and run the relevant build/tests.'
        })
      }
      start = -1
      split = false
    }
  }
}

function checkTestFocusOnly(f: ChangedFile, addedSet: Set<number>, results: Finding[]): void {
  if (f.after === null || !TEST_FILE_PATH.test(f.path)) {
    return
  }
  const isJsTs = JS_TS_EXT.test(f.path)
  const isPy = PY_EXT.test(f.path)
  if (!isJsTs && !isPy) {
    return
  }

  const rows = f.after.split('\n')
  for (const lineNum of f.added) {
    if (!addedSet.has(lineNum)) {
      continue
    }
    const raw = rows[lineNum - 1]?.replace(/\r$/, '') ?? ''
    const code = stripStringsAndComments(raw, isPy ? 'py' : 'c')
    if (!code.trim()) {
      continue
    }

    const hit = isJsTs
      ? /\b(?:describe|it|test|context|suite)\.only(?:\s*\(|\.\w+\s*\()|\b(?:fdescribe|fit)\s*\(|\bDeno\.test\.only\s*\(/.test(
          code
        )
      : /^\s*@pytest\.mark\.only\b/.test(code)

    if (hit) {
      results.push({
        path: f.path,
        line: lineNum,
        side: 'after',
        category: 'test-hygiene',
        severity: 'P1',
        evidence: raw.trim(),
        reason: 'Focused test modifier (.only) silently skips the rest of the test suite in CI.',
        suggestion: 'Remove .only (or fdescribe/fit) so the full test suite executes.'
      })
    }
  }
}

function checkDebuggerStatement(f: ChangedFile, addedSet: Set<number>, results: Finding[]): void {
  if (
    f.after === null ||
    TEST_FILE_PATH.test(f.path) ||
    FIXTURE_OR_DOC_PATH.test(f.path) ||
    DOC_EXT.test(f.path)
  ) {
    return
  }
  const isJsTs = JS_TS_EXT.test(f.path)
  const isPy = PY_EXT.test(f.path)
  if (!isJsTs && !isPy) {
    return
  }

  const rows = f.after.split('\n')
  for (const lineNum of f.added) {
    if (!addedSet.has(lineNum)) {
      continue
    }
    const raw = rows[lineNum - 1]?.replace(/\r$/, '') ?? ''
    const hit = isJsTs
      ? /^\s*debugger\s*;?\s*(?:\/\/.*|\/\*.*\*\/)?$/.test(raw)
      : /^\s*(?:breakpoint|(?:i?pdb|pudb)\.set_trace)\s*\(\s*\)\s*(?:#.*)?$/.test(raw)

    if (hit) {
      results.push({
        path: f.path,
        line: lineNum,
        side: 'after',
        category: 'debug-leftover',
        severity: 'P1',
        evidence: raw.trim(),
        reason: 'Interactive debugger statement left in production code can stall or crash execution.',
        suggestion: 'Remove the debugger/breakpoint trap before merging.'
      })
    }
  }
}

function checkNanEquality(f: ChangedFile, addedSet: Set<number>, results: Finding[]): void {
  if (f.after === null) {
    return
  }
  const isJsTs = JS_TS_EXT.test(f.path)
  const isPy = PY_EXT.test(f.path)
  const isGo = GO_EXT.test(f.path)
  const isRs = RS_EXT.test(f.path)
  if (!isJsTs && !isPy && !isGo && !isRs) {
    return
  }

  const rows = f.after.split('\n')
  for (const lineNum of f.added) {
    if (!addedSet.has(lineNum)) {
      continue
    }
    const raw = rows[lineNum - 1]?.replace(/\r$/, '') ?? ''
    const code = stripStringsAndComments(raw, isPy ? 'py' : 'c')
    if (!code.trim()) {
      continue
    }

    const hit = isJsTs
      ? /(?:===?|!==?)\s*(?:Number\.)?NaN\b|\b(?:Number\.)?NaN\s*(?:===?|!==?)/.test(code)
      : isPy
        ? /(?:==|!=|\bis(?:\s+not)?)\s*(?:float\(\s*""\s*\)|(?:math|np|numpy)\.nan\b)/.test(code) ||
          /(?:==|!=|\bis(?:\s+not)?)\s*float\(\s*['"]nan['"]\s*\)/i.test(
            raw.replace(/#.*$/, '')
          )
        : isGo
          ? /(?:==|!=)\s*math\.NaN\(\s*\)|\bmath\.NaN\(\s*\)\s*(?:==|!=)/.test(code)
          : /(?:==|!=)\s*f(?:32|64)::NAN\b|\bf(?:32|64)::NAN\s*(?:==|!=)/.test(code)

    if (hit) {
      const helper = isJsTs
        ? 'Number.isNaN(x)'
        : isPy
          ? 'math.isnan(x)'
          : isGo
            ? 'math.IsNaN(x)'
            : 'x.is_nan()'
      results.push({
        path: f.path,
        line: lineNum,
        side: 'after',
        category: 'correctness',
        severity: 'P1',
        evidence: raw.trim(),
        reason: 'Direct IEEE-754 equality comparison against NaN is always false (and != is always true).',
        suggestion: `Use ${helper} instead of direct equality comparison.`
      })
    }
  }
}

const SECRET_PATTERNS: readonly { regex: RegExp; label: string }[] = [
  {
    regex: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PRIVATE )?PRIVATE KEY-----/,
    label: 'PEM private key header'
  },
  {
    regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b|\bgithub_pat_[A-Za-z0-9_]{50,}\b/,
    label: 'GitHub personal access token'
  },
  {
    regex: /\bsk-(?:proj-|ant-api\d{2}-)[A-Za-z0-9_-]{32,}\b/,
    label: 'AI provider API secret key'
  },
  {
    regex: /\bAKIA[0-9A-Z]{16}\b/,
    label: 'AWS access key ID'
  },
  {
    regex: /\bxox[baprs]-[0-9]{10,}-[A-Za-z0-9-]{20,}\b/,
    label: 'Slack API token'
  }
]

const PLACEHOLDER_SECRET =
  /AKIAIOSFODNN7EXAMPLE|EXAMPLE|YOUR_|DUMMY|PLACEHOLDER|SAMPLE|FAKE|REDACTED|xxxx/i

function checkHardcodedCredentials(
  f: ChangedFile,
  addedSet: Set<number>,
  results: Finding[]
): void {
  if (
    f.after === null ||
    DOC_EXT.test(f.path) ||
    TEST_FILE_PATH.test(f.path) ||
    FIXTURE_OR_DOC_PATH.test(f.path)
  ) {
    return
  }

  const rows = f.after.split('\n')
  for (const lineNum of f.added) {
    if (!addedSet.has(lineNum)) {
      continue
    }
    const raw = rows[lineNum - 1]?.replace(/\r$/, '') ?? ''
    if (!raw.trim() || PLACEHOLDER_SECRET.test(raw)) {
      continue
    }

    for (const { regex, label } of SECRET_PATTERNS) {
      if (regex.test(raw)) {
        results.push({
          path: f.path,
          line: lineNum,
          side: 'after',
          category: 'secret-exposure',
          severity: 'P0',
          evidence: raw.trim(),
          reason: `Hardcoded ${label} appears to be committed directly in source code.`,
          suggestion: 'Revoke/rotate the credential immediately and load it from a secret manager or environment variable.'
        })
        break
      }
    }
  }
}

function checkAsyncPromiseExecutor(
  f: ChangedFile,
  addedSet: Set<number>,
  results: Finding[]
): void {
  if (f.after === null || !JS_TS_EXT.test(f.path)) {
    return
  }
  const rows = f.after.split('\n')
  for (const lineNum of f.added) {
    if (!addedSet.has(lineNum)) {
      continue
    }
    const raw = rows[lineNum - 1]?.replace(/\r$/, '') ?? ''
    const code = stripStringsAndComments(raw, 'c')
    if (/\bnew\s+Promise(?:\s*<[^>()]*>)?\s*\(\s*async\b/.test(code)) {
      results.push({
        path: f.path,
        line: lineNum,
        side: 'after',
        category: 'error-handling',
        severity: 'P1',
        evidence: raw.trim(),
        reason:
          'Passing an async executor to new Promise swallows thrown errors and rejected awaits instead of rejecting the outer Promise.',
        suggestion:
          'Use an async function directly without new Promise, or wrap synchronous setup inside a non-async executor.'
      })
    }
  }
}

function checkPythonMutableDefault(
  f: ChangedFile,
  addedSet: Set<number>,
  results: Finding[]
): void {
  if (f.after === null || !PY_EXT.test(f.path)) {
    return
  }

  const rows = f.after.split('\n')
  for (let i = 0; i < rows.length; i++) {
    const firstCode = stripStringsAndComments(rows[i].replace(/\r$/, ''), 'py')
    const defMatch = /^\s*(?:async\s+)?def\s+[A-Za-z_]\w*\s*\(/.exec(firstCode)
    if (!defMatch) {
      continue
    }

    // Collect top-level parameter segments across single or multi-line def headers.
    type ParamSegment = { text: string; line: number }
    const params: ParamSegment[] = []
    let current = ''
    let paramLine = i + 1
    let parenDepth = 0
    let bracketDepth = 0
    let finished = false

    for (let r = i; r < rows.length && r < i + 40 && !finished; r++) {
      const code = stripStringsAndComments(rows[r].replace(/\r$/, ''), 'py')
      const startCol = r === i ? defMatch[0].length - 1 : 0
      for (let c = startCol; c < code.length; c++) {
        const ch = code[c]
        if (ch === '(') {
          parenDepth++
          if (parenDepth === 1) {
            current = ''
            paramLine = r + 1
            continue
          }
        } else if (ch === ')') {
          parenDepth--
          if (parenDepth === 0) {
            if (current.trim()) {
              params.push({ text: current, line: paramLine })
            }
            finished = true
            break
          }
        } else if (ch === '[' || ch === '{') {
          bracketDepth++
        } else if (ch === ']' || ch === '}') {
          bracketDepth = Math.max(0, bracketDepth - 1)
        } else if (ch === ',' && parenDepth === 1 && bracketDepth === 0) {
          if (current.trim()) {
            params.push({ text: current, line: paramLine })
          }
          current = ''
          paramLine = r + 1
          continue
        }

        if (parenDepth >= 1) {
          if (!current.trim() && !/\s/.test(ch)) {
            paramLine = r + 1
          }
          current += ch
        }
      }
    }

    if (!finished) {
      continue
    }

    const reportedLines = new Set<number>()
    for (const seg of params) {
      if (!addedSet.has(seg.line) || reportedLines.has(seg.line)) {
        continue
      }
      const nameMatch = /^\s*(\*{0,2}[A-Za-z_]\w*)/.exec(seg.text)
      if (!nameMatch) {
        continue
      }
      const name = nameMatch[1]
      // Skip *args/**kwargs and intentional private memo caches such as _cache={}.
      if (name.startsWith('*') || name.startsWith('_')) {
        continue
      }

      // Locate top-level '=' outside type annotation brackets.
      let depth = 0
      let eqIdx = -1
      for (let k = nameMatch[0].length; k < seg.text.length; k++) {
        const ch = seg.text[k]
        if (ch === '[' || ch === '(' || ch === '{') {
          depth++
        } else if (ch === ']' || ch === ')' || ch === '}') {
          depth = Math.max(0, depth - 1)
        } else if (ch === '=' && depth === 0) {
          eqIdx = k
          break
        }
      }
      if (eqIdx === -1) {
        continue
      }

      const defaultExpr = seg.text.slice(eqIdx + 1).trim()
      if (/^(?:\[\s*\]|\{\s*\}|set\(\s*\))$/.test(defaultExpr)) {
        reportedLines.add(seg.line)
        results.push({
          path: f.path,
          line: seg.line,
          side: 'after',
          category: 'correctness',
          severity: 'P2',
          evidence: rows[seg.line - 1].replace(/\r$/, '').trim(),
          reason: `Mutable default argument (${defaultExpr}) on parameter '${name}' is evaluated once and shared across calls.`,
          suggestion: `Default '${name}' to None and initialize a fresh container inside the function body.`
        })
      }
    }
  }
}

function checkPythonBareExceptPass(
  f: ChangedFile,
  addedSet: Set<number>,
  results: Finding[]
): void {
  if (f.after === null || !PY_EXT.test(f.path)) {
    return
  }

  const rows = f.after.split('\n')
  for (let i = 0; i < rows.length; i++) {
    const raw = rows[i].replace(/\r$/, '')
    const inlineMatch = /^(\s*)except\s*:\s*(?:pass\b|\.\.\.)\s*(?:#.*)?$/.exec(raw)
    if (inlineMatch && addedSet.has(i + 1)) {
      results.push({
        path: f.path,
        line: i + 1,
        side: 'after',
        category: 'error-handling',
        severity: 'P1',
        evidence: raw.trim(),
        reason:
          'Bare except: pass catches BaseException (including KeyboardInterrupt, SystemExit, and CancelledError) and silently discards it.',
        suggestion: 'Catch a specific Exception subclass and log or handle the failure explicitly.'
      })
      continue
    }

    const headerMatch = /^(\s*)except\s*:\s*(?:#.*)?$/.exec(raw)
    if (!headerMatch) {
      continue
    }
    const baseIndent = headerMatch[1].length
    for (let j = i + 1; j < rows.length && j <= i + 6; j++) {
      const nextRaw = rows[j].replace(/\r$/, '')
      if (!nextRaw.trim() || /^\s*#/.test(nextRaw)) {
        continue
      }
      const nextIndent = /^(\s*)/.exec(nextRaw)?.[1].length ?? 0
      if (
        nextIndent > baseIndent &&
        /^\s*(?:pass\b|\.\.\.)\s*(?:#.*)?$/.test(nextRaw) &&
        (addedSet.has(i + 1) || addedSet.has(j + 1))
      ) {
        const anchorLine = addedSet.has(i + 1) ? i + 1 : j + 1
        results.push({
          path: f.path,
          line: anchorLine,
          side: 'after',
          category: 'error-handling',
          severity: 'P1',
          evidence: rows[anchorLine - 1].replace(/\r$/, '').trim(),
          reason:
            'Bare except followed by pass swallows BaseException (including KeyboardInterrupt, SystemExit, and task cancellation).',
          suggestion: 'Catch a narrower Exception type and record or propagate unexpected errors.'
        })
      }
      break
    }
  }
}

function checkGoLostCancel(f: ChangedFile, addedSet: Set<number>, results: Finding[]): void {
  if (f.after === null || !GO_EXT.test(f.path)) {
    return
  }
  const rows = f.after.split('\n')
  for (const lineNum of f.added) {
    if (!addedSet.has(lineNum)) {
      continue
    }
    const raw = rows[lineNum - 1]?.replace(/\r$/, '') ?? ''
    const code = stripStringsAndComments(raw, 'c')
    if (
      /\b(?:[A-Za-z_]\w*|_)\s*,\s*_\s*:?=\s*(?:\w+\.)?With(?:Cancel|Timeout|Deadline|CancelCause|TimeoutCause)\s*\(/.test(
        code
      )
    ) {
      results.push({
        path: f.path,
        line: lineNum,
        side: 'after',
        category: 'resource-lifetime',
        severity: 'P1',
        evidence: raw.trim(),
        reason:
          'Discarding the context CancelFunc with _ leaks timers and child context references until the parent context expires.',
        suggestion: 'Bind the cancel function (ctx, cancel := ...) and call defer cancel() when work completes.'
      })
    }
  }
}

function checkRustUnderscoreLock(
  f: ChangedFile,
  addedSet: Set<number>,
  results: Finding[]
): void {
  if (f.after === null || !RS_EXT.test(f.path)) {
    return
  }
  const rows = f.after.split('\n')
  for (const lineNum of f.added) {
    if (!addedSet.has(lineNum)) {
      continue
    }
    const raw = rows[lineNum - 1]?.replace(/\r$/, '') ?? ''
    const code = stripStringsAndComments(raw, 'c')
    if (
      /^\s*let\s+_\s*(?::[^=]+)?=\s*[^;]*\.lock\s*\(\s*\)(?:\s*\?|\s*\.\s*(?:unwrap|expect)\s*\([^)]*\))?\s*;/.test(
        code
      )
    ) {
      results.push({
        path: f.path,
        line: lineNum,
        side: 'after',
        category: 'race-condition',
        severity: 'P1',
        evidence: raw.trim(),
        reason:
          'Binding a lock guard to _ drops and unlocks the MutexGuard immediately at the end of the let statement rather than holding it for the scope.',
        suggestion: 'Bind the guard to a named variable such as let _guard = ... to keep the lock held for the critical section.'
      })
    }
  }
}

export function checkRules(input: ReviewInput, policy: Policy): Finding[] {
  const results: Finding[] = []
  const enabled = new Set(policy.rules)
  if (!enabled.size) {
    return results
  }

  for (const f of input.files) {
    const addedSet = new Set(f.added)
    if (!addedSet.size) {
      continue
    }
    if (enabled.has('conflict-marker')) {
      checkConflictMarkers(f, addedSet, results)
    }
    if (enabled.has('test-focus-only')) {
      checkTestFocusOnly(f, addedSet, results)
    }
    if (enabled.has('debugger-statement')) {
      checkDebuggerStatement(f, addedSet, results)
    }
    if (enabled.has('nan-equality')) {
      checkNanEquality(f, addedSet, results)
    }
    if (enabled.has('hardcoded-credential')) {
      checkHardcodedCredentials(f, addedSet, results)
    }
    if (enabled.has('async-promise-executor')) {
      checkAsyncPromiseExecutor(f, addedSet, results)
    }
    if (enabled.has('python-mutable-default')) {
      checkPythonMutableDefault(f, addedSet, results)
    }
    if (enabled.has('python-bare-except-pass')) {
      checkPythonBareExceptPass(f, addedSet, results)
    }
    if (enabled.has('go-lost-cancel')) {
      checkGoLostCancel(f, addedSet, results)
    }
    if (enabled.has('rust-underscore-lock')) {
      checkRustUnderscoreLock(f, addedSet, results)
    }
  }

  return results
}
