# Agent Workflow

Agent Workflow lets the AI agent you already use run your recurring work. Each workflow is a YAML file in your own repository. Code handles the rules, prompts handle judgment, and the run stops to ask you when a decision is yours.

It has two parts:

- **The format:** `workflow.yaml` files with ordered steps, triggers (`manual`, `schedule`, `event`, or `queue`), escalation rules, and optional software-factory controls (`concurrency`, `workspace`, `limits`). See the [spec, Draft 0.2](./SPEC.md).
- **The runner:** the `agent-workflow` CLI in this repository. Your agent calls it to run code steps, check each prompt step's output, pause for your input, and record a trace. It has zero dependencies and never calls a model, so it needs no LLM API keys.

## Who it is for

One person or a small team who already uses an AI agent with access to their tools, and wants work like a morning brief or a weekly digest to run in the background and interrupt only for real decisions.

## How it works

1. You describe the workflow in plain language. Your agent writes the `workflow.yaml`, the code steps, and the prompts. See the [authoring guide](./AUTHORING.md).
2. A trigger starts a run: you, a schedule, or an event.
3. The runner runs code steps on its own and hands each prompt step to your agent.
4. Gates check every prompt step's output before the run moves on.
5. When a step needs you, the run pauses and sends you the question. It resumes when you answer.
6. Every run leaves a trace you can inspect.

## Quick start

Requires Node 22.18 or later.

```bash
npm install github:carlosmartinezt/agent-workflow-spec
npx agent-workflow init      # adds AGENTS.md, workflows/, and .gitignore, never overwriting files
```

Then ask your agent to create a workflow, for example: "Read AGENTS.md and the Agent Workflow spec, then create a morning brief workflow that emails me one local story." Preview it without side effects:

```bash
npx agent-workflow doctor
npx agent-workflow start <workflow-name> --dry
```

To see a complete workflow first, try the [morning brief example](./examples/home/README.md).

## Learn more

- [Spec, Draft 0.1](./SPEC.md): the workflow format.
- [Authoring guide](./AUTHORING.md): how to create and change workflows with your agent.
- [Vision](./docs/vision.md): why the project exists and where it is going.
- [Roadmap](./docs/roadmap.md) and [current limitations](./docs/limitations.md).

The rest of this page is the runner reference.

## Repository structure

Every automation is a **workflow** in its own folder (`workflows/<name>/workflow.yaml`), with its code steps and prompts right next to it. Single-file workflows (`workflows/<name>.yaml`) also work.

```text
my-project/
├── AGENTS.md                     # Universal agent loop
└── workflows/
    ├── config.json               # Optional repo-level workflow config
    ├── .runs/                    # Runner-managed run artifacts + traces.sqlite (gitignored)
    └── <workflow-name>/
        ├── workflow.yaml         # Triggers, escalation routing, and steps
        ├── steps.mjs             # Deterministic code steps and custom gates
        └── decide.md             # Judgment prompt for an LLM step
```

### YAML workflow format

`workflow.yaml` declares how a workflow starts (`triggers`), where escalations go (`escalation`), and the ordered `steps` with deterministic gates:

```yaml
name: my-workflow
description: Example workflow triggered on a schedule or an external event
triggers:
  - type: manual
  - type: schedule
    cron: "30 7 * * *"
    timezone: America/New_York
  - type: event
    source: email
    mode: push        # "push" (default webhook/hook) or "poll" (checked on heartbeat)
escalation:
  manual:
    channel: chat
  schedule:
    channel: email
    to: [OWNER_EMAIL]
  event:
    channel: email
    to: [OWNER_EMAIL]
steps:
  - id: prepare
    run: ./steps.mjs#prepare
    input: event.json
    output: context.json
    required: [items]
  - id: decide
    prompt: ./decide.md
    input: context.json
    output: result.json
    required: [summary, items]
    gates:
      - nonEmpty: [summary]
      - arrays: [items]
```

Supported declarative gates: `nonEmpty`, `arrays`, `maxLength`, `maxChars`, `fileExists`, `mapValuesIn`, `gitScope`, and `command`. Custom code gates are supported via `gate: ./steps.mjs#fn`.

## CLI commands

