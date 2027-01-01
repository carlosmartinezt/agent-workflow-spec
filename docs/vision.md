# Agent Workflow: Vision

[Agent Workflow](../README.md) is an open, portable format for workflows that AI agents run and humans stay in command of, plus a reference runner. The repository holds the format ([SPEC.md](../SPEC.md)) and the runner (the `agent-workflow` CLI in `src/`).

The guiding idea is **human in command**: agents do the tasks, and humans make the decisions.

This page says why the project exists and what it should become. It describes the goal, not the current state. For what is built today, see [What exists today](#what-exists-today), the [roadmap](./roadmap.md), and the [current limitations](./limitations.md).

## Core Thesis

**Tasks are the unit for agents. Decisions and goals are the unit for humans.**

In knowledge work, a task is activity, not outcome. Counting tasks completed does not measure real impact. When AI agents make execution cheap, human work narrows down to three things that cannot be outsourced:

1. **Judgment:** Deciding what matters when values or tradeoffs collide.
2. **Accountability:** Owning the consequences of risk, spend, and commitments.
3. **Alignment:** Building trust with teammates, collaborators, and the people you serve.

### Where the Line Sits

- **Agents decide** when the goal is clear and measurable, the mistake is cheap or easy to undo, and the choice is about *how* to execute.
- **Humans decide** when values conflict, someone must own the outcome, or taste and direction are at stake.

Over time, that line moves as trust grows. The goal of this project is to give anyone using AI agents an open, portable way to run workflows and move that line safely.

## Who This Is For

- **One person** who already uses an AI agent with access to their tools, and wants recurring work handled in the background with interruptions only for real decisions.
- **A small team** that wants shared workflows where different people own different approvals, and everyone can see what the agents did.

It is not aimed at teams that need a workflow engine for high-volume production systems.

## What This Project Is

- **A workflow format.** A `workflow.yaml` with ordered steps. Code steps do mechanical work. Prompt steps do judgment. Triggers say when it runs. Escalations say when it stops for a human.
- **A reference runner.** A zero-dependency CLI that an agent calls to run code steps, check outputs with deterministic gates, pause for human input, and record traces. The runner never calls a model. The agent you already use does the judgment work.

### Non-Goals

- **Not an agent.** It does not call models or hold API keys.
- **Not a scheduler or daemon.** A host (cron, CI, or an agent platform) starts runs.
- **Not a connector library.** Access to email, chat, and other tools comes from the host.
- **Not a hosted product.** Everything lives in a repository the user owns.

### How This Differs From Other Tools

These tools are good at what they do, and this format can run on top of several of them. The difference is what each one treats as the main object.

| Tool type | Good at | What this project adds |
| --- | --- | --- |
| Cron and CI pipelines | Running code on a schedule or on push | Judgment steps, decision briefs for humans, and a per-step level of autonomy |
| Visual automation builders | Connecting apps without code | Workflows as plain files in the user's own repository that any agent can read, edit, and review in a pull request |
| Durable workflow engines | Reliable long-running execution at scale | Zero infrastructure, and a focus on where the human decides |
| Agent platform routines | Scheduling an agent inside one product | A format that is not tied to one agent host, model, or connector set |

## Principles

### 1. Plain language in, workflow code out

Creating a workflow should not start with boilerplate. A person describes what they want in plain language and points their agent at the specification. The agent writes the `workflow.yaml`, the code steps, the judgment prompts, and the escalation rules, then previews the result before it goes live. See the [authoring guide](../AUTHORING.md).

### 2. Code for rules, prompts for judgment

Mechanical work (fetching, filtering, formatting, validation, delivery) belongs in code steps. Prompt steps are for judgment only. Deterministic gates check every prompt step's output before the run moves on.

### 3. One format for one person or many

- **Single-player:** Background automations for one person that handle recurring work, respect explicit boundaries, and only interrupt when a real human decision is needed.
- **Multiplayer:** Shared workflows where several people trigger runs, add context, and own different approvals.

The same format should scale from one to the other without rewriting steps, gates, or traces.

### 4. Escalations are first-class

When an agent hits ambiguity, risk, or a required approval, it pauses instead of guessing.

- **Channel-agnostic:** An escalation is not tied to one app. It can go over email, chat, an issue tracker, an inbox, or a CLI prompt.
- **Trigger-aware:** A manual run can escalate inline, because a human is present. A scheduled or event-driven run must route to an asynchronous channel, because no one is watching.
- **Routed to the right person:** To the owner in single-player mode. To a person, role, or step owner in multiplayer mode.
- **Resumable and auditable:** The decision is recorded, and the run resumes from the paused step.

Every escalation should read like a **30-second decision brief**:

- **What changed:** One or two lines of context.
- **Options:** 2 to 3 concrete choices.
- **Recommendation:** What the agent suggests and why.
- **Proof:** Direct links to the underlying sources, records, or artifacts.

### 5. The trust dial

Autonomy grows in stages, per decision, not all at once:

1. **Ask first:** The workflow pauses at an escalation gate until a human approves or answers.
2. **Act and report:** The agent handles a class of low-risk decision and reports a short summary.
3. **Fully autonomous:** The agent runs silently, records its trace, and only escalates exceptions.

### 6. Traces outlive runners

You cannot safely turn up the trust dial if runs disappear into chat history. Every run starts with fresh context and records structured trace data (status, timings, retries, gate failures, escalations, tokens, and cost when available), separate from bulky step artifacts. Because runners are disposable, each run can be exported as a portable trace document to a shared store. That shared view is what makes the trust dial measurable: how often each workflow escalates, fails a gate, or retries, and what it costs.

### 7. Real outcomes are the eval

What people do after a run is free, high-signal evaluation data:

- **Approvals and edits:** Whether a human accepted a draft as-is, edited it, or rejected it.
- **Downstream corrections:** Manual edits, comments, or deleted records after a workflow writes to a system of record.
- **Engagement:** Replies, reactions, or follow-up actions on delivered messages.

Authors should be able to turn those outcomes into a small labeled dataset (`gold`, `neutral`, `miss`) and replay a prompt or step change against saved runs before shipping it.

### 8. Spend tokens only on judgment

Waking a model on a timer just to check whether work exists does not scale.

- **Zero-token triggers:** Prefer webhooks or code checks that exit with zero LLM tokens when nothing is due or new.
- **One heartbeat per repository:** A single recurring routine checks which workflows are due and starts only those.
- **Repository as the single source of truth:** Hosts read schedules, definitions, and config from the repository at runtime.
- **Ephemeral runners and silent exits:** A run must work from a brand-new sandbox with no local history, keep watermarks in external systems of record, and exit silently when there is nothing to do.

## What Exists Today

| Idea | Status |
| --- | --- |
| Workflow format with code and prompt steps | Built. Covered by [SPEC.md](../SPEC.md) and the schema. |
| Deterministic gates | Built in the runner. Covered by [SPEC.md](../SPEC.md) and the schema. |
| Triggers and the `due` dispatcher | Built. |
| Pause for human input and resume | Built for a runner that keeps its local disk. Not yet durable across ephemeral runners. |
| Trigger-aware escalation routing | Declared in config and passed to the agent. Delivery depends on the host. |
| 30-second decision brief | Guidance only. An escalation carries a free-text question. |
| Trust dial | Not built. No autonomy level exists in the format. |
| Traces, remote export, and viewer | Built. |
| Outcome labels and replay | Not built. |

## Open Questions

These need answers before the trust dial can be built:

- **What is a "class of decision"?** The format needs a way to name it so approvals can be counted.
- **What earns a promotion?** A streak of approvals alone is weak evidence, because people approve without reading. Reversibility and the cost of a mistake should count too.
- **Who promotes?** The agent can suggest it, but a human should decide.
- **What causes a demotion?** One bad autonomous action should be able to move a step back to "ask first".
- **What is the minimum decision record?** Who decided, what they chose, and what they saw at the time.
