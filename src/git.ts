import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import {
  MAX_CONTEXT_BYTES,
  MAX_FILE_BYTES,
  MAX_FILES,
  MAX_INLINE_FILE_BYTES,
  MAX_RAW_INPUT_BYTES
} from './settings.ts'
import type { AnchorSide, ChangedFile, ReviewInput } from './types.ts'

const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

export const SENSITIVE_PATH =
  /(^|\/)(?:\.env(?:\.|$)|\.ssh(?:\/|$)|\.aws(?:\/|$)|id_(?:rsa|ed25519)(?:\.|$)|credentials(?:\.|$)|[^/]+\.(?:pem|key|p12|pfx)$)/i

function gitBuffer(repo: string, args: string[], maxBuffer = 8_000_000): Buffer {
  return execFileSync('git', ['--literal-pathspecs', '-C', repo, ...args], {
    maxBuffer,
    timeout: 30_000,
    env: {
      ...process.env,
      GIT_OPTIONAL_LOCKS: '0',
      GIT_TERMINAL_PROMPT: '0'
    }
  })
}

function git(repo: string, args: string[], maxBuffer = 8_000_000): string {
  return gitBuffer(repo, args, maxBuffer).toString('utf8')
}

export function root(repo: string): string {
  return git(resolve(repo), ['rev-parse', '--show-toplevel']).trim()
}

export function gitDir(repo: string): string {
  return git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim()
}

export function resolveCommitPair(
  repo: string,
  ref = 'HEAD',
  baseRef?: string
): { base: string | null; head: string } {
  const head = sha(repo, ref)
  const parents = git(repo, ['rev-list', '--parents', '-n', '1', head])
    .trim()
    .split(' ')
    .slice(1)
  const base = baseRef ? sha(repo, baseRef) : (parents[0] ?? null)
  if (base === head) {
    throw Error('Base equals target')
  }
  return { base, head }
}

export function sha(repo: string, ref: string): string {
  const s = git(repo, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]).trim()
  if (!/^[a-f0-9]{40,64}$/.test(s)) {
    throw Error('Invalid commit')
  }
  return s
}

export function blob(repo: string, ref: string, path: string): string | null {
  const entry = git(repo, ['ls-tree', '--full-tree', ref, '--', path]).trim()
  if (!entry) {
    return null
  }
  if (!/^100(?:644|755) blob [a-f0-9]+\t/.test(entry)) {
    throw Error('not a regular file')
  }
  const object = `${ref}:${path}`
  const size = Number(git(repo, ['cat-file', '-s', object]).trim())
  if (size > MAX_FILE_BYTES) {
    throw Error('file exceeds context limit')
  }
  const raw = gitBuffer(repo, ['cat-file', 'blob', object], MAX_FILE_BYTES + 1024)
  if (raw.includes(0)) {
    throw Error('binary or non-UTF-8')
  }
  try {
    return utf8Decoder.decode(raw)
  } catch {
    throw Error('binary or non-UTF-8')
  }
}

export function diffLines(diff: string): { added: number[]; removed: number[] } {
  const added: number[] = []
  const removed: number[] = []
  let oldLine = 0
  let newLine = 0
  let inHunk = false

  for (const rawRow of diff.split('\n')) {
    const row = rawRow.replace(/\r$/, '')
    const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(row)
    if (match) {
      oldLine = Number(match[1])
      newLine = Number(match[2])
      inHunk = true
      continue
    }
    if (!inHunk) {
      continue
    }
    if (row.startsWith('+')) {
      added.push(newLine++)
    } else if (row.startsWith('-')) {
      removed.push(oldLine++)
    } else if (row.startsWith(' ')) {
      oldLine++
      newLine++
    } else if (!row.startsWith('\\')) {
      inHunk = false
    }
  }
  return { added, removed }
}

export function addedLines(diff: string): number[] {
  return diffLines(diff).added
}

export function annotatePatch(diff: string): string {
  const out: string[] = []
  let oldLine = 0
  let newLine = 0
  let inHunk = false

  for (const rawRow of diff.split('\n')) {
    const row = rawRow.replace(/\r$/, '')
    const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(row)
    if (match) {
      oldLine = Number(match[1])
      newLine = Number(match[2])
      inHunk = true
      out.push(row)
      continue
    }
    if (!inHunk) {
      continue
    }
    if (row.startsWith('+')) {
      out.push(`[after:${newLine++}] ${row}`)
    } else if (row.startsWith('-')) {
      out.push(`[before:${oldLine++}] ${row}`)
    } else if (row.startsWith(' ')) {
      out.push(`[context:${oldLine++}->${newLine++}] ${row}`)
    } else if (row.startsWith('\\')) {
      out.push(row)
    } else {
      inHunk = false
    }
  }
  return out.join('\n')
}

export type CompactAgentFile = {
  path: string
  status: 'added' | 'modified' | 'deleted'
  before?: string | null
  after?: string | null
  added: number[]
  removed: number[]
  patch?: string
}

const LOCKFILE_PATH =
  /(^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|go\.sum|poetry\.lock|uv\.lock|Gemfile\.lock|composer\.lock)$/
const SECONDARY_DATA_PATH =
  /(?:^|\/)(?:benchmarks?|fixtures?|testdata|examples?|__fixtures__)(?:\/|$)|\.(?:md|mdx|txt|rst)$/i

