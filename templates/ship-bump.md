---
description: Merge this branch, move its pin in cornn-flaek, and open the Mac switch
argument-hint: "[note, such as: and deploy]"
---
Merge this repository's work, move its pin in `~/Projects/cornn-flaek`, and get it onto the machines it changes. This command approves both pull requests and their merges. When the note asks for a deploy, it also approves one live deploy of cornn-flaek's `main` to each NixOS host that changes, or to those the note names, `sudo` on them included. Without that, those hosts upgrade themselves from `main`.

Note from the user: ${@:-none}

1. When the current branch has unmerged work, check it, have it reviewed, and merge it with `github` `ship`.
2. Read `~/Projects/cornn-flaek/AGENTS.md`. Create a worktree there with `worktree` `create` and `repo`.
3. Move the pin with `tack update <pin>`, where `<pin>` is this repository's name in `.tack/pins.toml`, then run `just pins-verify`. When the new revision needs a change in cornn-flaek to work, such as a new extension in `ownExtensions`, make it now. Commit both as `chore(pins): bump <pin> to <short revision>`.
4. Validate that branch as its AGENTS.md says, see which host systems change with the `nix` tool's `drv_diff`, and run `just prepush`. Merge it with `github` `ship`, passing the worktree as `cwd`, then `worktree` `prune` with `repo`.
5. When zakkart's system changed, open `just nh darwin switch` for the user with `handoff`, in cornn-flaek's main checkout at the merge commit.
6. When the note asks for a deploy, follow `docs/runbooks/deploy.md` there, one host at a time, and stop at the first that fails. A change that it sends through `--boot`, a migration, or a reboot needs its own approval: ask.

Done when both pull requests are merged, a needed switch is open, and every host the note asked for runs the new revision, with the change shown to work there. Report both URLs, the revision the pin moved to, the host systems that changed, and the generation of each deployed host before and after.
