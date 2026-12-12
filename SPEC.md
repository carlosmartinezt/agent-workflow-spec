# Agent Workflow Specification

Draft 0.1 defines how an agent finds and follows workflows in a repository.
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
by the workflow. For a prompt step it supplies the declared input, follows
the instructions, and stores the result as the declared output. If a
required file, tool, or connection is unavailable, report the affected step
and missing requirement before executing steps that depend on it.

Hosts and workflows choose their own schedules, connectors, storage,
approval mechanisms, and delivery behavior. Additional fields may describe
these features. Authors should document any extension required for execution.

## Relationship to Open Factory

[Open Factory](https://github.com/warpdotdev/open-factory-spec) describes factories,
workers, and Blueprints. A factory worker could run an Agent Workflow repository
as one task. That integration requires a worker that understands this format.
Draft 0.1 makes no interoperability claim.
