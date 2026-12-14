# Human-in-Command: Vision

## Core Thesis

**Tasks are the unit for agents. Decisions and goals are the unit for humans.**

In knowledge work, a task is activity, not outcome. Counting tasks completed does not measure real impact. When AI agents make execution cheap, human work narrows down to three things that cannot be outsourced:

1. **Judgment:** Deciding what matters when values or tradeoffs collide.
2. **Accountability:** Owning the consequences of risk, spend, and commitments.
3. **Alignment:** Building trust with teammates, collaborators, and the people you serve.

### Where the Line Sits

- **Agents decide** when the goal is clear and measurable, the mistake is cheap or easy to undo, and the choice is about *how* to execute.
- **Humans decide** when values conflict, someone must own the outcome, or taste and direction are at stake.

Over time, that line moves as trust grows. The goal of `agent-workflow-spec` is to give anyone using AI agents an open, portable way to run workflows and move that line safely.

---

## Authoring: Plain Language to Workflow Code

Creating a workflow should not start with hand-writing boilerplate or copying a rigid template. A person should only need to describe what they want to achieve in plain human language and point their AI agent to the specification. The agent translates that intent into a clean `workflow.yaml`, deterministic code steps, focused judgment prompts, and explicit escalation rules—then previews it before going live.

---

## Single-Player and Multiplayer

Workflows built on this spec support two operating modes:

1. **Single-player:** Background automations for one person that handle recurring work, respect explicit boundaries, and only interrupt when a real human decision is needed.
2. **Multiplayer:** Shared workflows for teams or groups where multiple people participate, trigger runs, contribute context, and own different approvals or decisions.

The same workflow format should scale cleanly from a solo setup to a shared multi-person workflow without rewriting how steps, gates, or traces work.

---

## Escalations

Escalations are a first-class concept in the workflow specification. When an agent hits ambiguity, risk, or a required approval, it pauses cleanly instead of guessing.

- **Channel-agnostic:** An escalation is not tied to any single app. Depending on the host and user preference, it can be delivered over email, chat, an issue tracker, a dedicated inbox, or a CLI prompt.
- **Trigger-aware:** Workflows distinguish between **manual** runs (where a human is actively present and escalations can happen inline in the chat or terminal) and **scheduled or event-driven** routines (where no one is watching the runner, so escalations must route to an asynchronous channel).
- **Flexible routing:** In single-player mode, escalations go to the workflow owner. In multiplayer mode, an escalation can route to any designated human—by person, role, or step ownership—so the right decision-maker answers without creating a bottleneck.
- **Resumable and auditable:** Once a human responds, the decision is recorded and the workflow resumes from the paused step rather than starting over.

Every escalation should read like a **30-second decision brief**:
- **What changed:** One or two lines of context.
- **Options:** 2 to 3 concrete choices.
- **Recommendation:** What the agent suggests and why.
- **Proof:** Direct links to the underlying sources, records, or artifacts.

---

## The Trust Dial

Autonomy grows in stages rather than all at once:

1. **Ask first:** The workflow pauses at a deterministic escalation gate (`needs_input`) until a human explicitly approves or answers.
2. **Act and report:** After the same class of low-risk decision is repeatedly approved, the agent handles it and reports a concise summary.
3. **Fully autonomous:** The agent runs silently, records its trace, and only escalates exceptions.

---

## Traces and Observability

You cannot safely turn up the trust dial if runs disappear into chat history. Every run should start with **fresh context**—gathering its own inputs through steps rather than relying on earlier chat messages—and record structured trace data (status, step timings, durations, retries, gate failures, escalations, token estimates, and exact model/cost data when available) in a queryable database, separate from bulky step artifacts.

Whether a workflow is triggered locally, on a schedule, or by a hosted agent with managed connectors, traces give humans a reliable place to audit what happened, keep usage costs under control, and spot regressions.

---

## Outcome-Driven Evals

Running a workflow is only half the loop. Real human behavior after a run is free, high-signal evaluation data:

- **Approvals and edits:** Whether a human accepted a draft as-is, edited it before delivery, or rejected it.
- **Downstream corrections:** Manual edits, comments, or deleted records after a workflow writes to a system of record.
- **Engagement:** Replies, reactions, or follow-up actions on delivered messages or summaries.

Because every run stores its inputs and outputs as artifacts alongside its trace, authors can turn those outcomes into a small labeled dataset (`gold`, `neutral`, `miss`) and replay prompt or step changes against saved runs before shipping a pull request. That closes the feedback loop: every prompt tweak or rule change can be checked to confirm it fixes `miss` cases without regressing `gold` cases.

---

## Agent-Agnostic Execution and Zero-Token Dispatch

