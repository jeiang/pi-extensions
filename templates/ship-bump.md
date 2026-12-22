---
description: Ship this branch, then move its pin in cornn-flaek and ship that too
argument-hint: "[note for the pull requests]"
---
Ship the current branch, then bump this repository's pin in cornn-flaek. This command approves both pull requests and both merges. It approves no deploy and no rebuild, though cornn-flaek's NixOS hosts upgrade themselves from its `main`.

Note from the user: ${@:-none}

1. Read `~/.pi/agent/prompts/ship.md` and do every step of it for this branch.
2. Read `../cornn-flaek/AGENTS.md`. Create a worktree there with `worktree` `create` and `repo`.
3. Move the pin with `tack update <pin>`, where `<pin>` is this repository's name in `.tack/pins.toml`, then run `just pins-verify`. When the new revision needs a change in cornn-flaek to work, such as a new extension in `ownExtensions`, make it now. Commit both as `chore(pins): bump <pin> to <short revision>`.
4. Run `just fmt` and `just check`. Ask the `nix` tool's `drv_diff` which host systems change; when one does, run `just prepush`.
5. Ship that branch with `github` `ship`, passing the worktree as `cwd`, then `worktree` `prune` with `repo`.

Done when both pull requests are merged. Report both URLs, the revision the pin moved to, and the host systems that changed.
