---
description: Open this branch's pull request, merge it when its checks pass, and clean up
argument-hint: "[note for the pull request]"
---
Ship the current branch. This command approves the push, the pull request, and its merge, for this repository and this branch only.

Note from the user: ${@:-none}

1. Run the repository's own check, the one its AGENTS.md or README names, and commit any uncommitted work as Conventional Commits. A failing check stops the ship: report it.
2. Have the branch reviewed once with `check` and its goal, unless it was reviewed after its last commit. Repair what the review requires, then verify the repair with `check` and its findings.
3. Call `github` `ship`. The title is a Conventional Commit subject; the body says what changed, why, and what was checked. It opens the pull request, waits for its checks, and merges the commit you pushed, as a merge commit, which GitHub signs; pass `method: "squash"` only when the user asked for it.
4. When it stops, act on its `conclusion`: fix a failed check from the log it returns, or resolve the conflict, commit, and ship again. Repair a `blocked` merge only when that takes no approval; otherwise report it.
5. Call `worktree` `prune`.

Done when the pull request is merged and the main checkout is at the merge commit. Report the pull request's URL, what merged, and what was checked.
