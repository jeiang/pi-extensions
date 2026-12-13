# worktree

Control the session's git worktree under .worktrees/, or worktrees of another repository with repo. create moves the session into the new worktree, so a later command without a cwd runs there.

## Use instead of
- `git checkout`, `git switch` in the main checkout → worktree create or enter
- `git worktree add/remove` → worktree create, remove, exit, prune
- `git checkout main && git merge --ff-only` → worktree ff_main

## Examples
```js
const { path, branch, commit, active, cwd } = await tools.worktree.create({ name: "fix-parser" });
const { worktrees } = await tools.worktree.list();
await tools.worktree.ff_main({});
await tools.worktree.prune({});
```

The top-level checkout is the created or entered worktree, otherwise the selected
repository's current checkout. `cwd` is always the session directory. With another
`repo`, `active` is false and `cwd` stays put. `base` is the known starting ref;
unknown refs and detached branches are null. `output` is the human-readable summary.

## Errors
- Writes in the main checkout are blocked until create or enter.
- ff_main refuses anything but a fast-forward and never pushes.

## Related
github (pr_merge), run (cwd)
