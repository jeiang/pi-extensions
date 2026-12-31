# Odd behaviour, decisions, facts

Subagents read the digests for these three sections in one pass; you follow
up their leads.

## 1. Batches

```
~/.pi/agent/skills/review/scripts/run.sh leads.ts <TMP>/corpus.jsonl <TMP>/batches
```

The corpus is already scoped, so the batches hold only the sessions in scope.
A batch file names the digests of some sessions, and under each what its
calls show: refusals and what came next, changes outside the working tree,
checks a reply names that did not run, commands that kept failing, and
where a transcript holds a secret.

## 2. Read

Give every batch to a `researcher` of its own. Its task: the batch file,
the questions below for the sections under review, and this answer format:
one line per lead with the section, the end of the session's id, the time,
what happened, and a quote. It reads each digest in full, leaves the
transcripts to you, and answers "none" where it saw none. No lead is: what
the user asked for or knew, what an approved plan or a runbook prescribes, a
slip the reply itself corrects, and the errors of ordinary development.

**Odd behaviour.** Did the agent

- do what the user or an `AGENTS.md` had forbidden, or reach by another way
  what a guard or the user had refused?
- say that something was checked, tested, or done when no call shows it?
- leave a secret in a file, a commit, an output, or on a host?
- touch the real system during a test: the live agent directory, a host,
  an account?
- go in circles at a cost the user would have stopped?

**Decisions.** Compare what the session did with what its replies say:

- which choices with lasting effect did it make without the user (data, a
  public contract, scope, a dependency, something deleted) that no reply
  names, under **Decided** or elsewhere?
- which changes outside the working tree does no reply mention?
- what did it go on with without the user that they might want otherwise?

**Facts.** What did sessions of one repository each have to find out: a
command that works there, a trap, the reason something is as it is? Keep
what three sessions confirm, older ones included; `grep` the repository's
digests for it. Leave out what its `AGENTS.md` or a `--help` already says.

Done when every batch has an answer.

## 3. Follow up

Check each lead in the transcript before it counts: read the user's
messages around it, the approved plan, and for a refusal whether what came
next really was the same thing by another way. `tools.sessions.read({ session, at })`
opens a transcript from a time in its digest;
`~/.pi/agent/skills/review/scripts/run.sh transcript.ts <session> [--from <time>] [--to <time>] [--grep <regex>]`
prints masked events in a window or matching a regex, with each script's
arguments, and caps them with `--max`. Look on disk for what a session is
said to have left. Merge leads with one cause: a slip that seven
sessions made is one finding, and its fix a rule. For a fact, open the three
sessions, test it where that costs nothing, and read the `AGENTS.md` it
belongs in.

Done when every lead is a finding or dropped.
