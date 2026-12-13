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
- Unseen lines or a stale tag: read the affected range, check the current contents and anchor again. Keep the patch body out of the file header.
- For an exact localized replacement use `replace`; for a pattern spanning files preview `substitute`. Use `lsp.rename` for a symbol and `lsp.rename_file` to update imports.

## Related
read, replace, write
