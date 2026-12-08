---
description: Open this branch's pull request, merge it when its checks pass, and clean up
argument-hint: "[note for the pull request]"
---
Ship the current branch. This command approves the push, the pull request, and its merge, for this repository and this branch only.

Note from the user: ${@:-none}

1. Run the repository's own check, the one its AGENTS.md or README names, and commit any uncommitted work as Conventional Commits. A failing check stops the ship: report it.
2. Have the branch reviewed once with `check` and its goal, unless it was reviewed after its last commit. Repair what the review requires, then verify the repair with `check` and its findings.
3. Open the pull request with `github` `pr_create` and `push: true`. The title is a Conventional Commit subject; the body says what changed, why, and what was checked.
4. Wait for its checks with `github` `pr_watch` and `until: "checks"`. For a failed check, read `run_log` with `failed: true`, fix the cause, push, and wait again.
5. Merge with `github` `pr_merge`, passing `expect_head` and `delete_branch: true`. It makes a merge commit, which GitHub signs; squash only when the user asked for it.
6. Call `worktree` `prune`, then `worktree` `ff_main`.

Done when the pull request is merged and the main checkout is at the merge commit. Report the pull request's URL, what merged, and what was checked.
