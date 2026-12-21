# questionnaire

Ask the user one or more questions with options, and wait for the answers.

## Use instead of
- asking the user to choose in prose and stopping → questionnaire

## Examples

```js
questionnaire({ questions: [{ id: "db", prompt: "Which **database**?", options: [{ value: "pg", label: "Postgres", description: "Already in the devshell" }, { value: "sqlite", label: "SQLite" }] }] })
questionnaire({ questions: [{ id: "targets", prompt: "Deploy to which hosts?", multiSelect: true, options: [{ value: "artemis", label: "artemis" }, { value: "garret", label: "garret" }] }] })
```
An option's `value` defaults to its `label`. The answer lists each question's picks as `index. label`, with `(value: …)` when the value differs from the label, and `wrote: …` for typed text.

## Errors
- Question ids must be unique; a question needs options unless `allowOther` stays true.
- Needs the interactive terminal: it fails in print and RPC mode and in subagents.

## Related
propose
