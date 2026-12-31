#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { validateCases } from '../src/evaluate.ts'
import { diffLines, SENSITIVE_PATH } from '../src/git.ts'
import { checkRules } from '../src/rules.ts'
import { DEFAULT_POLICY, MAX_FILE_BYTES } from '../src/settings.ts'
import type { Case, ChangedFile } from '../src/types.ts'

const PERMISSIVE_LICENSES = new Set([
  'MIT',
  'Apache-2.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'ISC',
  '0BSD',
  'Unlicense',
  'BlueOak-1.0.0'
])

const SKIP_DOC_OR_META =
  /(?:^|\/)(?:CHANGELOG|CHANGES|HISTORY|README|LICENSE|NOTICE|AGENTS|CLAUDE)(?:\.[^/]+)?$|\.(?:md|mdx|rst|txt|lock)$/i

const usage = `Usage:
  node scripts/harvest-oss.ts --commit owner/repo@sha [--file path] [--family id] [--split dev|holdout] [--window N] [--auto-label] [--out cases.json] [--append]
  node scripts/harvest-oss.ts --search "fix mutable default" [--limit 3] [--delay-ms 1500]

Options:
  --commit OWNER/REPO@SHA   Harvest a real GitHub bug-fix commit into paired <id>-buggy and <id>-fixed cases
  --search QUERY            Search public GitHub commits via gh api with rate-limit pacing
  --file PATH               Restrict harvesting to a specific file path in the commit
  --family ID               Defect family identifier (default: oss-<repo>-<shortSha>)
  --split dev|holdout       Dataset split (default: dev)
  --window N                Optional context lines around changed hunks to keep excerpts compact
  --auto-label              Pre-fill expected anchors on the pre-fix buggy snapshot using built-in Base rules
  --allow-any-license       Bypass permissive SPDX license check (${[...PERMISSIVE_LICENSES].join(', ')})
  --out FILE                Write output cases JSON to FILE (prints to stdout when omitted)
  --append                  Merge with existing cases in --out and validate split/family integrity
`

export type HarvestProvenance = {
  repo: string
  sha: string
  parentSha: string
  license: string | null
  message: string
  url: string
  path: string
}

export type HarvestedCase = Case & {
  provenance?: HarvestProvenance
}