| Command | What it does |
|---|---|
| `npx agent-workflow init [dir]` | Scaffolds minimal `AGENTS.md` (pointing to `runbook`), empty `workflows/`, and `.gitignore` (never overwrites existing files). |
| `npx agent-workflow runbook` | Prints the canonical agent runbook ([RUNBOOK.md](./RUNBOOK.md)) so every repo shares the same execution loop. |
| `npx agent-workflow doctor` | Fast preflight and spec-conformance check (Node >=22.18, config, `.gitignore`, Draft 0.2 schema, handlers, prompt files) before spending tokens. |
| `npx agent-workflow list` | Prints loaded workflows and their step chains (`code` vs `llm`). |
| `npx agent-workflow due [--now <iso>] [--window-minutes <n>] [--json] [--exit-code]` | Evaluates schedule triggers (honoring `timezone`) and `event` triggers with `mode: poll` to list workflows due in the current window (default 60 minutes). With `--exit-code`, exits `1` when nothing is due so cron can gate an agent call with zero tokens. |
| `npx agent-workflow start [name] [--dry] [--trigger <manual\|schedule\|event\|queue>] [--input <file>]` | Creates `workflows/.runs/<runId>/manifest.json` (seeding an optional event payload JSON) and advances until the first LLM step or completion. |
| `npx agent-workflow loop [name] [--dry] [--max-runs <n>] [--watch] [--poll-seconds <n>]` | Drains a continuous/queue workflow safely, enforcing `concurrency`, `limits` (daily cap, cooldown, circuit breaker), and `workspace` isolation. |
| `npx agent-workflow gate <stepId> <runId> [--model <name>] [--input-tokens <n>] [--output-tokens <n>] [--cost-usd <n>]` | Verifies an LLM step's output artifact and custom gates deterministically, records usage/estimates, and advances the run. |
| `npx agent-workflow answer <runId> <answerFile>` | Records a human response from a UTF-8 text file. |
| `npx agent-workflow next <runId>` | Resumes an interrupted run or one with a recorded answer. |
| `npx agent-workflow status [runId]` | Inspects run manifests on disk. |
| `npx agent-workflow runs [--workflow <name>] [--limit <n>] [--json]` | Lists recorded runs, statuses, durations, and errors from `workflows/.runs/traces.sqlite`. |
| `npx agent-workflow trace <runId> [--json\|--export]` | Prints step attempts, durations, retries, and lifecycle events for a run. `--export` prints the portable trace document. |
| `npx agent-workflow push-trace [runId] [--all] [--url <url>] [--project <name>]` | Sends the trace document for one run (default: latest) or `--all` recent runs to the trace webhook. |
| `npx agent-workflow serve [--port <n>]` | Runs the trace viewer: receives trace documents at `POST /ingest` and shows runs in the browser. |
| `npx agent-workflow prune [--keep-days <n>] [--keep <n>] [--stray] [--dry] [--json]` | Deletes old finished `workflows/.runs/<runId>/` folders (and optionally stray dirs) while keeping active runs and `workflows/.runs/traces.sqlite`. |

## Continuous / software-factory mode (Draft 0.2)

Workflows can optionally declare `triggers: [{ type: queue }]`, `concurrency` (`policy: skip | queue | parallel`, `maxConcurrent`, `countPaused`), `workspace` (`mode: shared | worktree | branch`, `baseRef`, `branchPrefix`, `cleanup: keep | merged-only`), and `limits` (`maxRunsPerDay`, `maxConsecutiveFailures`, `cooldownSeconds`) to drain a backlog continuously.

Run `npx agent-workflow loop <workflow> --dry` to preview draining without external side effects. The loop checks `limits` and `concurrency` against `runs/traces.sqlite` and run manifests, isolates each run in its own worktree/branch when configured, stops cleanly on `noop` (empty queue), and trips the circuit breaker (`FACTORY_PAUSED`) with the configured async escalation channel when `maxConsecutiveFailures` is reached. Unmerged worktrees/branches are never force-deleted. See the [software factory example](./examples/factory/README.md).

## Ephemeral single-routine dispatcher

The default host pattern is one recurring heartbeat routine per repository (for example, hourly). On each tick, run `npx agent-workflow due --json` to find which workflows are due by schedule or `mode: poll` event trigger, and start only those workflows.

Prefer webhooks or code checks that exit with zero LLM tokens when nothing is due or new, and keep mechanical work in `run` steps so `prompt` steps only handle judgment. Host trigger and dispatcher scripts should read schedules and target config from this repository at runtime so repo changes take effect without editing host routines.

Runners are ephemeral and disposable: every run must work cleanly from a brand-new chat, agent, or sandbox with zero local disk history. Treat `workflows/.runs/` as local scratch space and derive watermarks and deduplication from external systems of record (Slack, GitHub, Notion, email, etc.). When a triggered run finds nothing new or nothing clearing the bar, exit silently as a `noop` without notifying the user.

## Human input and retries

A code step can return `status: "needs_input"` with a question in `nextAction`. A model step can write `status: "needs_input"` and `question` in its output, alongside any fields required by its gate. The host relays the question and stops. When the user replies, record their answer from a text file, then resume the same run with `next`.

The run manifest stores the question and answer. The paused step runs again with the response in `ctx.humanInput` for code or `humanInput` in the CLI handoff for the model. The step still decides how to proceed and must pass its regular checks. Keep run storage private when responses or artifacts contain personal data.

