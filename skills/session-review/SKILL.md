---
name: session-review
description: Measure how agents used the harness over a period, from the session transcripts.
disable-model-invocation: true
---

# Session review

Transcripts are the evidence for what the harness should change. Two
scripts reduce them: `scripts/extract.ts` writes the **corpus**, one line
per session, and `scripts/report.ts` counts it. Both run under `bun`, and
their paths here are relative to this skill's directory.

A count is a **lead**: it says where to read. A finding is a lead you
followed into the transcripts.

## 1. Extract

In a script, `SCRATCH` is the session's scratch directory. Its parent
directory is named `<timestamp>_<session id>`.

```
bun scripts/extract.ts <SCRATCH>/corpus.jsonl --since 14d --exclude <session id>
```

`--since` takes a number of days or an ISO date. `--exclude` keeps this
review out of its own numbers.

The atel database in section 4 holds only sessions recorded since its
store was created; the transcripts hold every session.

Done when the script prints how many sessions it wrote.

## 2. Date the changes

A number means something only against what the harness was that day.
List the changes the period covers and the day each reached the running
harness: `git log --format='%cI %s'` in pi-extensions says when a change
merged, and `git log --format='%cI %s' -- .tack/pins.lock.json` in
cornn-flaek says when its pin moved, the earliest day a host could run it.

Done when each change you mean to judge has a deploy date.

## 3. Report

```
bun scripts/report.ts <SCRATCH>/corpus.jsonl --split <deploy date>
```

Run it once per change you judge, with that change's date. Read the whole
output from the command's log; it is longer than a tail.

| Section | What it counts |
|---|---|
| Commands that earn a hint | Every command a script ran, through `extensions/hints/rules.ts`, the rules the hints extension applies. Every replacement tool counts as present, so a rate means the same in every session. |
| Before and after | The same rates on each side of `--split`, per model and rule. |
| Script failures | Failed scripts by the first line of their error. |
| Calls by scripts that failed | Per tool. For `run` this includes every command that exited non-zero, which is the command's failure and not the harness's. |
| Tool failures per 1,000 | Separate top-level (`model:`) and nested (`script:`) calls. Sessions and projects count distinct affected transcripts and project directories. |
| Tool usage and observed hint rates | Per model across both layers. Count a displayed Hints block once per top-level result before clipping. Unknown hint history is excluded from the denominator. |
| Codemode worker contention | Worker acquisition timeouts and explicit capacity refusals, by foreground/background request. |
| Skill loads | Sessions that loaded each installed skill, how many of them typed it, and the last load. For a skill the hints remind of, also the main sessions that edited its files, and those that did so without it. A load says the text was shown, not that it helped: compare sessions of one kind with and without the skill. |
| Waits inside scripts | Time in `sleep`, watches, job waits, subagents, and questionnaires. |
| Cost at list price | pi's price table, not what a subscription paid. A cache re-write is a request that read under a fifth of the previous context from the cache and wrote over three fifths of it again. |
| Provider errors | What the model providers answered instead of a reply, by model. |
| Short user messages | Regular expressions over what the user typed. The weakest section: read the messages behind a count. |

A retry is the same tool and exact recorded input on the next model turn in
the same transcript. Clipped inputs and parallel siblings do not count.
Recovered means the retry succeeded. Recurring counts post-split failures
matching a pre-split normalized error on the same tool and layer. Review
the source calls before attributing them to the same cause: a shared error
shape is a lead, and a pin date is not proof of the running revision.

Done when you hold the full report for each split.

## 4. Follow the leads

For each number that would change a decision, read the sessions behind
it. Write the analysis as a bun program that imports `scripts/corpus.ts`
by absolute path (`loadCorpus`, `weekOf`, `modelLabel`, and the `Session`
type), and run it with `run("bun run -", { stdin: code })`. bun reads the
corpus; the script sandbox runs out of memory on it, so `fs.text` is for
single transcripts.

In a raw transcript, a tool result's `nestedCalls.calls[].arguments`
holds each nested call's whole arguments. `details.calls[].args` is the
same call cut at 200 characters.

When `atel` is installed, the same evidence is also SQLite with the
inputs and outputs unclipped. The project's sessions directory is the
grandparent of `SCRATCH`:

```
SESSIONS=$(dirname "$(dirname "$SCRATCH")")
atel --project "$SESSIONS" actions --search TEXT
atel --project "$SESSIONS" action --input ACTION_ID
atel --project "$SESSIONS" action --output --output-limit 65536 ACTION_ID
```

The Hints block, the script errors, and anything recorded before the
store existed are only in the transcripts.

Done when every number you will report names the sessions you read for
it.

## 5. Report findings

One row per finding: what happens, its cause, how often and for which
models, and the fix with where it lands. `../papercut-review/SKILL.md`,
section 4, says where the harness lives. Ask the user which fixes to make
with `questionnaire`, or with `triage` for more than six, and change
nothing before the answer.
