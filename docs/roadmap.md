# Roadmap

This roadmap follows the [vision](./vision.md). Each phase has a "done when" line so progress can be checked. Known gaps are tracked in [current limitations](./limitations.md).

## Phase 1: Prove the Single-Player Loop

- Run recurring single-player and continuous backlog-draining workflows (`loop` with `concurrency`, `workspace`, and `limits`) using deterministic code gates, structured traces, and a clean escalation path (email, chat, or CLI) with the 30-second brief.
- Exercise the trust dial on one high-frequency loop before expanding to more workflows.

**Done when:** one real workflow runs on a schedule from an ephemeral runner, pauses with a decision brief, resumes after an asynchronous answer, and has moved one decision from "ask first" to "act and report".

## Phase 2: Expand to Multiplayer and Higher Autonomy

- Route escalations to different humans in shared workflows and record who decided what and why.
- Let teammates contribute context, review outputs, and approve high-impact actions with minimal friction.
- Graduate repeated low-risk decisions from "ask first" to "act and report."

**Done when:** one shared workflow routes escalations to at least two different people, and every decision in its trace names who made it.

## Phase 3: Measure Outcomes and Standardize

- Track what actually matters instead of raw task counts:
  - Share of routine work handled autonomously vs. escalated.
  - Time spent gathering context before making a decision.
  - Gate pass rates, retry rates, and real outcomes delivered.
- Keep the specification open and runner-agnostic so workflows remain portable across any agent host, model, and connector ecosystem.

**Done when:** the measures above can be read from the trace store, a prompt change can be replayed against labeled past runs, and a second runner or host can run the same workflow repository unchanged.