Workflows and `workflows/config.json` (or legacy root `config.json`) can declare an `escalation` target per trigger mode (`manual`, `schedule`, `event`) so interactive runs can escalate inline in chat while scheduled or event-driven runs route to an asynchronous channel such as email or Slack. Pass `--trigger schedule` or `--trigger event --input event.json` (or set `AGENT_WORKFLOW_TRIGGER`); `ctx.trigger` and `ctx.escalation` are exposed to steps and included in `NEEDS_INPUT` handoffs.

An interrupted code step can run again. For actions like sending an email, use a stable operation key with a service that supports idempotency. For a daily email, use the edition date so the key stays the same even if a fresh run is started. For ambiguous delivery failures without provider idempotency, reconcile the delivery before retrying. Code handlers must honor `ctx.dryRun` before making external changes.

## Run traces

Every run stores bulky step artifacts in `workflows/.runs/<runId>/` and records structured execution history (runs, step attempts, durations, retries, gate failures, escalations, errors, LLM attempt counts, estimated tokens from prompt/input/output size, and optional exact token/cost usage) in a local SQLite database at `workflows/.runs/traces.sqlite` using Node 22's built-in `node:sqlite`.

Configure `traceStore` in `workflows/config.json` to move or disable the database (`{ "path": "..." }` or `false`). Hosts or wrappers can optionally pass `--model`, `--input-tokens`, `--output-tokens`, and `--cost-usd` to `gate` (or set `AGENT_WORKFLOW_RUNNER`, `AGENT_WORKFLOW_MODEL`, `AGENT_WORKFLOW_INPUT_TOKENS`, `AGENT_WORKFLOW_OUTPUT_TOKENS`, `AGENT_WORKFLOW_COST_USD`) when exact telemetry is available. Run `npx agent-workflow prune --keep-days 30` (or `--keep <n>` / `--stray`) to clean up old artifact folders without removing trace history from `workflows/.runs/traces.sqlite`.

### Remote trace export

Ephemeral runners lose `workflows/.runs/traces.sqlite` when the sandbox ends. Set `traceWebhook` in `workflows/config.json` to send each run's trace to a shared store, such as a dashboard or a Postgres database:

```json
{
  "project": "automations-at-work",
  "traceWebhook": {
    "url": "https://traces.example.com/ingest",
    "tokenEnv": "TRACE_WEBHOOK_TOKEN"
  }
}
```

- The runner POSTs a [trace document](./trace.schema.json) (`trace_version`, `project`, `run`, `step_attempts`, `events`) each time it hands control back: at a prompt step, a failed gate, a `needs_input` pause, a failed step, and when the run is done.
- Each document is a complete snapshot. Receivers should replace earlier data for the same `run_id`.
- The token is read from the env var named by `tokenEnv` (default `AGENT_WORKFLOW_TRACE_WEBHOOK_TOKEN`) and sent as `Authorization: Bearer <token>`. Keep it in host secrets, not the repo.
- `traceWebhook` can also be a plain URL string, or set with `AGENT_WORKFLOW_TRACE_WEBHOOK_URL`. HTTPS is required except for `localhost`. `AGENT_WORKFLOW_PROJECT` overrides `project`.
- Export is best effort: it retries once, then prints a warning. A failed export never fails the run. Resend with `npx agent-workflow push-trace --all`, or print a document with `npx agent-workflow trace <runId> --export` to send it another way.
- `npx agent-workflow doctor` checks the webhook URL.

### Trace viewer

`npx agent-workflow serve` runs a small receiver and viewer: no build step, plain HTML. Point each runner's `traceWebhook` at its `/ingest` path.

```bash
npx agent-workflow serve --port 3000   # local, stores in workflows/.runs/viewer.sqlite
```

- **Pages:** `/` shows totals, one card per workflow with its recent runs, filters (project, workflow, status, trigger), and the run table. `/runs/<runId>` shows the step timeline, tokens, cost, events, and any question waiting for you. Click a step for its details. Add `.json` for the raw document.
- **Storage:** SQLite by default. On hosts without a persistent disk (serverless, Replit deployments), set `DATABASE_URL` to a Postgres database and `npm install pg`.
- **Ingest token:** set `AGENT_WORKFLOW_TRACE_WEBHOOK_TOKEN` on the viewer to require that bearer token on `POST /ingest`. Runners send the same variable by default.
- **Access:** the pages have no login. Host the viewer privately (for example a private deployment, with an access token for runners) when traces hold confidential data.

## Built-in deterministic gates

Import helpers directly from `"agent-workflow-spec"`:

- `defineWorkflow(def)` — typed workflow definition (steps with `run(ctx)` run as code; steps with `prompt` run as LLM)
- `checkJsonFields(filePath, requiredFields)` — verifies artifact exists, parses, and has required keys
- `checkGitScope(allowed, protectedPaths, baseRef)` — blocks edits to protected files or out-of-scope paths
- `checkCommand(name, cmd, args, expectedExitCodes)` — runs real tests or smoke checks as evidence
- `combineGates(checks)` — aggregates checks into a single `GateResult`
