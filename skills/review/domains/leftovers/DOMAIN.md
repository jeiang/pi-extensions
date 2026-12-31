# Leftovers

```
~/.pi/agent/skills/review/scripts/run.sh domains/leftovers/scripts/leftovers.ts --here
```

In a `here` review it covers only this project's repository; leave `--here`
out for every repository. It lists, by repository, the branches and worktrees
that no running session uses and that did not move in the last day: first
those whose work is in the default branch and whose worktree is clean, then
the rest with their age, commits, uncommitted files, and the digest of the
session that made them, and every stash.

1. `~/.pi/agent/skills/review/scripts/run.sh domains/leftovers/scripts/leftovers.ts --clean --here`
   deletes the first kind. That needs no question. The report names them.
2. For the rest, read the digest or the last commits, and say on the card
   what the work was, whether it is still of use, and why it stopped. One
   card per branch; one per repository, with a table, where more than six
   have been still for a month.
3. Offer `options` such as "finish it", "open a pull request", and "delete
   it". After a deletion, the report gives the commit each branch was at, so
   the user can have it back: `git branch <name> <commit>`.

Done when every branch, worktree, and stash is deleted, on a card, or in
use.
