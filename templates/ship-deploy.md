---
description: Ship this branch, bump its pin in cornn-flaek, and deploy the named hosts
argument-hint: "<host>..."
---
Hosts: ${@:-none named}

Ship the current branch, bump its pin in cornn-flaek, and deploy those hosts. This command approves the two pull requests, their merges, and one deploy of each named host with what this command merged, `sudo` on those hosts included. With no host named, stop and ask which.

1. Read `~/.pi/agent/prompts/ship-bump.md` and do every step of it.
2. Read `../cornn-flaek/docs/runbooks/deploy.md`. Wait until the merge's run on `main` has pushed to garret: `github` `run_watch` with `ref: "main"`, in cornn-flaek.
3. Deploy each named host the way the runbook says for that host and this change, one host at a time. A change the runbook sends through `--boot`, a migration, or a reboot is outside this approval: stop and ask.
4. On each host, confirm that the new generation is the running one and that what this branch changed works there.

Done when every named host runs the merged revision. Report, per host, the generation before and after, and the check that showed the change works.
