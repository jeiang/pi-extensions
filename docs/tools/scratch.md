# scratch

The session's scratch directory, for notes that must outlive the context: facts from a long exploration, work a later agent picks up.

## Use instead of
- notes or findings into the repository, /tmp, or the commit message → scratch names the session's own directory; write them with the file tools

## Examples
```js
scratch()
// → /home/me/.pi/agent/sessions/--home-me-Projects-x--/2026-11-30T02-22-03-828Z_01a22a42…/scratch

write({ path: "/home/me/.pi/agent/sessions/…/scratch/facts/parser.md", content: "…" })
```

## Errors
none. The call creates the directory, so the first use always succeeds.

## Related
none
