# subagent

Run one read-only child agent and get its final answer; background runs wake you and job waits on them.

## Use instead of
- reading many files yourself to locate code → subagent scout
- a question that needs the web → subagent researcher

## Examples
```js
await tools.subagent({ agent: "scout", task: "Find where tokens are refreshed in src/auth; paths and line ranges." });
```

A launch with `background: true` returns `job`; wait for its notification instead
of polling. A child whose provider rate-limits it retries on the next available model. `status()` lists live `children`; pass `session` for one child's
`status`, `answer`, `question`, `partial` and `resumable`. Answer an `asking` child
with `send`. A queued child reads messages when it starts. A finished child
cannot receive messages; use `resume` with the same agent only when resumable.

## Errors
- A failed child names its session and what it found before it stopped; resume it with resume.
- status with a finished child's session returns its final answer, not its transcript tail.
- "<agent> is off for this session": the user turned it off with /subagents; carry on without it.

## Related
job
