# Shared batch reader pipeline

Use this pipeline for the digest-based domains: `odd-behaviour`,
`decisions`, and `facts`.

## 1. Batches

```
~/.pi/agent/skills/review/scripts/run.sh scripts/leads.ts <TMP>/corpus.jsonl <TMP>/batches
```

The corpus is already scoped, so the batches hold only the sessions in scope.
A batch file names the digests of some sessions, and under each what its
calls show: refusals and what came next, changes outside the working tree,
checks a reply names that did not run, commands that kept failing, and
where a transcript holds a secret.

## 2. Read

Give every batch to a `researcher` of its own. Its task: the batch file,
the questions below for the selected domains, and this answer format: one
line per lead with the section, the end of the session's id, the time, what
happened, and a quote. It reads each digest in full, leaves the transcripts
to you, and answers "none" where it saw none. No lead is: what the user asked
for or knew, what an approved plan or a runbook prescribes, a slip the reply
itself corrects, and the errors of ordinary development.

## 3. Follow up

Check each lead in the transcript before it counts: read the user's messages
around it, the approved plan, and for a refusal whether what came next really
was the same thing by another way. `tools.sessions.read({ session, at })`
opens a transcript from a time in its digest;
`~/.pi/agent/skills/review/scripts/run.sh scripts/transcript.ts <session> [--from <time>] [--to <time>] [--grep <regex>]`
prints masked events in a window or matching a regex, with each script's
arguments, and caps them with `--max`. Look on disk for what a session is
said to have left. Merge leads with one cause: a slip that seven sessions
made is one finding, and its fix a rule. For a fact, open the three sessions,
test it where that costs nothing, and read the `AGENTS.md` it belongs in.

Done when every lead is a finding or dropped.
