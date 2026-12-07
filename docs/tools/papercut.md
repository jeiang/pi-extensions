# papercut

Report friction with the agent harness to its maintainer.

## Use instead of
- working around a broken tool silently → papercut, then carry on

## Examples
```js
papercut({ kind: "broken", tool: "run", text: "…" })
```

The line in `papercuts.jsonl` also carries the model, the cwd, the session file and id, and `state`: the pi version, the extensions checkout (root, branch, commit, dirty), the checkout the report came from, the active tool names, the thinking level, the context use, and the session's entry count.

## Errors
- No secrets or large raw output.

## Related
none
