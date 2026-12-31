# Data collection & heuristic learning

## Evidence sources

1. Human-adjudicated findings (`review feedback`): report and finding IDs, verdict (`confirmed`, `false-positive`, `deferred`) and explanation. `deferred` is excluded from learning; no inference from silence or commit acceptance. Entries are ordered chronologically so recent feedback is never starved by report hash ordering.
2. Human-recorded missed defects (`review miss`): escaped or unflagged defects anchored to a verifiable `after` or `before` line in Git, providing explicit false-negative signal to the learner.
3. Historical fix pairs & escaped defects: curate a before/after snapshot and concrete expected defect anchor (`path`, `line`, optional `endLine`, optional `side`, `category`, optional `aliases`); confirm with regression tests or an expert. Use `npm run harvest` (`scripts/harvest-oss.ts`) to extract paired pre-fix buggy snapshots and post-fix clean false-positive controls from permissive-licensed GitHub commits (see `benchmarks/PROVENANCE.md`). Do not assume every code change fixes a bug. Include realistic clean examples and reported-but-invalid findings.

Store privately outside the source repository when code is sensitive. Version the corpus and label decisions, and keep dev and holdout files separately in practice. A case has `id`, `family`, `split` (`dev`/`holdout`), `input` conforming to `ReviewInput` and `expected` entries. Never supply expected values to the Agent. Use the same family identifier for related bug variants, even across repositories. The validator rejects repeated exact snapshots (both within and across splits), invalid category identifiers, and family IDs spanning splits; this is not a complete near-duplicate detector.

## Evaluation

The same input is reviewed against baseline and candidate with the same Agent configuration. Matching performs deterministic 1-to-1 assignment prioritizing exact line and exact category first, while supporting canonical category aliases (for example `data-race` ↔ `race-condition`), multi-line ranges (`endLine`), and configurable line tolerance (`--line-tolerance`, default `1`, `0` for strict exact-line matching). Unmatched reported anchors are FP; missing expected anchors are FN. Valid rule + agent duplicates (`deduped`) are not penalized as `rejected`. Precision and recall are `null` without a denominator.

For stochastic LLM providers, `--trials N` (`1..10`) repeats evaluation across `N` runs and compares per-case and aggregate means to reduce single-run variance. Per-case regressions in FP, FN or `rejected` (unanchored/invalid output) block recommendation. An improvement on holdout is advisory, not automatic promotion; evaluate latency and usage before adopting, and reserve a fresh private holdout set across tuning cycles. The runner does not alter or execute case code. Protect the data on an independent evaluator machine if the learning process is not trusted.

The initial learner produces policy JSON, not arbitrary programs. Future heuristic code synthesis should use a plugin boundary, review of generated code and sandboxed evaluation on immutable benchmark data, with explicit human promotion. The objective is not “zero Review comments” but more reproducible useful findings at a controlled cost.