A workflow repository should work with **any** AI agent that has access to the user's tools and connections. Pointing an agent at the repository should be enough for it to understand the workflows, infer whether a run is manual, scheduled, or event-driven, and execute—or schedule—them without hand-written boilerplate.

At the same time, **waking an LLM on a frequent timer just to check whether work exists does not scale**:

- **Zero-token triggers and low-token execution (sustainable model):** Prefer native event webhooks (such as GitHub PR or issue webhooks) or deterministic pre-check scripts that inspect external state (schedules, new human messages, PR comments) and exit silently with **zero LLM tokens** when nothing is due or new. Wake an LLM agent turn only when deterministic checks confirm real work, and push mechanical work (due checks, bot and noise filtering, API fetches, deduplication, formatting, validation gates, and delivery) into code steps so LLM tokens are spent strictly on judgment, synthesis, and triage.
- **Single-routine heartbeat dispatcher (default pattern):** Run one recurring heartbeat routine per repository (for example, hourly). On each tick, evaluate every `workflow.yaml` with `agent-workflow due` and start only workflows due by schedule or a `mode: poll` event trigger (used when push webhooks are unavailable or blocked by admin controls).
- **Workflow repo as single source of truth:** Deterministic trigger and dispatcher scripts in the host runtime must read workflow definitions, schedules, and target config (such as channel lists or recipients) from the workflow repository at runtime rather than hardcoding business config in host platform routines. Updating the repo automatically updates trigger behavior without editing host routines.
- **Ephemeral runners and silent `noop` exits:** Runners are disposable and must work from a brand-new chat or sandbox with zero local disk history. Local `runs/` files are scratch space only; watermarks and deduplication live in external systems of record (Slack, GitHub, Notion, email). When a triggered run finds nothing new or nothing clearing the bar, it exits cleanly as a silent `noop` without interrupting the user.

---

## Roadmap

### Phase 1: Prove the Single-Player Loop
- Run recurring single-player workflows with deterministic code gates, structured traces, and a clean escalation path (email, chat, or CLI) using the 30-second brief.
- Exercise the trust dial on one high-frequency loop before expanding to more workflows.

### Phase 2: Expand to Multiplayer and Higher Autonomy
- Route escalations to different humans in shared workflows and record who decided what and why.
- Let teammates contribute context, review outputs, and approve high-impact actions with minimal friction.
- Graduate repeated low-risk decisions from "ask first" to "act and report."

### Phase 3: Measure Outcomes and Standardize
- Track what actually matters instead of raw task counts:
  - Share of routine work handled autonomously vs. escalated.
  - Time spent gathering context before making a decision.
  - Gate pass rates, retry rates, and real outcomes delivered.
- Keep the specification open and runner-agnostic so workflows remain portable across any agent host, model, and connector ecosystem.

---

## Current Limitations and Future Directions

Draft 0.1 intentionally optimizes for simplicity and zero external infrastructure. As adoption grows from single-machine loops to multiplayer setups, several known limitations point to future improvements:

- **Local-first trace storage:** Traces currently default to a local SQLite file (`runs/traces.sqlite`) alongside per-run artifact folders. On ephemeral cloud agent sandboxes, local disk does not persist across runs—so supporting an optional remote trace store (such as hosted SQLite or Postgres over HTTP using the same `runs`, `step_attempts`, and `events` schema) is key for cloud runners, multi-machine setups, and multiplayer visibility.
- **Automatic artifact archiving:** Local artifact folders can be cleaned manually with `prune` (preserving trace history in SQLite), while automatic retention policies and optional remote object storage for long-lived artifacts remain future work.
- **Single-step replay:** Runs currently start from step 1. A first-class step replay capability would let authors iterate on a downstream step against saved artifacts from a previous run without re-fetching inputs or re-running earlier model steps.
- **Host dependency for zero-token scheduling and hooks:** Because the runner has no built-in daemon, sustainable high-frequency event monitoring (such as checking incoming mail or webhooks every minute at zero token cost) depends on a host that can run deterministic checks before waking an LLM—whereas pure LLM-scheduled platforms pay a wakeup cost on every poll and are best kept to coarse cadences or self-scheduled workflow times.
- **Cost visibility across runners:** The trace database records LLM attempt counts and automatic character-based token estimates for every runner, plus exact token counts and USD cost when a host reports them; subscription-based chat runners that do not expose billing telemetry remain limited to estimates and retry counts.
- **Standardized escalation delivery and multiplayer identity:** Workflows can declare trigger-aware escalation channels, while actual delivery and reply collection depend on the host. Future revisions can standardize delivery confirmations (`escalation.sent`), responder attribution in multiplayer workflows, and preflight verification of configured escalation channels.
