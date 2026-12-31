# Agent protocol v1

The trusted process is launched without a shell in a fresh temporary directory. No target worktree path is passed. For `custom`, read one JSON object from stdin (EOF terminates). Write exactly one JSON object to stdout, no prose or code fences; write logs to stderr and use a nonzero status for failure. Runtime owns timeout and output bounds. Do not read unrelated user files. No API or Git writes are triggered by the harness.

Review request: `{ protocolVersion: 1, kind: "review", input: {base, head, files: [{path,before,after,added}], skipped}, policy: {version,instructions,rules} }`.
`added` contains 1-indexed line numbers in the target snapshot. For a root commit or new file, before is null. Review results:

```json
{"findings":[{"path":"src/request.ts","line":42,"category":"race-condition","severity":"P1","evidence":"cache.set(key, result)","reason":"Describe the concrete trigger and observable impact.","suggestion":"Describe the smallest repair."}]}
```

A result may contain an empty findings array. Do not treat failure as empty success. Evidence must be a literal substring of that added line. P0 critical, P1 high, P2 medium, P3 low; category is a lowercase kebab-case string. Duplicate identity = path + line + category. Schema and source anchors are validated but semantic judgments and synonymous categories may require human review.

Learn request: `{protocolVersion:1,kind:"learn",policy,feedback:[{feedback,finding}]}`. Return a new policy object (`version`, `instructions`, `rules`), not source edits. Only supported rule IDs may be selected. The candidate path is created exclusively; existing policies cannot be overwritten by this command.

Built-in adapters: [Codex](https://developers.openai.com/blog/eval-skills), [Claude CLI](https://code.claude.com/docs/en/cli-reference), [OpenCode CLI](https://opencode.ai/docs/cli/commands). A future HTTP or ACP adapter must expose the same normalized contract; it must not own storage, policy promotion or review idempotency.
