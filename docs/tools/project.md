# project

Create a new project to work in: a directory under ~/Projects (or parent), git init -b main, one empty initial commit, and the session moves there.

## Use instead of
- `mkdir ~/Projects/<name> && cd <name> && git init` → project
- `git init -b main && git commit --allow-empty -m "chore: initial commit"` → project

## Examples
```js
const { path } = await tools.project({ name: "halation" });
const { path } = await tools.project({ name: "halation", parent: "~/work" });
```

The session's directory becomes the new repository, so later commands and file
tools resolve there without a cwd. A fresh repository has nothing to protect,
so writes go to its checkout; a session that starts there later picks a worktree
first like any other repository.

## Errors
- A path that already exists is refused; nothing is created.
- A name with a path separator is refused.
- git's own failure (missing user.name, a signing prompt that failed) leaves the directory and reports git's message.

## Related
worktree (create a worktree once the repository has history), run (git commands), atel (recording)
