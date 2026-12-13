# codemode

Run a JavaScript program that calls the other tools, filters their output, and returns only what matters.

## Use instead of
- one tool call per step with large outputs → one codemode script
- `cmd1; cmd2 | jq` → run() each under settle(), filter in JS

## Examples
```js
const [log, status] = await settle([run("git log --oneline -5").text(), run("git status --short").text()]);
return { log, status };
```

Use `await put(key, value)` and `await get(key)` across scripts. Each script
starts with a snapshot. Only successful scripts publish changes; tool side
effects (including files) are not rolled back. Values above 65,536 JSON
characters spill to a file in saved sessions. Pass `undefined` to delete a key.
The synchronous `store/load` helpers are available for small values (262,144
characters each, 1,048,576 total).

A validation error or denied call rejects. `settle` preserves successful
values and represents a rejection as `{ok: false, error: string}`. A completed
command can still have a nonzero exit code; use `check: true` to reject instead.
For long work use a job id with `tools.job.wait`. Run handles also have
`wait`, `read`, `write` and `kill` methods.

```js
const r = await run("npm test", { tail: 40, timeout: 600 });
if (r.exit_code === 0) return "tests pass";
const { lines: failures } = await tools.grep({ pattern: "FAIL|Error", path: r.log, context: 2 });
return { tail: r.output, failures: failures.map(l => l.text) };
```

## Errors
- Store full: free unused keys with `await put(key, undefined)` before retrying.
- To run a script in the background put `// @background` on line one. Use a
  watch's own `background: true` for CI so it doesn't occupy a worker.
- A script with no timeout_ms is killed at 15 minutes, or at 65 when it calls pr_watch, run_watch, a job wait, or a subagent.

## Related
run, tool_docs
