# Create a workflow with your agent

Give your agent the link to [the Agent Workflow specification](./SPEC.md) and a request like
“Create a repo with a morning brief for me and Jenny. Choose one local story
and email it to us.”

1. Identify the inputs, intended recipients, output, and any user decisions.
   Ask for a missing destination or connection when it affects the request.
2. Create a workflow folder and its YAML file. Put mechanical work (fetching,
   filtering, formatting, checks, delivery) in code. Give each judgment step a
   short prompt that describes its input and expected output.
3. Keep the repository as the single source of truth. Put choices the user may
   change (feeds, channels, schedules, recipients) in readable repo config so
   host trigger scripts read them at runtime instead of hardcoding them. Keep
   credentials in the host, and document how code runs and which tools it needs.
4. Design for zero-token triggers and an ephemeral runner. Prefer webhooks or
   code checks that exit silently with zero LLM tokens when nothing is due or
   new. Do not depend on local `workflows/.runs/` files from earlier runs; derive
   watermarks and deduplication from external systems of record (Slack, GitHub,
   Notion, email). Use `mode: poll` when webhooks are unavailable, and exit
   silently as `noop` when nothing new clears the bar. If the runner is
   ephemeral and the user wants run history, set a trace webhook in repo config
   and keep its token in the host's secrets.
5. Preview the workflow with sample input. Show the user the proposed output
   and destinations. Report any missing connection accurately.

## Change an existing routine

Try “Remove Jenny from the email and send the brief to the household Slack
channel too.” In the [worked example](./examples/home/README.md), edit the
email recipient list and add the Slack destination in settings.json. Run the
preview again. The same editorial prompt still selects the story. For a live
workflow, the delivery implementation must support each configured destination.

## Run a continuous backlog / software factory

For workflows that drain a queue over time (such as issues or PR tasks):

1. Declare a `queue` trigger alongside `concurrency`, `workspace` (`worktree`
   or `branch`), and `limits` (`maxRunsPerDay`, `maxConsecutiveFailures`,
   `cooldownSeconds`) in `workflow.yaml`.
2. Put atomic item claiming in the first `run` step: return `itemKey` so no two
   active runs pick the same item, and return `status: "noop"` when the queue
   is empty.
3. Run `npx agent-workflow loop <workflow> --dry` to preview draining the
   backlog safely. See the [software factory example](./examples/factory/README.md).

## Evaluate and improve over time

1. Collect real outcomes on delivered outputs (human edits, approvals,
   corrections, or engagement) alongside the run's saved artifacts.
2. Label representative past runs as `gold`, `neutral`, or `miss` in an eval
   dataset.
3. Before shipping prompt or step changes, replay them against those saved
   inputs to confirm `miss` cases improve without losing `gold` cases, and
   review the before/after diff in a pull request.
