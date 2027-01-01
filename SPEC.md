# Agent Workflow Specification (Draft 0.1)

This is the format part of [Agent Workflow](./README.md). Draft 0.1 defines a
portable, agent-agnostic workflow format where **code** handles explicit rules
and operations, and **prompts** handle judgment. The `agent-workflow` CLI in
this repository is the reference runner.

[workflow.schema.json](./workflow.schema.json) validates a parsed YAML document.
Unique step IDs and file references require separate checks.

---

## 1. Workflow Format (Core)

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

Resolve `run`, `prompt`, and `gate` paths relative to the workflow file.
Artifacts are JSON by default for structured handoffs and gates; non-JSON files
(such as Markdown or HTML) are allowed when no JSON field checks apply. Steps
may also read earlier artifacts produced in the same run, though declaring them
in `input` is recommended.

Hosts and workflows may add extension fields; authors should document any
extension required for execution.

---

## 2. Triggers and Dispatch

Every automation is a **workflow**; how it starts is its **trigger**. Every run
records its active trigger mode so steps and hosts know whether a human is
actively watching:

- `manual`: Started interactively by a human (chat or terminal).
- `schedule`: Started automatically by a host scheduler on a clock/cron cadence,
  with no human assumed to be watching.
- `event`: Started automatically in response to an external event (email,
  webhook, message), with no human assumed to be watching. Event triggers
  support an optional `mode`:
  - `mode: push` (default): Started by a host webhook or push hook. The host
    seeds the event payload into the run as an initial input artifact
    (defaulting to the first step's declared `input`, or `event.json`).
  - `mode: poll`: Checked on the dispatcher heartbeat when push webhooks are
    unavailable or blocked. The workflow's first step checks the external source
    for new items.

### Zero-token dispatch and ephemeral runners

- **Zero-token triggers & deterministic steps:** Prefer webhooks or code checks
  that exit with zero LLM tokens when nothing is due or new. Keep mechanical
  work (fetching, filtering, formatting, validation, delivery) in `run` steps;
  save `prompt` steps for judgment.
- **Single-routine dispatcher:** The default host pattern is one recurring
  heartbeat routine per repository (for example, hourly). On each tick, the
  runner evaluates every `workflow.yaml` (e.g. `agent-workflow due`) and starts
  only workflows due by their `schedule` cron (in `timezone`) or `event`
  triggers with `mode: poll`.
- **Repository as source of truth:** Host trigger and dispatcher scripts should
  read workflow definitions, schedules, and target config from the repository at
  runtime rather than hardcoding them in host routines.
- **Ephemeral runner & externalized state:** Any run must work cleanly from a
  brand-new chat, agent, or sandbox with zero local disk history. Local `runs/`
  files are scratch space for the active run only; due checks, watermarks, and
  deduplication must derive from external systems of record (Slack, GitHub,
  Notion, email, etc.).

---

## 3. Execution, Gates, and Lifecycle (Core)

- **Fresh context:** Each run starts with fresh context rather than relying on
  prior chat history, gathering inputs through its declared steps and artifacts.
- **Preflight:** If a required file, tool, or connection is unavailable, report
  the affected step and missing requirement before running dependent steps.
- **Run states:** A run moves through a small state machine:
  - `running` → executing deterministic steps
  - `waiting_for_llm` → paused for a `prompt` step to produce its declared `output`
  - `needs_input` → paused waiting for a human escalation response
  - `done` | `noop` | `failed` → terminal states
- **Silent `noop` outcome:** When a triggered run checks its external sources
  and finds nothing new or nothing clearing the configured bar, the step or run
  exits cleanly as `noop`, recording a trace without notifying the user.
- **Gates and retries:** After a step produces its output, the host runs its
  deterministic gates (`required`, `gates`, `gate`).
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

## 4. Escalations

A step may pause a run (`needs_input`) to request human judgment, approval, or
missing input instead of guessing. The host must stop before running dependent
steps.

Escalations are channel-agnostic (chat, email, issue tracker, web UI, CLI),
with four requirements:

1. **Trigger-aware routing:** Resolve targets in order
   `step > workflow > host config`, optionally keyed by trigger mode (`manual`,
   `schedule`, `event`, or `default`). A `manual` run may escalate inline; a
   `schedule` or `event` run must route to an asynchronous channel where a human
   will actually be notified. If no channel is configured for the active trigger
   mode, confirm where escalations should go (or fail preflight) rather than
   silently leaving a file on disk.
2. **Flexible ownership:** Single-player workflows route to the owner;
   multiplayer workflows may route by person, role, or step.
3. **Reviewable and correlatable delivery:** Deliver the question, concise
   context (and options, recommendation, or review artifacts when helpful), how
   to respond, and a correlation reference (`run_id` / `step_id` or reply token)
   so asynchronous replies map back to the paused run.
4. **Delivery vs. resolution:** Raising an escalation (`step.needs_input`) is
   distinct from delivering it (`escalation.sent` with channel, recipient, and
   delivery reference). Once a response is recorded (`human.input`, including
   who decided when applicable), the run resumes from the paused step with the
   decision attached.

---

## 5. Traces, Artifacts, and Export (Reference Model)

Runners separate bulky per-run **artifacts** from structured **traces**:

- **Artifacts** live per run under `runs/<runId>/` alongside `manifest.json`.
- **Traces** live in a queryable database (local SQLite at `runs/traces.sqlite`
  by default, or a remote SQLite/Postgres store filled by remote trace export)
  with three entities:
  1. **`runs`:** `run_id`, `workflow`, `status`, `dry_run`, `trigger`
     (`manual`, `schedule`, or `event`), optional `runner` and `git_sha`,
     `started_at`, `updated_at`, `ended_at`, `duration_ms`, and `error`.
  2. **`step_attempts`:** one row per attempt (`run_id`, `step_id`, `kind`,
     `attempt`, `status`, `started_at`, `ended_at`, `duration_ms`, `summary`,
     `artifact_path`, plus optional `model`, `input_chars`, `output_chars`,
     `estimated_tokens`, `input_tokens`, `output_tokens`, `cost_usd`),
     preserving retries.
  3. **`events`:** append-only timeline (`run_id`, `step_id`, `event_type`,
     `timestamp`, `detail_json`) for lifecycle transitions, `gate.failed` /
     `gate.passed`, `step.needs_input` / `escalation.sent`, and `human.input`.
- **Runner ownership & privacy:** Local `runs/` is owned by the runner—agents
  must not create ad-hoc directories inside it. Keep trace stores and run
  artifact folders private whenever workflows process personal or confidential
  data.

### Remote trace export

Because ephemeral runners lose local disk when a sandbox ends, a host may
configure a **trace webhook** to receive each run's **trace document**:

- **Format:** One JSON object per run (`trace_version`, `project`, `run`,
  `step_attempts`, `events`) matching [trace.schema.json](./trace.schema.json).
  `project` identifies the repository or routine so one store can hold traces
  from many runners.
- **Complete snapshots:** Each document contains the whole run so far, never a
  delta. Receivers must replace earlier data for the same `run_id` so retries
  never create duplicates.
- **When to send:** Send on every control handoff—`prompt` handoff, failed gate,
  `needs_input` pause, failed step, and run completion—so mid-run failures still
  leave their last known state behind.
- **Best effort & no artifacts:** Export failures must not fail the run (retry
  briefly, then warn). Documents carry trace metadata only; `artifact_path` is a
  reference relative to `runs/`.
- **Credentials & reference receiver:** The webhook URL may live in repo config,
  while the bearer token stays in host secrets (referenced by env var name) and
  must use HTTPS in production. `agent-workflow serve` is the reference receiver
  and viewer.

---

## Relationship to Open Factory

[Open Factory](https://github.com/warpdotdev/open-factory-spec) describes
factories, workers, and Blueprints. A factory worker could run an Agent Workflow
repository as one task, provided it understands this format. Draft 0.1 makes no
interoperability claim.
