# Open-Source Benchmark Provenance & Base v2 Design

This directory contains paired positive (pre-fix buggy snapshot) and negative (post-fix or lookalike clean snapshot, `expected: []`) evaluation cases mined from real permissive-licensed GitHub open-source commits, together with targeted false-positive guards across **TypeScript/JavaScript, Python, Go, and Rust**.

## Files

- `oss-base-cases.json` (22 cases: 10 `dev`, 12 `holdout`): Benchmarks the 10 deterministic Base rules (`--agent rules`), pairing every defect family with a clean/fixed counterpart (including tricky edge cases such as string literals, comments, private Python `_memo={}` caches, JS `RuleTester.itOnly = it.only` property forwarding, and official AWS `AKIAIOSFODNN7EXAMPLE` documentation placeholders).
- `oss-semantic-cases.json` (10 cases: 4 `dev`, 6 `holdout`): Harvested directly from real bug-fix commits in flagship open-source projects to benchmark LLM Agents (`codex`, `claude`, `opencode`, `custom`) guided by Base v2 Scoped Heuristics (`policy.heuristics`).

## Upstream Open-Source Sources

All harvested excerpts originate from repositories under permissive SPDX licenses (`MIT`, `Apache-2.0`, `BSD-3-Clause`):

| Ecosystem | Repository | License | Commit | Defect Pattern Distilled |
| --- | --- | --- | --- | --- |
| JS / TS | `cypress-io/cypress` | MIT | `5bf15f9cbe3611cb22197bce4610680fe9713834` | `async-promise-executor` (`new Promise(async ...)` swallowing rejected awaits) |
| TypeScript | `honojs/hono` | MIT | `d245cab6a95da3d858bd10189889552fe7ed15c6` | `late-subscriber-race` (`onAbort` listener registered after `this.aborted` is already true) |
| TypeScript | `vitest-dev/vitest` | MIT | `b2ffa06679839126ba9860e0fce6762917f275c1` | `multi-index-desync` (`MockerRegistry.delete` evicting `registryByUrl` without `registryById`) |
| TypeScript | `vitest-dev/vitest` | MIT | `6dcac14e55bd7143081a03f0d3fedf1c67d515c3` | `cross-platform-process-fs` (POSIX `/` vs Windows path assumptions) |
| Python | `zxcalc/pyzx` | Apache-2.0 | `f85673e45d92c484f5ab888d4729b496870baeea` | `python-mutable-default` (`target: Dict = {}` and `pivot_cols: List = []` corrupting reentrant calls) |
| Python | `encode/httpx` | BSD-3-Clause | `89599a9541af14bcf906fc4ed58ccbdf403802ba` | `early-return-bypasses-setup` (`elif verify is False: return ssl_context` skipping client `cert` config) |
| Go | `projectdiscovery/utils` | MIT | `581847e71beca3e24f061192a82063b7167b9460` | `go-http-body-and-loop-cancel` (unclosed HTTP `resp.Body` / archive handles on non-200 status early return) |
| Go | `1kuna/mycelium` | MIT | `871c0ecc3bf8aaa8fcffbc5400537d6447f365b3` | `go-lost-cancel` / retry-loop `context.WithTimeout` cancel lifecycle |
| Rust | `tokio-rs/tokio` | MIT | `d527a07a3d81400de0cb88b3692bc311849c9879` | `rust-poll-unwind-and-lock-await` (`TimeoutRepeating` retaining active timer after stream returns `None`) |
| Rust | `rust-lang/miri` | Apache-2.0 | `9d1c73478cc482d6b739a0538df91262b5e402ff` | `rust-underscore-lock` (`let _ = mutex.lock()` immediately dropping guard) |

## Reproducing & Harvesting Additional Cases

Use `npm run harvest` (`scripts/harvest-oss.ts`) with an authenticated `gh` CLI to harvest new paired `<id>-buggy` and `<id>-fixed` cases from any public permissive-licensed GitHub commit:

```bash
# Search public commits (rate-limit paced)
npm run harvest -- --search "fix mutable default" --limit 5

# Harvest a commit into paired buggy + clean FP-control cases
npm run harvest -- \
  --commit zxcalc/pyzx@f85673e45d92c484f5ab888d4729b496870baeea \
  --file pyzx/linalg.py \
  --family py-mutable-default-list \
  --split holdout \
  --window 10 \
  --auto-label \
  --out my-private-cases.json

# Compare baseline-1 vs base-2 on holdout
node src/cli.ts evaluate \
  --cases benchmarks/oss-base-cases.json \
  --policy examples/legacy-baseline-1.json \
  --candidate examples/base-2-policy.json \
  --split holdout \
  --agent rules
```
