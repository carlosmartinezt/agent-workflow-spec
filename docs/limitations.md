# Current Limitations and Future Directions

Draft 0.1 intentionally optimizes for simplicity and zero external infrastructure. This page lists what the [vision](./vision.md) describes but the spec and runner do not do yet, and the known limits of what is built. The [roadmap](./roadmap.md) says what comes next. A [proposal for Draft 0.2](./proposals/0.2-decisions.md) covers the decision brief, the trust dial, and durable resume.

## Vision ideas that are not built yet

- **Trust dial:** The format has no autonomy level per step or decision, and the runner does not count approvals or change behavior over time. Every `needs_input` pause is "ask first".
- **Decision brief:** An escalation carries a free-text question. The context, options, recommendation, and proof of the 30-second brief are guidance for authors, not fields the runner checks.
- **Outcome labels and replay:** There is no dataset format for `gold`, `neutral`, and `miss` labels and no replay command. See single-step replay below.
- **Gates and escalation in the spec:** The runner supports gates, `required` fields, and `escalation` routing, but [workflow.schema.json](../workflow.schema.json) only describes the base step fields. Another runner cannot yet check itself against them.
- **`noop` as a status:** The spec names a silent `noop` outcome. Today it is an instruction to the agent to stay quiet, not a run status the runner records.

## Limits of what is built

- **Paused runs do not survive an ephemeral runner:** A run paused at `needs_input` lives in the local `runs/<runId>/manifest.json` and its artifacts. Trace export carries trace data only. If a scheduled run escalates by email and the sandbox ends before the answer arrives, a new runner has nothing to resume from. Asynchronous escalation therefore needs a runner that keeps its disk until the human answers.
- **Trace export delivery:** Traces default to a local SQLite file (`runs/traces.sqlite`). Remote trace export sends each run as a complete trace document over an HTTPS webhook, so cloud, multi-machine, and multiplayer setups can share one store. Delivery is best effort with no durable outbox: if every export fails before an ephemeral runner shuts down, that run's trace is lost. Exports carry trace data only, not artifacts.
- **Automatic artifact archiving:** Local artifact folders can be cleaned manually with `prune` (preserving trace history in SQLite), while automatic retention policies and optional remote object storage for long-lived artifacts remain future work.
- **Single-step replay:** Runs currently start from step 1. A first-class step replay capability would let authors iterate on a downstream step against saved artifacts from a previous run without re-fetching inputs or re-running earlier model steps.
- **Host dependency for zero-token scheduling and hooks:** Because the runner has no built-in daemon, sustainable high-frequency event monitoring (such as checking incoming mail or webhooks every minute at zero token cost) depends on a host that can run deterministic checks before waking an LLM. Pure LLM-scheduled platforms pay a wakeup cost on every poll and are best kept to coarse cadences or self-scheduled workflow times.
- **Cost visibility across runners:** The trace database records LLM attempt counts and automatic character-based token estimates for every runner, plus exact token counts and USD cost when a host reports them. Subscription-based chat runners that do not expose billing telemetry remain limited to estimates and retry counts.
- **Standardized escalation delivery and multiplayer identity:** Workflows can declare trigger-aware escalation channels, while actual delivery and reply collection depend on the host. Future revisions can standardize delivery confirmations (`escalation.sent`), responder attribution in multiplayer workflows, and preflight verification of configured escalation channels.
