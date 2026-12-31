# Data collection & heuristic learning

## Evidence sources

1. Human-adjudicated findings: report and finding IDs, verdict and explanation. Deferred is excluded from learning; no inference from silence or commit acceptance.
2. Historical fix pairs: curate a before/after snapshot and concrete expected defect anchor; confirm with regression tests or an expert. Do not assume every code change fixes a bug.
3. Escaped defects: identify the introducing commit using the later fix, reconstruct the then-available context, record the missed defect. Include realistic clean examples and reported-but-invalid findings.

Store privately outside the source repository when code is sensitive. Version the corpus and label decisions, and keep dev and holdout files separately in practice. A case has `id`, `family`, `split` (dev/holdout), `input` conforming to ReviewInput and `expected` entries of `path,line,category`. Never supply expected values to the Agent. Use the same family identifier for related bug variants, even across repositories. The MVP rejects repeated exact snapshots and family IDs spanning splits; this is not a complete near-duplicate detector.

## Evaluation

The same input is reviewed against baseline and candidate with the same Agent configuration. An exact expected anchor/category is a TP. Unmatched reported anchors are FP; missing expected anchors are FN. Precision and recall are null without a denominator. Per-case regressions in FP, FN or rejected output block recommendation. An improvement on holdout is advisory, not automatic promotion; repeat representative trials and evaluate latency and usage before adopting. Do not repeatedly tune against the same holdout; reserve a fresh private set. The runner does not alter or execute case code. Protect the data on an independent evaluator machine if the learning process is not trusted.

The initial learner produces policy JSON, not arbitrary programs. Future heuristic code synthesis should use a plugin boundary, review of generated code and sandboxed evaluation on immutable benchmark data, with explicit human promotion. The objective is not “zero Review comments” but more reproducible useful findings at a controlled cost.
