# Software factory preview

This example shows a Draft 0.2 continuous backlog-draining workflow using:

- `triggers: [{ type: queue }]` for backlog execution
- `concurrency` (`policy: parallel`, `maxConcurrent: 2`, `countPaused: false`) so an item paused for human review does not block the next independent item
- `workspace` (`mode: worktree`, `cleanup: merged-only`) so each item runs on its own branch/worktree without dirtying the repo or force-deleting unmerged work
- `limits` (`maxRunsPerDay`, `maxConsecutiveFailures`, `cooldownSeconds`) for budgets and circuit-breaker protection

From this directory with Node 22.18 or later, run preflight and a dry-run preview:

```sh
node ../../src/cli.mjs doctor
node ../../src/cli.mjs loop backlog-factory --dry
```

The first `claim` step picks the next ready item from `backlog.json` (returning
`status: "noop"` when none remain) and hands `implement` to your agent with the
planned `workDir` and `branch`. Write valid JSON (`summary`, `filesChanged`) to
`outputPath`, then run `node ../../src/cli.mjs gate implement <runId>`.
