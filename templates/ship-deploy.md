---
description: Ship this branch, bump its pin in cornn-flaek, and deploy the named hosts
argument-hint: "<host>..."
---
Hosts: ${@:-none named}

Ship the current branch, bump its pin in cornn-flaek, and deploy those hosts. This command approves the two pull requests, their merges, and one deploy of each named host with what this command merged and what else is on cornn-flaek's `main` by then, `sudo` on those hosts included. With no host named, stop and ask which.

1. Read `~/.pi/agent/prompts/ship-bump.md` and do every step of it.
2. Read `../cornn-flaek/docs/runbooks/deploy.md`. Wait until the merge's run on `main` has pushed to garret: `github` `run_watch` with `ref: "main"`, in cornn-flaek.
3. Before each host, `claim` `deploy:<host>` with `sessions` and the merged revision. When another session holds it, wait for its result instead of deploying, and check that the revision it deployed contains yours.
4. When you hold the claim, deploy the host the way the runbook says for that host and this change, at a revision that also contains the changes on your claim. `release` it with the revision and the outcome. One host at a time. A change the runbook sends through `--boot`, a migration, or a reboot is outside this approval: stop and ask.
5. On each host, confirm that the new generation is the running one and that what this branch changed works there.

Done when every named host runs the merged revision. Report, per host, the generation before and after, and the check that showed the change works.
