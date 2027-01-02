# Agent Workflow Specification (Draft 0.2)

This is the format part of [Agent Workflow](./README.md). Draft 0.2 extends
Draft 0.1 with optional **continuous / software-factory** primitives (`queue`
triggers, `concurrency`, `workspace` isolation, and `limits` / circuit
breakers) while remaining 100% backward-compatible with Draft 0.1 workflows.

[workflow.schema.json](./workflow.schema.json) validates a parsed YAML document.
Unique step IDs and file references require separate checks.

The specification is split into five parts so hosts and runners know what is
required vs. optional/recommended:

1. **Core Format & Execution (Required)** — `workflow.yaml`, steps, triggers, and run lifecycle.
2. **Escalations (Required when a workflow can pause)** — trigger-aware routing, correlation, and resume.
3. **Continuous & Software-Factory Execution (Optional, Draft 0.2)** — `queue` triggers, `concurrency`, `workspace`, and `limits`.
4. **Traces, Artifacts, and Export (Reference Model)** — structured run history, factory events, and webhook export.
5. **Recommended Host Patterns (Informative)** — zero-token dispatch, single-routine heartbeat, and externalized state.

---

## 1. Core Format & Execution (Required)

### Workflow files

A repository may contain several workflows in `workflows/`:

- **Folder layout (recommended):** `workflows/<name>/workflow.yaml` (with sibling code and prompt files)
- **Single-file layout:** `workflows/<name>.yaml` (`.yml` is also accepted)
- **Configuration & runner state:** Repository-level workflow config lives at `workflows/config.json` (with fallback to root `config.json` for backward compatibility). Runner-managed run artifacts and local traces live in `workflows/.runs/` (gitignored). Normal directories in `workflows/` are workflows; dot-directories (such as `.runs/`) and non-workflow files (such as `config.json`) are ignored during workflow discovery.

A workflow file is a YAML mapping:

| Field | Required | Meaning |
| --- | --- | --- |
| `name` | Yes | Identifier matching `^[a-z0-9][a-z0-9_-]*$` (matches folder/file name). |
| `steps` | Yes | Non-empty ordered list of steps. |
| `description` | No | Short human-readable summary. |
| `triggers` | No | Supported trigger declarations (`manual`, `schedule`, `event`, `queue`). |
| `escalation` | No | Default escalation target, optionally keyed by trigger mode. |
| `concurrency` | No | Overlap and active-run concurrency policy (Draft 0.2). |
| `workspace` | No | Per-run workspace isolation mode (Draft 0.2). |
| `limits` | No | Daily caps, cooldowns, and circuit-breaker guardrails (Draft 0.2). |

### Steps

Each step has a unique `id` (matching `^[a-z0-9][a-z0-9_-]*$`) and **exactly one** of `run` or `prompt`:

| Field | Meaning |
| --- | --- |
| `run` | Path to code for an explicit rule or operation. A `#export` suffix (e.g. `./steps.mjs#prepare`) names the entry point. |
| `prompt` | Path to instructions for a judgment step (selecting, interpreting, summarizing). |
| `description` | Optional short description of the step. |
| `input` | Optional artifact filename (or list of filenames) from the current run that this step reads. |
| `output` | Optional artifact filename this step writes in the current run. |
| `required` | Optional list of top-level JSON keys that must be present in `output`. |
| `gates` | Optional list of declarative deterministic checks evaluated against `output` or the workspace. |
| `gate` | Optional path to a custom deterministic gate function (e.g. `./steps.mjs#check`). |
| `escalation` | Optional step-level escalation target overriding workflow and host defaults. |

Resolve `run`, `prompt`, and `gate` paths relative to the workflow file. Execute
steps in listed order. Artifacts are JSON by default for structured handoffs and
gates; non-JSON files (such as Markdown or HTML) are allowed when no JSON field
checks apply. Steps may also read earlier artifacts produced in the same run,
though declaring them in `input` is recommended.

Hosts and workflows may add extension fields; authors should document any
extension required for execution.

### Triggers

Every automation is a **workflow**; how it starts is its **trigger**. Every run
records its active trigger mode so steps and hosts know whether a human is
actively watching:

