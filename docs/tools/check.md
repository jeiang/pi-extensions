# check

Have a decision or a finished change checked by another model.

## Use instead of
- guessing between two designs → check with question
- shipping a finished branch unreviewed → check with goal, once before a pull request

## Examples
```js
check({ question: "…" })
check({ goal: "…", evidence: "npm run check: 126 pass" })
check({ findings: "blocker: …", evidence: "npm run check: 127 pass" })
```

## Errors
- question, goal, and findings work whether or not /check is on; /check on only adds the review of each run and plan.
- "checker is off for this session": the user turned the checker off with /subagents, so no goal or findings review runs; a question still answers.
- A rate-limited checker retries on the next available model.
- A failed review names its session; continue it with subagent resume.

## Related
subagent
