---
description: Merge this branch, move its pin in cornn-flaek, and open the Mac switch
argument-hint: "[note, such as: only vida, or no deploy]"
---
Merge this repository's work, move its pin in `~/Projects/cornn-flaek`, and get it onto the machines it changes. This command approves both pull requests, their merges, and one live deploy of cornn-flaek's `main` to each NixOS host that changes, or to those the note names, `sudo` on them included. A note that says no deploy leaves those hosts to auto-upgrade, which is for automatic updates.

Note from the user: ${@:-none}

1. When the current branch has unmerged work, check it, have it reviewed, and merge it with `github` `ship`.
2. Read `~/Projects/cornn-flaek/AGENTS.md`. Create a worktree there with `worktree` `create` and `repo`.
3. Move the pin with `tack update <pin>`, where `<pin>` is this repository's name in `.tack/pins.toml`, then run `just pins-verify`. When the new revision needs a change in cornn-flaek to work, such as a new extension in `ownExtensions`, make it now. Commit both as `chore(pins): bump <pin> to <short revision>`.
4. Validate that branch as its AGENTS.md says, see which host systems change with the `nix` tool's `drv_diff`, and run `just prepush`. Merge it with `github` `ship`, passing the worktree as `cwd`, then `worktree` `prune` with `repo`.
5. When zakkart's system changed, open `just nh darwin switch` for the user with `handoff`, in cornn-flaek's main checkout at the merge commit.
6. After the pin pull request merges and CI publishes the changed systems to garret, follow `docs/runbooks/deploy.md` there and deploy each changed NixOS host now, one host at a time, stopping at the first that fails. Skip the deploy when the note says no deploy. A change that the runbook sends through `--boot`, a migration, or a reboot needs its own approval: ask.

Done when both pull requests are merged, a needed switch is open, the changed NixOS hosts that were not excluded run the new revision with the change shown to work there, and you report both URLs, the revision the pin moved to, the host systems that changed, and the generation of each deployed host before and after.
