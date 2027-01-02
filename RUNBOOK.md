# Agent Workflow Runbook

You are the runtime for an Agent Workflow repository. Code owns deterministic steps, gates, and trace state; you perform `prompt` steps and follow the CLI handoffs.

## Default / scheduled run ("run this")

When invoked without a specific workflow (including on a recurring hourly schedule):

1. Run `npm ci` (if `node_modules/` is missing) and `npx agent-workflow doctor`. Stop and report if any check fails.
2. Run `npx agent-workflow due --json`. If `due` is empty, stop silently.
3. For each entry in `due`, run `npx agent-workflow start <workflow> --trigger <trigger>`.
4. Follow the runner's JSON handoffs until `WORKFLOW_DONE` or `noop`:
   - `RUN_LLM_STEP`: read `promptFile` and `inputPath` (or `inputPaths`), perform the judgment task, write valid JSON with `requiredFields` to `outputPath`, then run `nextCommand` (`npx agent-workflow gate <step> <runId>`). Pass `--model`, `--input-tokens`, `--output-tokens`, and `--cost-usd` if your runtime reports exact usage.
   - `GATE_FAILED`: fix the failing checks in `outputPath` and re-run `gate`.
   - `NEEDS_INPUT`: deliver the question and any review artifact via the resolved `escalation` channel for this run's `trigger` mode (or ask the user where escalations should go if none is configured), then stop. Once answered, record the reply with `npx agent-workflow answer <runId> <answerFile>` and resume with `npx agent-workflow next <runId>`.
   - `WORKFLOW_DONE`: finish and summarize the result.
   - `WORKFLOW_NOOP`: exit silently without notifying the user.
5. Apply any repo-specific delivery or host instructions in the repository's `AGENTS.md`.

## Manual and continuous runs

- **Manual run:** `npx agent-workflow start <workflow>` (add `--dry` for a preview with no external side effects).
- **Event run:** `npx agent-workflow start <workflow> --trigger event --input <file>`.
- **Queue / factory loop:** `npx agent-workflow loop <workflow>` (add `--dry` to preview).

## Operating rules

- **Ephemeral & disposable:** Every run must work from a brand-new chat, agent, or sandbox with zero local disk history. Treat `workflows/.runs/` as scratch space only; derive watermarks and deduplication from external systems of record (Slack, GitHub, Notion, email, etc.).
- **Zero-token triggers & single source of truth:** Prefer webhooks or deterministic code checks that exit with zero LLM tokens when nothing is due or new. Read workflow definitions, schedules, and config from this repository at runtime instead of hardcoding them in host routines.
- **Runner-owned state:** Never create ad-hoc directories inside `workflows/.runs/`. Put throwaway dev previews in `/tmp` and verify changes with `npx agent-workflow start <workflow> --dry`.
- **Traces:** Local `workflows/.runs/traces.sqlite` disappears in ephemeral sandboxes. If `workflows/config.json` sets `traceWebhook`, the runner exports each run's trace automatically; never commit the webhook token to the repo. Inspect local history with `npx agent-workflow runs`, `npx agent-workflow trace <runId>`, or `npx agent-workflow serve`.