function ghJson<T>(endpoint: string): T {
  const out = execFileSync('gh', ['api', endpoint], {
    encoding: 'utf8',
    maxBuffer: 16_000_000,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  return JSON.parse(out) as T
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function fetchFileAtRef(repo: string, ref: string, path: string): string | null {
  try {
    const encodedPath = path.split('/').map(encodeURIComponent).join('/')
    const data = ghJson<{ content?: string; encoding?: string; size?: number }>(
      `repos/${repo}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`
    )
    if (data.encoding !== 'base64' || typeof data.content !== 'string') {
      return null
    }
    const buf = Buffer.from(data.content.replace(/\s+/g, ''), 'base64')
    if (buf.length > MAX_FILE_BYTES || buf.includes(0)) {
      return null
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(buf)
  } catch {
    return null
  }
}

export function sliceWindow(
  content: string,
  targetLines: number[],
  radius: number
): { excerpt: string; mappedLines: number[] } {
  const rows = content.replace(/\r\n/g, '\n').split('\n')
  // Drop trailing empty element from final newline during slicing, then restore '\n'.
  const hasTrailingNewline = content.endsWith('\n')
  const effectiveRows = hasTrailingNewline ? rows.slice(0, -1) : rows
  if (!targetLines.length || effectiveRows.length <= radius * 2 + 5) {
    return {
      excerpt: content.replace(/\r\n/g, '\n'),
      mappedLines: targetLines.filter((n) => n >= 1 && n <= effectiveRows.length)
    }
  }

  const minLine = Math.max(1, Math.min(...targetLines) - radius)
  const maxLine = Math.min(effectiveRows.length, Math.max(...targetLines) + radius)
  const sliced = effectiveRows.slice(minLine - 1, maxLine)
  const offset = minLine - 1
  const mappedLines = targetLines
    .filter((n) => n >= minLine && n <= maxLine)
    .map((n) => n - offset)

  return {
    excerpt: `${sliced.join('\n')}\n`,
    mappedLines
  }
}

export function buildPairedCasesFromFix(params: {
  idPrefix: string
  family: string
  split: 'dev' | 'holdout'
  path: string
  parentContent: string
  fixedContent: string
  patch: string
  windowRadius?: number
  autoLabel?: boolean
  provenance?: HarvestProvenance
}): HarvestedCase[] {
  const { added: fixedAdded, removed: buggyLinesInParent } = diffLines(params.patch)
  if (!buggyLinesInParent.length && !fixedAdded.length) {
    return []
  }

  const out: HarvestedCase[] = []

  // 1. Pre-fix buggy snapshot (simulates introducing the buggy lines present before the fix).
  if (buggyLinesInParent.length) {
    const buggySlice =
      params.windowRadius !== undefined
        ? sliceWindow(params.parentContent, buggyLinesInParent, params.windowRadius)
        : {
            excerpt: params.parentContent.replace(/\r\n/g, '\n'),
            mappedLines: buggyLinesInParent
          }

    if (buggySlice.mappedLines.length) {
      const buggyFile: ChangedFile = {
        path: params.path,
        before: null,
        after: buggySlice.excerpt,
        added: buggySlice.mappedLines
      }
      const buggyInput = {
        base: null,
        head: `${params.idPrefix}-pre-fix`,
        files: [buggyFile],
        skipped: []
      }
      const autoFindings = params.autoLabel ? checkRules(buggyInput, DEFAULT_POLICY) : []
      out.push({
        id: `${params.idPrefix}-buggy`,
        family: params.family,
        split: params.split,
        input: buggyInput,
        expected: autoFindings.map((f) => ({
          path: f.path,
          line: f.line,
          category: f.category
        })),
        ...(params.provenance ? { provenance: params.provenance } : {})
      })
    }
  }

  // 2. Post-fix clean snapshot (serves as a False-Positive guard in the exact same defect family).
  if (fixedAdded.length) {
    const fixedSlice =
      params.windowRadius !== undefined
        ? sliceWindow(params.fixedContent, fixedAdded, params.windowRadius)
        : {
            excerpt: params.fixedContent.replace(/\r\n/g, '\n'),
            mappedLines: fixedAdded
          }

    if (fixedSlice.mappedLines.length) {
      const beforeExcerpt =
        params.windowRadius !== undefined
          ? sliceWindow(
              params.parentContent,
              buggyLinesInParent.length ? buggyLinesInParent : [1],
              params.windowRadius
            ).excerpt
          : params.parentContent.replace(/\r\n/g, '\n')

      out.push({
        id: `${params.idPrefix}-fixed`,
        family: params.family,
        split: params.split,
        input: {
          base: `${params.idPrefix}-pre-fix`,
          head: `${params.idPrefix}-post-fix`,
          files: [
            {
              path: params.path,
              before: beforeExcerpt,
              after: fixedSlice.excerpt,
              added: fixedSlice.mappedLines
            }
          ],
          skipped: []
        },
        expected: [],
        ...(params.provenance ? { provenance: params.provenance } : {})
      })
    }
  }

  return out
}

function harvestCommit(opts: {
  spec: string
  fileFilter?: string
  family?: string
  split: 'dev' | 'holdout'
  windowRadius?: number
  autoLabel: boolean
  allowAnyLicense: boolean
}): HarvestedCase[] {
  const match = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)@([a-f0-9]{7,40})$/i.exec(opts.spec.trim())
  if (!match) {
    throw Error(`Invalid --commit spec '${opts.spec}'; expected owner/repo@sha`)
  }
  const [, repo, ref] = match
  const repoInfo = ghJson<{ license?: { spdx_id?: string | null } | null }>(`repos/${repo}`)
  const spdx = repoInfo.license?.spdx_id ?? null

  if (!opts.allowAnyLicense && (!spdx || !PERMISSIVE_LICENSES.has(spdx))) {
    throw Error(
      `Repository ${repo} has license '${spdx ?? 'none'}'; pass --allow-any-license to override`
    )
  }

  const commitData = ghJson<{
    sha: string
    html_url: string
    commit: { message: string }
    parents: { sha: string }[]
    files?: { filename: string; status: string; patch?: string }[]
  }>(`repos/${repo}/commits/${ref}`)

  const parentSha = commitData.parents[0]?.sha
  if (!parentSha) {
    throw Error(`Commit ${repo}@${ref} has no parent commit to diff against`)
  }

  const shortSha = commitData.sha.slice(0, 7)
  const repoSlug = repo.split('/')[1].toLowerCase().replace(/[^a-z0-9-]+/g, '-')
  const family = opts.family ?? `oss-${repoSlug}-${shortSha}`
  const message = commitData.commit.message.split('\n')[0]
  const candidateFiles = (commitData.files ?? []).filter((f) => {
    if (!f.patch || f.status !== 'modified') {
      return false
    }
    if (SENSITIVE_PATH.test(f.filename) || SKIP_DOC_OR_META.test(f.filename)) {
      return false
    }
    if (opts.fileFilter && f.filename !== opts.fileFilter) {
      return false
    }
    return true
  })

  const harvested: HarvestedCase[] = []
  for (const file of candidateFiles) {
    const parentContent = fetchFileAtRef(repo, parentSha, file.filename)
    const fixedContent = fetchFileAtRef(repo, commitData.sha, file.filename)
    if (parentContent === null || fixedContent === null) {
      continue
    }

    const fileSlug = file.filename
      .replace(/[^a-zA-Z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .toLowerCase()
      .slice(-28)
    const idPrefix = `${repoSlug}-${shortSha}-${fileSlug}`

    const pairs = buildPairedCasesFromFix({
      idPrefix,
      family,
      split: opts.split,
      path: file.filename,
      parentContent,
      fixedContent,
      patch: file.patch!,
      windowRadius: opts.windowRadius,
      autoLabel: opts.autoLabel,
      provenance: {
        repo,
        sha: commitData.sha,
        parentSha,
        license: spdx,
        message,
        url: commitData.html_url,
        path: file.filename
      }
    })
    harvested.push(...pairs)
  }

  return harvested
}

async function searchCommits(query: string, limit: number, delayMs: number) {
  await sleep(Math.max(0, delayMs))
  const encoded = encodeURIComponent(`${query} is:public`)
  const res = ghJson<{
    items: {
      sha: string
      html_url: string
      repository: { full_name: string }
      commit: { message: string }
    }[]
  }>(`search/commits?q=${encoded}&per_page=${Math.min(limit, 10)}`)

  return res.items.slice(0, limit).map((item) => ({
    spec: `${item.repository.full_name}@${item.sha}`,
    message: item.commit.message.split('\n')[0],
    url: item.html_url
  }))
}

async function main(): Promise<void> {
  const { values: v } = parseArgs({
    options: {
      commit: { type: 'string', multiple: true },
      search: { type: 'string' },
      file: { type: 'string' },
      family: { type: 'string' },
      split: { type: 'string' },
      window: { type: 'string' },
      limit: { type: 'string' },
      'delay-ms': { type: 'string' },
      'auto-label': { type: 'boolean' },
      'allow-any-license': { type: 'boolean' },
      out: { type: 'string' },
      append: { type: 'boolean' },
      help: { type: 'boolean' }
    }
  })

  if (v.help || (!v.commit?.length && !v.search)) {
    console.log(usage)
    return
  }

  if (v.search && !v.commit?.length) {
    const limit = v.limit ? Number(v.limit) : 5
    const delayMs = v['delay-ms'] ? Number(v['delay-ms']) : 1500
    const hits = await searchCommits(v.search, limit, delayMs)
    console.log(JSON.stringify(hits, null, 2))
    return
  }

  const split = (v.split ?? 'dev') as 'dev' | 'holdout'
  if (split !== 'dev' && split !== 'holdout') {
    throw Error('--split must be dev or holdout')
  }
  const windowRadius = v.window !== undefined ? Number(v.window) : undefined
  if (windowRadius !== undefined && (!Number.isSafeInteger(windowRadius) || windowRadius < 2)) {
    throw Error('--window must be an integer >= 2')
  }

  const existing: HarvestedCase[] =
    v.append && v.out && existsSync(v.out)
      ? (JSON.parse(readFileSync(v.out, 'utf8')) as HarvestedCase[])
      : []

  const collected: HarvestedCase[] = [...existing]
  for (const spec of v.commit ?? []) {
    const cases = harvestCommit({
      spec,
      fileFilter: v.file,
      family: v.family,
      split,
      windowRadius,
      autoLabel: Boolean(v['auto-label']),
      allowAnyLicense: Boolean(v['allow-any-license'])
    })
    collected.push(...cases)
  }

  validateCases(collected)

  const serialized = `${JSON.stringify(collected, null, 2)}\n`
  if (v.out) {
    writeFileSync(v.out, serialized, 'utf8')
    console.log(
      JSON.stringify(
        { out: v.out, totalCases: collected.length, added: collected.length - existing.length },
        null,
        2
      )
    )
  } else {
    process.stdout.write(serialized)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((e) => {
    console.error('harvest-oss:', e instanceof Error ? e.message : String(e))
    process.exitCode = 1
  })
}
