# check

Have a decision or a finished change checked by another model.

## Use instead of
- guessing between two designs → check with question
- shipping a finished branch unreviewed → check with goal, once before a pull request

## Examples
```js
check({ question: "…" })
check({ goal: "…", evidence: "npm run check: 126 pass" })
check({ goal: "…", findings: "blocker: …" })
```

## Errors
- question works only while checks are on (/check on); goal always works.
- A failed review names its session; continue it with subagent resume.

## Related
subagent
