# Morning brief preview

This client uses the included Node CLI. Its JavaScript functions receive the
CLI step context and exchange JSON artifacts through readArtifact and
writeArtifact. The example reads two sample stories and previews delivery.

From this directory with Node 22.18 or later, run:

```sh
node ../../bin/cli.mjs start morning-brief --dry
```

Follow the printed prompt, write its JSON result to outputPath, then run
`node ../../bin/cli.mjs gate select <runId>`. Read preview.json beside the
run manifest. To preview a recipient change, replace the destinations in
the workflow's settings.json and start a fresh run:

```json
{
  "destinations": [
    { "channel": "email", "to": ["carlos@example.org"] },
    { "channel": "slack", "to": ["household"] }
  ]
}
```

Live use needs a real news source and a delivery step with suitable host
connections. For example, a missing Slack connection should identify the
delivery step and the unavailable Slack destination.
