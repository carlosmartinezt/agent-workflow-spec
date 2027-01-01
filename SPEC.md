# Agent Workflow Specification (Draft 0.1)

This is the format part of [Agent Workflow](./README.md). Draft 0.1 defines how
an agent finds and runs workflows in a repository, where **code** handles
explicit rules and operations and **prompts** handle judgment. The
`agent-workflow` CLI in this repository is the reference runner.

[workflow.schema.json](./workflow.schema.json) validates a parsed YAML document.
Unique step IDs and file references require separate checks.

The specification is split into four parts so hosts and runners know what is
required vs. recommended:

1. **Core Format & Execution (Required)** — `workflow.yaml`, steps, triggers, and run lifecycle.
2. **Escalations (Required when a workflow can pause)** — trigger-aware routing, correlation, and resume.
3. **Traces, Artifacts, and Export (Reference Model)** — structured run history and webhook export.
4. **Recommended Host Patterns (Informative)** — zero-token dispatch, single-routine heartbeat, and externalized state.

---

## 1. Core Format & Execution (Required)

### Workflow files

A repository may contain several workflows in `workflows/`:

- **Folder layout (recommended):** `workflows/<name>/workflow.yaml` (with sibling code and prompt files)
- **Single-file layout:** `workflows/<name>.yaml` (`.yml` is also accepted)

A workflow file is a YAML mapping:

| Field | Required | Meaning |
| --- | --- | --- |
| `name` | Yes | Identifier matching `^[a-z0-9][a-z0-9_-]*$` (matches folder/file name). |
| `steps` | Yes | Non-empty ordered list of steps. |
| `description` | No | Short human-readable summary. |
| `triggers` | No | Supported trigger declarations (`manual`, `schedule`, `event`). |
| `escalation` | No | Default escalation target, optionally keyed by trigger mode. |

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
  and finds nothing new or nothing clearing the configured bar, the step or run
  exits cleanly as `noop`, recording a trace without notifying the user.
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
   `schedule`, `event`, or `default`). A `manual` run may escalate inline; a
   `schedule` or `event` run must route to an asynchronous channel where the
   intended human will actually be notified. If no channel is configured for the
   active trigger mode, confirm where escalations should go (or fail preflight)
   rather than silently leaving a file on disk.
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

## 3. Traces, Artifacts, and Export (Reference Model)

Runners separate bulky step **artifacts** from structured **traces**:

- **Artifacts** (collected inputs, drafts, delivery payloads) live per run under
  `runs/<runId>/` alongside `manifest.json`.
- **Traces** record queryable execution history in a database (local SQLite at
  `runs/traces.sqlite` by default, or a remote SQLite/Postgres store filled by
  [remote trace export](#remote-trace-export)) with three entities:
  1. **`runs`:** `run_id`, `workflow`, `status`, `dry_run`, `trigger`
     (`manual`, `schedule`, or `event`), optional `runner` and `git_sha`,
     `started_at`, `updated_at`, `ended_at`, `duration_ms`, and `error`.
  2. **`step_attempts`:** one row per execution attempt (`run_id`, `step_id`,
     `kind`, `attempt`, `status`, `started_at`, `ended_at`, `duration_ms`,
     `summary`, `artifact_path`, plus optional `model`, `input_chars`,
     `output_chars`, `estimated_tokens`, `input_tokens`, `output_tokens`,
     `cost_usd`), preserving retries.
  3. **`events`:** append-only timeline (`run_id`, `step_id`, `event_type`,
     `timestamp`, `detail_json`) capturing lifecycle transitions, `gate.failed`
     and `gate.passed` checks, escalations (`step.needs_input`,
     `escalation.sent`), and human responses (`human.input`).
- **Runner ownership & privacy:** Local `runs/` is owned by the runner—agents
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
  gate, `needs_input` pause, failed step, and run completion—so mid-run failures
  still leave their last known state behind.
- **Best effort & no artifacts:** Export failures must not change the run
  outcome (retry briefly, then warn). Documents carry trace data only;
  `artifact_path` is a reference relative to `runs/`.
- **Credentials & reference receiver:** The webhook URL may live in repository
  config; the bearer token stays in host secrets (referenced by env var name)
  and must use HTTPS in production. `agent-workflow serve` is the minimal
  reference receiver and viewer.

---

## 4. Recommended Host Patterns (Informative)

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
repository as one task, provided it understands this format. Draft 0.1 makes no
interoperability claim.
