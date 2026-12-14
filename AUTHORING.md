# Create a workflow with your agent

Give your agent the link to [the specification](./SPEC.md) and a request like
“Create a repo with a morning brief for me and Jenny. Choose one local story
and email it to us.”

1. Identify the inputs, intended recipients, output, and any user decisions.
   Ask for a missing destination or connection when it affects the request.
2. Create a workflow folder and its YAML file. Push mechanical work into
   deterministic code steps (due checks, bot and noise filtering, API fetches,
   deduplication, formatting, validation gates, and delivery). Give each
   judgment step a short prompt that describes its input and expected output so
   LLM tokens go strictly to judgment, synthesis, and triage.
3. Keep the workflow repository as the single source of truth. Put choices the
   user may change, such as feeds, channel lists, schedules, and recipients, in
   readable repository configuration. Host trigger and dispatcher scripts must
   read workflow definitions, schedules, and target config from the repository
   at runtime rather than hardcoding business config in host routines, so repo
   updates take effect without editing host routines. Keep credentials in the
   host, and document how code is invoked and which connected tools live
   execution requires.
4. Design every workflow for zero-token triggers and an ephemeral runner. Prefer
   native event webhooks or deterministic code pre-checkers that inspect
   external state (schedules, new human messages, PR comments) and exit silently
   with zero LLM tokens when nothing is due or new, waking an LLM turn only
   when real work is confirmed. Do not depend on local `runs/` files from
   earlier runs. Derive watermarks and deduplication from external systems of
   record (Slack history, GitHub issues or PRs, Notion, email). Use
   `mode: poll` on `event` triggers when push webhooks are unavailable, and exit
   silently as `noop` when nothing new clears the bar.
5. Preview the workflow with sample input. Show the user the proposed output
   and destinations. Report any missing connection accurately.

## Change an existing routine

Try “Remove Jenny from the email and send the brief to the household Slack
channel too.” In the [worked example](./examples/home/README.md), edit the
email recipient list and add the Slack destination in settings.json. Run the
preview again. The same editorial prompt still selects the story. For a live
workflow, the delivery implementation must support each configured destination.

## Evaluate and improve over time

1. Collect real outcomes on delivered outputs (human edits, approvals,
   corrections, or engagement) alongside the run's saved artifacts.
2. Label representative past runs as `gold`, `neutral`, or `miss` in an eval
   dataset.
3. Before shipping prompt or step changes, replay them against those saved
   inputs to confirm `miss` cases improve without losing `gold` cases, and
   review the before/after diff in a pull request.
