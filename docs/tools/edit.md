# edit

Patch files with hashline operations anchored on the tag and line numbers of the latest read.

## Use instead of
- `sed -i`, a python heredoc that rewrites a file → edit, or replace for one exact passage

## Examples
```
[src/a.ts#1A2B]
PUT 12.=14:
+const x = 1;
```

## Errors
- Unseen lines are refused with their current content. A stale tag may be rebased onto the current file with a warning; re-read after any other change rather than rely on it.

## Related
read, replace, write
