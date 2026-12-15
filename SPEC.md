# Agent Workflow Specification

This is the format part of [Agent Workflow](./README.md). Draft 0.1 defines how
an agent finds and follows workflows in a repository. The `agent-workflow` CLI
in this repository is the reference runner for it.
The [JSON Schema](./workflow.schema.json) checks the structure of a parsed YAML document. Directory names, unique step IDs, and file references require separate checks.

## Workflow files

A repository may contain several workflows. Each lives at
`workflows/<name>/workflow.yaml`. The file contains a YAML mapping with a
`name` matching its directory and a nonempty `steps` sequence. Each step has
an `id` unique within the workflow and exactly one of the following fields.

| Field | Meaning |
| --- | --- |
| `run` | Path to code that performs an operation or applies an explicit rule. A suffix such as `#prepare` names an entry point. |
| `prompt` | Path to instructions for a judgment such as selecting, interpreting, or summarizing material. |

Resolve code and prompt paths relative to the workflow file. Execute steps in
listed order. A step may declare an `output` artifact name. A later step may
declare that name as its `input` to receive the result from the same run.
The author documents the expected content where it is produced and consumed.

## Running a workflow

The host executes code using the language and calling convention documented
by the workflow. Each run should start with fresh context rather than relying
on prior chat history, gathering the inputs it needs through its declared
steps and artifacts. For a prompt step the host supplies the declared input,
follows the instructions, and stores the result as the declared output. If a
required file, tool, or connection is unavailable, report the affected step
and missing requirement before executing steps that depend on it.

### Triggers

Every automation is a **workflow**; how it starts is its **trigger**. A
workflow may declare `triggers` (or accept any trigger supported by its host),
and every **run** records its active trigger mode so steps and hosts know
whether a human is actively present:

- `manual`: Started interactively by a human (for example in a chat session or
  terminal).
- `schedule` (run trigger `scheduled`): Started automatically by a host
  scheduler on a clock or cron schedule, with no human assumed to be watching.
- `event`: Started automatically in response to an external event (such as an
  incoming email, webhook, or message), with no human assumed to be watching.
  Event triggers support an optional `mode`:
  - `mode: push` (default): Started by a host webhook or push hook. When a push
    event trigger fires, the host passes the event payload into the new run as
    an initial input artifact (such as `event.json`) so the first step can read
    it like any other artifact.
  - `mode: poll`: Checked on the dispatcher heartbeat when push webhooks are
    unavailable or blocked by admin controls. The workflow's first step checks
    the external source for new items.

Hosts and workflows choose their own schedules, connectors, storage,
approval mechanisms, and delivery behavior. Additional fields may describe
these features. Authors should document any extension required for execution.

### Zero-token triggers and deterministic steps

- **Zero-token triggers:** Prefer webhooks or code checks that exit with zero
  LLM tokens when nothing is due or new. Wake an LLM only when real work is
  confirmed.
- **Deterministic steps:** Keep mechanical work (fetching, filtering,
  formatting, validation, delivery) in `run` steps. Save `prompt` steps for
  judgment.

### Single-routine dispatcher