function pathPriority(path: string): number {
  if (LOCKFILE_PATH.test(path)) {
    return 2
  }
  if (SECONDARY_DATA_PATH.test(path)) {
    return 1
  }
  return 0
}

export function compactFileForAgent(file: ChangedFile): CompactAgentFile {
  const status: CompactAgentFile['status'] =
    file.before === null ? 'added' : file.after === null ? 'deleted' : 'modified'
  const removed = file.removed ?? []
  const annotated = file.patch ? annotatePatch(file.patch) : undefined

  if (!annotated) {
    return {
      path: file.path,
      status,
      before: file.before,
      after: file.after,
      added: file.added,
      removed
    }
  }

  const fullTextLen = file.after !== null ? file.after.length : (file.before?.length ?? 0)
  if (fullTextLen <= MAX_INLINE_FILE_BYTES) {
    return {
      path: file.path,
      status,
      ...(file.after !== null ? { after: file.after } : { before: file.before }),
      added: file.added,
      removed,
      patch: annotated
    }
  }

  return {
    path: file.path,
    status,
    added: file.added,
    removed,
    patch: annotated
  }
}

export function compactInputForAgent(input: ReviewInput): {
  base: string | null
  head: string
  files: CompactAgentFile[]
  skipped: ReviewInput['skipped']
} {
  return {
    base: input.base,
    head: input.head,
    files: input.files.map(compactFileForAgent),
    skipped: input.skipped
  }
}

export function buildInput(repo: string, ref = 'HEAD', baseRef?: string): ReviewInput {
  const { base, head } = resolveCommitPair(repo, ref, baseRef)
  const rawPaths = base
    ? git(repo, ['diff', '--no-renames', '--name-only', '-z', base, head, '--'])
    : git(repo, [
        'diff-tree',
        '--root',
        '--no-commit-id',
        '-r',
        '--no-renames',
        '--name-only',
        '-z',
        head,
        '--'
      ])
  const paths = rawPaths
    .split('\0')
    .filter(Boolean)
    .sort((a, b) => pathPriority(a) - pathPriority(b))

  const files: ReviewInput['files'] = []
  const skipped: ReviewInput['skipped'] = []
  let contextBudget = 0
  let rawBudget = 0

  for (const path of paths) {
    try {
      if (SENSITIVE_PATH.test(path)) {
        throw Error('sensitive filename excluded')
      }
      if (files.length >= MAX_FILES) {
        throw Error('file count limit')
      }

      const after = blob(repo, head, path)
      const before = base ? blob(repo, base, path) : null
      if (after === null && before === null) {
        throw Error('unreadable file')
      }

      const patch = base
        ? git(repo, [
            'diff',
            '--no-ext-diff',
            '--no-textconv',
            '--no-renames',
            '--unified=3',
            base,
            head,
            '--',
            path
          ])
        : git(repo, [
            'show',
            '--format=',
            '--root',
            '--no-ext-diff',
            '--no-textconv',
            '--no-renames',
            '--unified=3',
            head,
            '--',
            path
          ])

      const { added, removed } = diffLines(patch)
      if (!added.length && !removed.length) {
        throw Error('no changed line anchor')
      }

      const file: ChangedFile = { path, before, after, added, removed, patch }
      const agentSize = Buffer.byteLength(JSON.stringify(compactFileForAgent(file)))
      const rawSize = Buffer.byteLength(JSON.stringify(file))
      if (contextBudget + agentSize > MAX_CONTEXT_BYTES || rawBudget + rawSize > MAX_RAW_INPUT_BYTES) {
        throw Error('total context limit')
      }

      contextBudget += agentSize
      rawBudget += rawSize
      files.push(file)
    } catch (e) {
      skipped.push({
        path,
        reason: e instanceof Error ? e.message : 'unreadable file'
      })
    }
  }

  return { base, head, files, skipped }
}

export function readAnchorLine(
  repo: string,
  base: string | null,
  head: string,
  path: string,
  line: number,
  side: AnchorSide
): string {
  if (SENSITIVE_PATH.test(path)) {
    throw Error('sensitive filename excluded')
  }
  const targetRef = side === 'before' ? base : head
  if (!targetRef) {
    throw Error('No baseline commit available for before-side anchor')
  }
  const content = blob(repo, targetRef, path)
  if (content === null) {
    throw Error(`File ${path} not present in ${side} snapshot`)
  }
  const text = content.split('\n')[line - 1]?.replace(/\r$/, '')
  if (!text || !text.trim()) {
    throw Error(`Line ${line} in ${path} is out of range or empty`)
  }
  return text.trim()
}

export function readSnippetContext(
  repo: string,
  base: string | null,
  head: string,
  path: string,
  line: number,
  side: AnchorSide,
  radius = 4
): string | undefined {
  try {
    if (SENSITIVE_PATH.test(path)) {
      return undefined
    }
    const targetRef = side === 'before' ? base : head
    if (!targetRef) {
      return undefined
    }
    const content = blob(repo, targetRef, path)
    if (content === null) {
      return undefined
    }
    const rows = content.split('\n')
    const start = Math.max(1, line - radius)
    const end = Math.min(rows.length, line + radius)
    const excerpt: string[] = []
    for (let n = start; n <= end; n++) {
      const marker = n === line ? '>' : ' '
      excerpt.push(`${marker} ${n}: ${rows[n - 1]?.replace(/\r$/, '') ?? ''}`)
    }
    return excerpt.join('\n').slice(0, 1200)
  } catch {
    return undefined
  }
}
