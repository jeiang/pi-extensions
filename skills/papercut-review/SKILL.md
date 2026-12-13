---
name: papercut-review
description: Review the papercuts agents reported about the harness, verify them, fix the real ones, and mark them resolved.
disable-model-invocation: true
---

# Papercut review

Agents report harness friction with the `papercut` tool. Each report is a
line in `papercuts.jsonl` in the agent directory: `id`, `time`, `kind`
(`broken`, `missing`, `misleading`, `friction`), `tool`, `text`, `model`,
`cwd`, `session` (the transcript file, absent for unsaved sessions), and
`state` (the pi version, the extensions commit and checkout, the active
tools, and the context use at report time).
Resolutions in `papercuts-resolved.jsonl` are append-only. The latest
record for a report id gives its disposition. A record without a
disposition closes the report but does not establish verification.

Count independent affected sessions and projects before raw volume. Each
report is a hypothesis written mid-task, not a finding.

## 1. Snapshot

Load the open reports in one codemode script:

```js
const dir = (await run('printf %s "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"', { check: true }).text()).trim();
const read = async (f) => {
  try { return (await tools.read_text({ path: `${dir}/${f}` })).text.split("\n").filter(Boolean).map((l) => JSON.parse(l)); }
  catch { return []; }
};
const resolved = new Map((await read("papercuts-resolved.jsonl")).map((r) => [r.resolved, r]));
const open = (await read("papercuts.jsonl")).filter((r) => !resolved.has(r.id));
const groups = {};
for (const r of open) (groups[`${r.tool ?? "?"} · ${r.kind}`] ??= []).push(r);
return { followUp: [...resolved.values()].filter(r => ["fixed", "mitigated"].includes(r.disposition)),
  open: Object.entries(groups)
  .map(([key, rs]) => ({ key, count: rs.length, sessions: new Set(rs.map(r => r.state?.session_id ?? r.session).filter(Boolean)).size, days: new Set(rs.map((r) => r.time.slice(0, 10))).size, cwds: new Set(rs.map((r) => r.cwd)).size, reports: rs.map(({ id, time, model, session, text }) => ({ id, time, model, session, text })) }))
  .sort((a, b) => b.sessions - a.sessions || b.cwds - a.cwds || b.count - a.count) };
```

Done when you hold every open report.

## 2. Cluster and rank

The `tool` string is free text, so merge groups by the underlying problem,
not the label: "codemode run()" and "codemode" may be one problem, and one
label may hide two. Group worktrees by repository. Rank by affected sessions,
then projects, days and count. Within a rank, `broken` and `misleading` come first: a
tool that returns a plausible wrong answer costs more than one that fails
loudly.

Done when every open report belongs to exactly one cluster.

## 3. Verify

For each cluster, from the top, check the stated cause against the code,
prompt, or config it blames:

- Read the transcript around the report: in the `session` file, find the
  `papercut` tool call and read the calls before it. The agent may have
  misused a working tool, and then the fix is the description or prompt
  that misled it.
- Check `state` before the code: `harness.head` says whether the build that reported it is the one you are fixing, `checkout` names the repository and branch, `tools` whether the tool was even active, and `context_percent` whether the context was nearly full.
- Reproduce a `broken` report where you can.
- Give each cluster a verdict: **real** (cause confirmed, with the file
  and line), **misuse** (the tool works; name the wording that misled the
  agent), or **noise** (no harness problem).

Done when every cluster has a verdict backed by evidence you looked at.

## 4. Report and fix

Show the user a table: cluster, sessions, projects, count, days, verdict, proposed fix and
where it lands. Fixes land where the harness lives:

- `pi-extensions`: tool code under `extensions/`, tool descriptions,
  `prompts/AGENTS.md`, `agents/`, `skills/`.
- `cornn-flaek` (`modules/agents/pi/`): settings, loaded extensions,
  `loadout.json`, check models.
- `agent-skills`: the shared skills.

Fix the root once, in the always-loaded layer when the problem is
wording. Fix only the clusters the user approves, each as its own commit
in a worktree of the repository it lands in.

## 5. Resolve

When authorized, append one JSON line per report in the cluster to
`papercuts-resolved.jsonl`. Keep the reports and earlier resolutions intact.
Use `resolved` (report id), `time` (ISO), `fix` (commit, PR or reason), and
`disposition`:

- `fixed`: a code or guidance change addresses the cause.
- `verified`: subsequent usage on the deployed change confirms the behavior.
- `mitigated`: impact reduced; name the remaining limitation.
- `upstream`: another project owns the cause; name it.
- `misuse`: expected behavior; give the correct invocation.
- `dismissed`: no actionable evidence; say what was checked.

Done when every closed report has a reason and disposition.

## 6. Verify deployed fixes

For the follow-up list, run `../session-review/SKILL.md` with the deployment
date, not the merge date. Check the running revision and inspect comparable
calls on both sides of the split. A matching failure shape needs inspection;
absence of a report is not evidence of success.

Append a `verified` resolution only with `deployedAt` and `evidence` naming
a successful subsequent session and call, not its raw content. Report a
recurrence with affected sessions, projects, rate per 1,000 calls and
recovery attempts. Leave untested fixes unverified.

Done when every follow-up is verified, recurrent or lacks enough usage.
