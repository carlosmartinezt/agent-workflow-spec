# Agent Workflow Specification

Define routines in YAML and use your agent to run them. Code handles explicit rules and operations. Prompts handle judgment. A repository can hold multiple workflows.

Start with [Draft 0.1](./SPEC.md), the [vision](./docs/vision.md), the [authoring guide](./AUTHORING.md), and the [morning brief example](./examples/home/README.md).

## Optional Node CLI

The included CLI supports the draft format and additional features, including TypeScript workflow definitions, gates, and saved runs. It requires Node 22.18 or later.

## Install in any project

```bash
npm install github:carlosmartinezt/agent-workflow
```

Optional: scaffold the minimal runner files (`AGENTS.md`, `workflows/`, and `.gitignore`, never overwriting existing files):

```bash
npx agent-workflow init
```

## Recommended client structure

Each workflow owns its own folder (`workflows/<name>/workflow.yaml` or `workflow.ts`), with its steps and prompts right next to it. Single-file workflows (`workflows/<name>.yaml` or `.ts`) also work.

```text
my-project/
├── AGENTS.md                  # 15-line universal agent loop
├── config.json                # Optional config + allowed/protected git scopes
└── workflows/
    ├── routine/
    │   ├── workflow.yaml      # Steps with `run:` are code; steps with `prompt:` are LLM
    │   ├── steps/
    │   │   └── prepare.ts
    │   └── prompts/
    │       └── analyze.md
    └── factory/
        ├── workflow.yaml
        └── prompts/
            ├── triage.md
            └── implement.md
```

### YAML workflow format

`workflow.yaml` lets you declare steps and deterministic gates without TypeScript boilerplate:

```yaml
name: morning-brief
description: Daily morning brief
steps:
  - id: prepare
    run: ./steps/prepare.ts#prepare
    output: context.json
    required: [date, sources]
  - id: collect
    prompt: ./prompts/collect.md
    input: context.json
    output: raw-brief.json
    required: [calendar, gmail, sourceStatus]
    gates:
      - arrays: [calendar, gmail]
      - mapValuesIn:
          field: sourceStatus
          keysFrom: context.json#sources
          allowed: [ok, empty, error]
```

Supported declarative gates: `nonEmpty`, `arrays`, `maxLength`, `maxChars`, `fileExists`, `mapValuesIn`, `gitScope`, and `command`. Custom TypeScript gates remain supported via `gate: ./steps/file.ts#fn`.

## CLI commands

| Command | What it does |
|---|---|
| `npx agent-workflow init [dir]` | Scaffolds minimal `AGENTS.md`, empty `workflows/`, and `.gitignore` (never overwrites existing files). |
| `npx agent-workflow doctor` | Fast preflight check (Node >=22.18, config, git, prompt files) before spending tokens. |
| `npx agent-workflow list` | Prints loaded workflows and their step chains (`code` vs `llm`). |
| `npx agent-workflow start [name] [--dry] [--trigger <manual\|scheduled\|event>]` | Creates `runs/<runId>/manifest.json` and runs deterministic steps until the first LLM step or completion. |
| `npx agent-workflow gate <stepId> <runId>` | Verifies an LLM step's output artifact and custom gates deterministically, then advances the run. |
| `npx agent-workflow answer <runId> <answerFile>` | Records a human response from a UTF-8 text file. |
| `npx agent-workflow next <runId>` | Resumes an interrupted run or one with a recorded answer. |
| `npx agent-workflow status [runId]` | Inspects run manifests on disk. |
| `npx agent-workflow runs [--workflow <name>] [--limit <n>] [--json]` | Lists recorded runs, statuses, durations, and errors from `runs/traces.sqlite`. |
| `npx agent-workflow trace <runId> [--json]` | Prints step attempts, durations, retries, and lifecycle events for a run. |

## Human input and retries

A code step can return `status: "needs_input"` with a question in `nextAction`. A model step can write `status: "needs_input"` and `question` in its output, alongside any fields required by its gate. The host relays the question and stops. When the user replies, record their answer from a text file, then resume the same run with `next`.

The run manifest stores the question and answer. The paused step runs again with the response in `ctx.humanInput` for code or `humanInput` in the CLI handoff for the model. The step still decides how to proceed and must pass its regular checks. Keep run storage private when responses or artifacts contain personal data.

Workflows and `config.json` can declare an `escalation` target per trigger mode (`manual`, `scheduled`, `event`) so interactive runs can escalate inline in chat while scheduled routines route to an asynchronous channel such as email or Slack. Pass `--trigger scheduled` (or set `AGENT_WORKFLOW_TRIGGER=scheduled`) for routine runs; `ctx.trigger` and `ctx.escalation` are exposed to steps and included in `NEEDS_INPUT` handoffs.

An interrupted code step can run again. For actions like sending an email, use a stable operation key with a service that supports idempotency. For a daily email, use the edition date so the key stays the same even if a fresh run is started. For ambiguous delivery failures without provider idempotency, reconcile the delivery before retrying. Code handlers must honor `ctx.dryRun` before making external changes.

## Run traces

Every run stores bulky step artifacts in `runs/<runId>/` and records structured execution history (runs, step attempts, durations, retries, gate failures, escalations, and errors) in a local SQLite database at `runs/traces.sqlite` using Node 22's built-in `node:sqlite`.

Configure `traceStore` in `config.json` to move or disable the database (`{ "path": "..." }` or `false`), and optionally set `AGENT_WORKFLOW_RUNNER` (for example `chatgpt` or `ci`) to record which runner executed each run.

## Built-in deterministic gates

Import helpers directly from `"agent-workflow"`:

- `defineWorkflow(def)` — typed workflow definition (steps with `run(ctx)` run as code; steps with `prompt` run as LLM)
- `checkJsonFields(filePath, requiredFields)` — verifies artifact exists, parses, and has required keys
- `checkGitScope(allowed, protectedPaths, baseRef)` — blocks edits to protected files or out-of-scope paths
- `checkCommand(name, cmd, args, expectedExitCodes)` — runs real tests or smoke checks as evidence
- `combineGates(checks)` — aggregates checks into a single `GateResult`