The default host pattern is one recurring heartbeat routine per repository (for
example, hourly). On each tick, the runner evaluates every `workflow.yaml` in
the repository (for example with `agent-workflow due`) and starts only the
workflows that are due by their `schedule` cron (in the trigger's `timezone`)
or that declare an `event` trigger with `mode: poll`. This keeps scheduling
declarative inside `workflow.yaml` without maintaining a separate host job per
workflow.

### Repository as single source of truth

Host trigger and dispatcher scripts should read workflow definitions, schedules,
and target config from the workflow repository at runtime instead of hardcoding
them in host routines. Updating the repository should update trigger behavior
without editing the host.

### Ephemeral runner and externalized state

The agent runner is ephemeral and disposable. Any run must work cleanly from a
brand-new chat, agent, or sandbox with zero local disk history.

- Local `runs/` files are scratch space for the active run only. To keep run
  history after the runner is gone, a host configures
  [remote trace export](#remote-trace-export). Correctness must never depend on
  it.
- Due checks, watermarks, and deduplication must derive from external systems
  of record (such as Slack history, GitHub issues or pull requests, Notion
  pages, or sent email) rather than local state files.

### Silent no-op outcome

`noop` (silent exit) is a first-class step and run outcome. When a triggered
run checks its external sources and finds nothing new or nothing clearing the
configured bar, the step or run exits cleanly as `noop`. The runner records a
clean trace for the run and does not notify or interrupt the user.

## Escalations

A step may pause a run to request human judgment, approval, or missing input
rather than guessing. When a step escalates (for example by returning
`needs_input`), the host stops before executing dependent steps.

Escalations are channel-agnostic—a host may deliver them through email, chat,
an issue tracker, a web UI, or an interactive CLI—but the escalation target
must be explicit and agreed upon:

- **Configured channel by trigger mode:** A workflow that can escalate (or its
  host configuration) should declare the escalation `channel` and recipient or
  routing target, and may specify different targets for `manual` runs versus
  `scheduled` or `event` runs. A `manual` run may escalate inline in the active
  chat or CLI session; a `scheduled` or `event` run must route to an
  asynchronous channel (such as email, chat, or an issue tracker) where the
  intended human will actually be notified. If no escalation channel is
  configured for the active trigger mode, the host must confirm where
  escalations should go (or fail preflight) rather than silently leaving a
  local file on disk.
- **Routing:** In single-player workflows, escalations route to the workflow
  owner. In multiplayer workflows, a step or host may route an escalation to
  any designated human (by person, role, or step ownership).
- **Reviewable delivery:** The escalation must deliver the question, context,
  and any review artifact (such as a rendered preview) in a form the recipient
  can actually inspect on that channel, along with how to respond.
- **Delivery and resolution:** Raising an escalation (`step.needs_input`) is
  distinct from delivering it to the agreed channel (`escalation.sent` with
  channel, recipient, and delivery reference). Once the human responds
  (`human.input`, including who decided when applicable), the run resumes from
  the paused step with the decision attached.

## Run traces and artifacts

Runners separate bulky step **artifacts** from structured **traces**:

- **Artifacts** (such as collected inputs, drafts, or delivery payloads) live
  per run under `runs/<runId>/` alongside the run's `manifest.json`.
- **Traces** record queryable execution history across runs in a database.
  The default local store is a SQLite database at `runs/traces.sqlite`
  (gitignored with `runs/`). Hosts running across multiple machines or cloud
  runners may keep a remote copy in a database (such as hosted SQLite or
  Postgres) using the same relational model, filled by
  [remote trace export](#remote-trace-export).
- **Runner ownership:** `runs/` is owned by the runner. Agents must not create
  ad-hoc directories inside `runs/`. Throwaway development previews or scratch
  experiments belong in temporary storage outside `runs/`, and verified
  workflow executions must go through the runner so every run has a manifest
  and trace.

A trace store records three entities:

1. **Runs (`runs`):** `run_id`, `workflow`, `status`, `dry_run`, `trigger`
   (`manual`, `scheduled`, or `event`), optional `runner` and `git_sha`,
   `started_at`, `updated_at`, `ended_at`, `duration_ms`, and `error`.
2. **Step attempts (`step_attempts`):** one row per execution attempt of a step
   (`run_id`, `step_id`, `kind`, `attempt`, `status`, `started_at`, `ended_at`,
   `duration_ms`, `summary`, `artifact_path`, plus optional usage/cost fields:
   `model`, `input_chars`, `output_chars`, `estimated_tokens`, `input_tokens`,
   `output_tokens`, `cost_usd`), preserving retries instead of overwriting
   prior attempts.
3. **Events (`events`):** an append-only timeline (`run_id`, `step_id`,
   `event_type`, `timestamp`, `detail_json`) capturing lifecycle transitions,
   `gate.failed` and `gate.passed` checks, escalations (`step.needs_input`
   and `escalation.sent`), and recorded human responses (`human.input`).

Keep trace databases and run artifact folders private whenever steps process
personal or confidential data.

### Remote trace export

An ephemeral runner loses its local trace store when the sandbox ends. To keep
run history in a shared place (a dashboard, a team database, or a hosted
SQLite or Postgres store), a host may configure a **trace webhook**. The
runner then sends each run's trace there as a **trace document**.

- **Trace document:** One JSON object per run with `trace_version`, `project`,
  `run`, `step_attempts`, and `events`. Fields use the trace store names above.
  Each event carries `detail` as a JSON value (stored as `detail_json`). The
  [trace JSON Schema](./trace.schema.json) defines the format. `project` names
  the repository or routine that produced the run, so one store can hold traces
  from many runners.
- **Complete snapshots:** Every document holds the whole run so far, never a
  delta. Receivers must replace earlier data for the same `run_id`, so a resend
  or retry never creates duplicates.
- **When to send:** The runner sends a document each time it hands control back
  to the agent or host: at a `prompt` step handoff, a failed gate, a
  `needs_input` pause, a failed step, and when the run is `done`. A run that
  disappears mid-step therefore still leaves its last known state behind.
- **Best effort:** A failed export must not change the run outcome. The runner
  may retry briefly, then reports a warning. The host can resend later from the
  local store while it still exists.
- **Not artifacts:** Documents carry trace data only. `artifact_path` is a
  reference relative to `runs/`; artifacts stay with the runner unless a host
  archives them separately.
- **Credentials:** The webhook URL may live in repository config. The bearer
  token stays in the host as a secret and is referenced by environment
  variable name, never committed. Send documents over HTTPS, and only to a
  private store when steps process personal or confidential data, since
  summaries, errors, and event details can contain it.
- **Reference receiver:** `agent-workflow serve` is a minimal receiver and
  viewer that follows these rules. Any store that follows them works.

## Relationship to Open Factory

[Open Factory](https://github.com/warpdotdev/open-factory-spec) describes factories,
workers, and Blueprints. A factory worker could run an Agent Workflow repository
as one task. That integration requires a worker that understands this format.
Draft 0.1 makes no interoperability claim.
