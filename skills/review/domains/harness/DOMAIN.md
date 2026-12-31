# Harness

Two sources: what the transcripts count, and what agents reported with the
`papercut` tool.

## 1. Papercuts

```
~/.pi/agent/skills/review/scripts/run.sh domains/harness/scripts/papercuts.ts --here
```

It prints the open reports in scope by tool and kind, each group with its
sessions, projects, and days, then the fixes no later session has confirmed.
Pass `--here` for this project's reports, or leave it out for every project.
Read all of it from the command's log.

- **Cluster** by the underlying problem: the `tool` a report names is free
  text, so two names can mean one problem and one name two. Rank by affected
  sessions, then projects, days, and reports. Within a rank, `broken` and
  `misleading` come first: a plausible wrong answer costs more than a loud
  failure.
- **Verify** the cause against the code, prompt, or config it blames. A
  report is a hypothesis written mid-task: read the calls before it in its
  `session` file, since the agent may have misused a working tool. In its
  `state`, `harness.head` is the build it came from, `tools` says whether the
  tool was active, and `context_percent` whether the context was nearly full.
  Reproduce a `broken` report where you can.
- **Judge** each cluster: *real*, with file and line; *misuse*, with the
  wording that misled the agent, which is then the fix; or *noise*. Write its
  card for someone who has not read the code: the symptom and cost under
  **Issue**, the verified cause and evidence under **Cause**, and the concrete
  change or disposition under **Fix**.

Done when every open report is in one cluster with a verdict you saw proof
for.

## 2. Counts

A number means something only against what the harness was that day.
`git log --format='%cI %s'` in pi-extensions says when a change merged, and
`git log --format='%cI %s' -- .tack/pins.lock.json` in cornn-flaek when its
pin moved, the earliest day a host could run it. A digest's `Harness` line
says which commit a session ran.

```
~/.pi/agent/skills/review/scripts/run.sh domains/harness/scripts/report.ts <TMP>/corpus.jsonl --split <deploy date>
```

Run it once per change you want to judge, and read the whole output from the
command's log. The corpus is already scoped to this project or to all of them.

| Section | What it counts |
|---|---|
| Commands that earn a hint | Every command a script ran, through `extensions/hints/rules.ts`, as if every replacement tool were there. |
| Before and after | The same rates on each side of `--split`, per model and rule. |
| Script failures | Failed scripts by the first line of their error. |
| Calls by scripts that failed | Per tool. For `run` that includes every command that exited non-zero. |
| Tool failures per 1,000 | The model's own calls (`model:`) apart from those in scripts (`script:`). A retry is the same call on the next turn; recurring means the same error after the split as before. |
| Tool usage and observed hint rates | Per model; one Hints block counts once. |
| Codemode worker contention | Timeouts and refusals for want of a worker. |
| Skill loads | Who loaded each skill, and sessions that edited its files without it. |
| Waits inside scripts | Time in `sleep`, watches, job waits, subagents, and questionnaires. |
| Cost at list price | pi's price table, not what a subscription paid. A cache re-write is a request that wrote most of its context again. |
| Provider errors | What providers answered instead of a reply. |
| Short user messages | Regular expressions over what the user typed; read the messages behind a count. |

For each number that would change a decision, read the sessions behind it.
Write further analysis as a bun program that imports `scripts/corpus.ts` by
absolute path (`loadCorpus`, `weekOf`, `modelLabel`), and run it with
`run("bun run -", { stdin: code })`: the script sandbox runs out of memory
on a corpus. In a raw transcript, a tool result's `nestedCalls.calls[]` holds
each nested call's whole arguments.

## 3. Automatic LSP diagnostics

```
~/.pi/agent/skills/review/scripts/run.sh domains/harness/scripts/lsp.ts
```

The `lsp` extension logs each automatic post-edit diagnostics run to
`~/.pi/agent/lsp-usage.jsonl`. The script summarizes counts, findings,
timeouts, unavailable servers, and the files that triggered them since a date
(`--since <ISO date>`). Counts here are separate from `lsp` tool calls in the
corpus.

Done when every number you will report names the sessions you read for it.

## 4. After the user's answers

Close every report of a cluster, also of those that need no change:

```
~/.pi/agent/skills/review/scripts/run.sh domains/harness/scripts/papercuts.ts resolve <disposition> "<commit, PR, or reason>" <report id>...
```

An id can be any prefix that names one report. The dispositions: `fixed`;
`mitigated`, with the limit that remains; `upstream`, with the project;
`misuse`, with the right call; `dismissed`, with what was checked; and
`verified`, for a fix on the follow-up list that a later session confirms:
`--deployed <date> --evidence "<session and call>"`. For that, compare calls
on both sides of the deploy date with the report. That nobody complained is
no proof; leave such a fix unverified.