- `manual`: Started interactively by a human (chat or terminal).
- `schedule`: Started automatically by a host scheduler on a clock or cron
  schedule, with no human assumed to be watching.
- `event`: Started automatically in response to an external event (incoming
  email, webhook, message), with no human assumed to be watching. Event triggers
  support an optional `mode`:
  - `mode: push` (default): Started by a host webhook or push hook. The host
    seeds the event payload into the run as an initial input artifact
    (defaulting to the first step's declared `input`, or `event.json`).
  - `mode: poll`: Checked on the dispatcher heartbeat when push webhooks are
    unavailable or blocked. The workflow's first step checks the external source
    for new items.
- `queue` (Draft 0.2): Continuous / backlog-driven execution where the host
  starts successive runs while work exists and stops cleanly when the queue is
  empty (`noop`) or a limit/concurrency guardrail is reached. Supports optional
  `source`, `pollSeconds`, and `stopWhenEmpty` (default `true`).

### Running a workflow

- **Fresh context:** Each run starts with fresh context rather than relying on
  prior chat history, gathering inputs through its declared steps and artifacts.
- **Preflight:** If a required file, tool, or connection is unavailable, report
  the affected step and missing requirement before executing dependent steps.
- **Run states:** A run transitions through:
  - `running` — executing deterministic steps
  - `waiting_for_llm` — paused for a `prompt` step to produce its declared `output`
  - `needs_input` — paused waiting for a human escalation response
  - `done` | `noop` | `failed` — terminal states
- **Silent `noop` outcome:** When a triggered run checks its external sources
  and finds nothing new or nothing clearing the configured bar, the step returns
  `status: "noop"`. The run exits cleanly with status `noop`, records a
  `run.noop` event, does not notify the user, and does not count against daily
  run caps or failure circuit breakers.
- **Gates and retries:** After a step produces its output, the host evaluates
  its deterministic gates (`required`, `gates`, `gate`).
  - If a gate fails on a `prompt` step, the run stays on that step
    (`waiting_for_llm`), reports the failing checks, and retries when the agent
    writes an updated output.
  - If a `run` (code) step returns `fail`, fails a gate, or throws, the run
    transitions to `failed`.
- **Dry runs and idempotency:** Hosts should support a dry-run mode (`dry_run`)
  that runs the workflow without external side effects. Side-effecting code
  steps must honor dry-run mode and use stable idempotency keys (or reconcile
  delivery before retrying), because interrupted or paused steps may run again.

---

## 2. Escalations (Required when a workflow can pause)

A step may pause a run (`needs_input`) to request human judgment, approval, or
missing input rather than guessing. The host must stop before executing
dependent steps.

Escalations are channel-agnostic (email, chat, issue tracker, web UI, CLI),
with four requirements:

1. **Trigger-aware routing:** Resolve targets in order
   `step > workflow > host config`, optionally keyed by trigger mode (`manual`,
   `schedule`, `event`, `queue`, or `default`). A `manual` run may escalate
   inline; `schedule`, `event`, and `queue` runs must route to an asynchronous
   channel where the intended human will actually be notified. If no channel is
   configured for the active trigger mode, confirm where escalations should go
   (or fail preflight) rather than silently leaving a file on disk.
2. **Ownership:** In single-player workflows, escalations route to the workflow
   owner. In multiplayer workflows, a step or host may route by person, role, or
   step ownership.
3. **Reviewable and correlatable delivery:** Deliver the question, concise
   context, any review artifact (such as a rendered preview) in a form the
   recipient can inspect on that channel, how to respond, and a correlation
   reference (`run_id` / `step_id` or reply token) so asynchronous replies map
   back to the paused run.
4. **Delivery vs. resolution:** Raising an escalation (`step.needs_input`) is
   distinct from delivering it (`escalation.sent` with channel, recipient, and
   delivery reference). Once the human responds (`human.input`, including who
   decided when applicable), the run resumes from the paused step with the
   decision attached.

---

## 3. Continuous & Software-Factory Execution (Optional, Draft 0.2)

Draft 0.2 allows any workflow to run continuously as a backlog-draining
**software factory**. All fields in this section are optional; omitting them
preserves Draft 0.1 behavior.

### Queue claiming and deduplication

- The workflow's leading `run` step (for example `claim`) atomically claims the
  next item from its external backlog (GitHub issues, Linear, a queue file,
  etc.) and returns `status: "noop"` when the queue is empty.
- A claiming step may return `itemKey` (or `data.itemKey`) in its envelope. The
  runner records `itemKey` on the run manifest and rejects overlapping active
  runs (`running`, `waiting_for_llm`, or `needs_input`) with the same `itemKey`
  so two runs never process the same item.

### Concurrency (`concurrency`)

Controls overlap across runs of the same workflow (enforced deterministically
against active run manifests):

| Field | Default | Meaning |
| --- | --- | --- |
| `policy` | `skip` | `skip` (do not start when at capacity), `queue` (wait when watching), or `parallel` (allow up to `maxConcurrent`). |
| `maxConcurrent` | `1` | Maximum concurrent active runs for this workflow. |
| `countPaused` | `true` for `shared`, `false` for `worktree`/`branch` | Whether `needs_input` runs count toward `maxConcurrent`. Setting `false` with isolated workspaces lets the factory continue on independent items while one item awaits human review. |

### Workspace isolation (`workspace`)

Controls git/directory isolation per run so a paused or in-review item never
dirties the working tree for the next item:

| Field | Default | Meaning |
| --- | --- | --- |
| `mode` | `shared` | `shared` (run in repo root, Draft 0.1 default), `worktree` (create `git worktree` at `runs/<runId>/worktree` on a new branch), or `branch` (checkout a new branch in place). |
| `baseRef` | `HEAD` | Base ref or branch for new worktrees/branches. |
| `branchPrefix` | `factory/` | Prefix for generated branch names. |
| `cleanup` | `keep` | `keep` (preserve worktree/branch for review) or `merged-only` (remove worktree and delete branch with `git branch -d` only when clean and already merged into `baseRef`). |

**Landing and cleanup safety rule:** Runners must **never** force-delete
unmerged commits or dirty worktrees. In `--dry` mode, workspace creation must
not mutate git state. Isolated `workDir` and `branch` are exposed to code steps
(`ctx.workDir`, `ctx.branch`), declarative gates (`gitScope`, `command`), and
`RUN_LLM_STEP` handoffs.

### Circuit breaker and budgets (`limits`)

Deterministic guardrails configurable in `workflow.yaml` or `config.json`
(workflow overrides config), evaluated against `runs/traces.sqlite` before each
run starts:

| Field | Meaning |
| --- | --- |
| `maxRunsPerDay` | Maximum non-`noop` runs allowed per UTC day (`limit.daily_cap`). |
| `maxConsecutiveFailures` | Circuit breaker threshold of trailing `failed` terminal runs (ignoring `noop`). Tripping records `limit.circuit_breaker`, pauses the factory (`FACTORY_PAUSED`), and surfaces the configured async `escalation` target. |
| `cooldownSeconds` | Minimum seconds between consecutive run starts (`limit.cooldown`). |

### Host loop contract (`agent-workflow loop`)

Because the runner never calls an LLM directly, `agent-workflow loop <workflow>`
acts as the deterministic factory dispatcher: it evaluates `limits` and
`concurrency`, prepares `workspace`, starts the next run, advances code steps,
and emits one of:
- `RUN_LLM_STEP` / `NEEDS_INPUT` — hand off to the host agent/human, then call `loop` again
- `FACTORY_IDLE` — queue returned `noop` (empty)
- `FACTORY_PAUSED` — circuit breaker tripped (escalate via configured async channel)
- `FACTORY_LIMIT` — daily cap or cooldown active
- `FACTORY_BUSY` — concurrency cap active

---

## 4. Traces, Artifacts, and Export (Reference Model)

Runners separate bulky step **artifacts** from structured **traces**:

- **Artifacts** (collected inputs, drafts, delivery payloads) live per run under
  `workflows/.runs/<runId>/` alongside `manifest.json`.
- **Traces** record queryable execution history in a database (local SQLite at
  `workflows/.runs/traces.sqlite` by default, or a remote SQLite/Postgres store filled by
  [remote trace export](#remote-trace-export)) with four entities:
  1. **`runs`:** `run_id`, `workflow`, `status`, `dry_run`, `trigger`
     (`manual`, `schedule`, `event`, or `queue`), optional `runner` and
     `git_sha`, `started_at`, `updated_at`, `ended_at`, `duration_ms`, and
     `error`.
  2. **`step_attempts`:** one row per execution attempt (`run_id`, `step_id`,
     `kind`, `attempt`, `status`, `started_at`, `ended_at`, `duration_ms`,
     `summary`, `artifact_path`, plus optional `model`, `input_chars`,
     `output_chars`, `estimated_tokens`, `input_tokens`, `output_tokens`,
     `cost_usd`), preserving retries.
  3. **`events`:** append-only per-run timeline (`run_id`, `step_id`,
     `event_type`, `timestamp`, `detail_json`) capturing lifecycle transitions,
     `gate.failed` / `gate.passed`, `step.needs_input` / `escalation.sent`,
     `human.input`, `run.noop`, and `workspace.created` / `workspace.kept` /
     `workspace.cleaned`.
  4. **`factory_events` (Draft 0.2):** workflow-level guardrail events
     (`workflow`, `event_type`, `timestamp`, `detail_json`) recording
     `limit.daily_cap`, `limit.cooldown`, `limit.circuit_breaker`,
     `concurrency.skipped`, and `concurrency.queued` even when no run starts.
- **Runner ownership & privacy:** Local `workflows/.runs/` is owned by the runner—agents
  must not create ad-hoc directories inside it. Keep trace stores and run
  artifact folders private whenever steps process personal or confidential data.

### Remote trace export

To keep run history in a shared place across machines or ephemeral sandboxes, a
host may configure a **trace webhook** to receive each run's **trace document**:

- **Trace document:** One JSON object per run (`trace_version`, `project`,
  `run`, `step_attempts`, `events`) defined by
  [trace.schema.json](./trace.schema.json). `project` names the repository or
  routine so one store can hold traces from many runners.
- **Complete snapshots:** Every document holds the whole run so far, never a
  delta. Receivers must replace earlier data for the same `run_id` so retries
  never create duplicates.
- **When to send:** Send on every control handoff—`prompt` step handoff, failed
  gate, `needs_input` pause, failed step, `noop`, and run completion—so mid-run
  failures still leave their last known state behind.
- **Best effort & no artifacts:** Export failures must not change the run
  outcome (retry briefly, then warn). Documents carry trace data only;
  `artifact_path` is a reference relative to `workflows/.runs/` (or configured `runsDir`).
- **Credentials & reference receiver:** The webhook URL may live in repository
  config; the bearer token stays in host secrets (referenced by env var name)
  and must use HTTPS in production. `agent-workflow serve` is the minimal
  reference receiver and viewer.

---

## 5. Recommended Host Patterns (Informative)

These patterns are not required for format compliance, but represent the
recommended way to operate Agent Workflow repositories:

- **Zero-token triggers & deterministic steps:** Prefer webhooks or code checks
  that exit with zero LLM tokens when nothing is due or new. Keep mechanical
  work (fetching, filtering, formatting, validation, delivery) in `run` steps;
  save `prompt` steps for judgment.
- **Single-routine dispatcher:** Run one recurring heartbeat routine per
  repository (for example, hourly). On each tick, evaluate every `workflow.yaml`
  (e.g. `agent-workflow due`) and start only workflows due by their `schedule`
  cron (in `timezone`) or `event` triggers with `mode: poll`.
- **Repository as single source of truth:** Host trigger and dispatcher scripts
  should read workflow definitions, schedules, and target config from the
  repository at runtime instead of hardcoding them in host routines.
- **Portable, disposable runners:** Design workflows so a fresh run works on any
  machine or sandbox with no prior local disk history. Derive due checks,
  watermarks, and deduplication from external systems of record (Slack, GitHub,
  Notion, email) rather than local state files.

---

## Relationship to Open Factory

[Open Factory](https://github.com/warpdotdev/open-factory-spec) describes
factories, workers, and Blueprints. A factory worker could run an Agent Workflow
repository as one task, provided it understands this format. Draft 0.2 makes no
interoperability claim.
