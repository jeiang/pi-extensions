---
name: review
description: Review how agents worked since the last review, across all projects or only the current one, and let the user sort what to change.
disable-model-invocation: true
---

# Review

Find what the sessions since the last review show, prove it, and let the
user sort it. Nothing changes before they have.

| Domain | Finds | Doc |
|---|---|---|
| `harness` | tools that fail or get misused, open papercuts, counts, automatic LSP use | [domains/harness/DOMAIN.md](domains/harness/DOMAIN.md) |
| `odd-behaviour` | what an agent should not have done, or only said it did | [domains/odd-behaviour/DOMAIN.md](domains/odd-behaviour/DOMAIN.md) |
| `decisions` | choices made without the user, and what was run but not reported | [domains/decisions/DOMAIN.md](domains/decisions/DOMAIN.md) |
| `facts` | what three sessions of a repository confirm | [domains/facts/DOMAIN.md](domains/facts/DOMAIN.md) |
| `leftovers` | branches, worktrees, and stashes whose session has ended | [domains/leftovers/DOMAIN.md](domains/leftovers/DOMAIN.md) |
| `models` | model assignments, cost, errors, fallbacks, and failed tools by model | [domains/models/DOMAIN.md](domains/models/DOMAIN.md) |
| `instructions` | repeated corrections, ignored rules, skill loads, and agent-doc edits | [domains/instructions/DOMAIN.md](domains/instructions/DOMAIN.md) |
| `sessions` | claims, holds, messages, waits, and host coordination | [domains/sessions/DOMAIN.md](domains/sessions/DOMAIN.md) |

The three digest domains share the batch pipeline in
[domains/readers.md](domains/readers.md).

## 0. Ask what to review

Always open one `questionnaire` call, prefilled from the request. In this
harness's codemode-only session call `tools.questionnaire` from a script with
`// @options: {"timeout_ms": 3600000}`, since an answer can take longer than
the default deadline. It returns `{ answers, cancelled, unanswered }`.

Ask three questions in one call:

1. `domains` (multiSelect, allowOther): options `harness`,
   `odd-behaviour`, `decisions`, `facts`, `leftovers`, `models`,
   `instructions`, `sessions`. Any free text is a custom domain.
2. `scope` (single, allowOther): options `all` (label `global (all
   projects)`) and `here` (label `session local (only this folder)`).
   Free text names another project path or scope.
3. `window` (single, allowOther): options `since` (label `since last
   review`), `7d` (label `last 7 days`), and `30d` (label `last 30 days`).
   Free text is another date or `Nd`.

Prefill each question from the request when the request uses one of those
values: add `prefill: ["here"]` for the scope, `prefill: ["harness",
"models"]` for domains, and `prefill: ["7d"]` for the window. Leave the
prefill out when the request does not name one. The form still opens.

Map the answers:

- Selected domain values plus any custom text (split on commas or newlines)
  are the domains. A custom domain has no doc: search the corpus and
  transcripts for the user's theme like a read-only section, then follow the
  leads into transcripts.
- `here` passes `--here` to the scripts; `all` passes neither; another
  scope names a project path with `--project <dir>`.
- `since` uses the per-domain dates from `period.ts`; `7d`/`30d` use that
  many days back; another date or `Nd` uses that as `--since`.

The scripts are in this skill's `scripts/` directory. Run them from the
session's directory through `run.sh`:

```
~/.pi/agent/skills/review/scripts/run.sh period.ts [--here | --project <dir>] <domain>...
```

`period.ts` prints since when each chosen domain is due and an `until` that
step 5 needs. For a window override, use that window's date instead of the
printed per-domain dates (the selected domains are still recorded on close).

## 1. Period and corpus

For `leftovers` alone, return the `until` from `period.ts` and skip the
corpus. Otherwise make the corpus once, scoped and since the earliest date
among the chosen domains for `since`, or the chosen window date otherwise:

```
~/.pi/agent/skills/review/scripts/run.sh extract.ts <TMP>/corpus.jsonl [--here | --project <dir>] --since <date> --exclude <session id>
```

`--here` keeps only sessions of this project; leave it out for `all`.
`--exclude` keeps this session out of its own review. `TMP` is this
session's temp directory.

## 2. Domains

Follow each chosen domain's `DOMAIN.md`, using the shared
`domains/readers.md` for the digest domains. A script's count or a reader's
line is a **lead**: a **finding** is a lead you followed into a transcript
with `tools.sessions.read`, `scripts/transcript.ts`, or `fs.text`, and saw.

For each domain, done means it has its findings, with session and time, or
none. Custom domains follow the same evidence rule.

## 3. Sort

Put all findings into one `triage` list, a `group` per domain, the strongest
first. Give each card a plain `title`, a short `meta` line (sessions,
reports, days), and three `sections`:

- **Issue** — what the agent or user hit and what it cost.
- **Cause** — what in the transcript, code, prompt, or config made it happen;
  ids and `file:line` belong here as evidence.
- **Fix** — what changes, where it lands, and what the user gets; a card that
  only resolves reports or needs no change says the disposition and why.

Set `intro`, `verdicts`, and `noteHint` to fit the list. Give an item
`options` when the fix has named choices. Drop a finding you would not act
on yourself. End your turn; the answers wake you.

## 4. Act

Do every item the user said yes to, and nothing else. A change lands where
the thing lives, as its own commit in a worktree of that repository, and
ships by that repository's rules:

- `pi-extensions`: tools and their descriptions under `extensions/`,
  `prompts/AGENTS.md`, `agents/`, `skills/`.
- `cornn-flaek`, `modules/agents/pi/`: settings, loaded extensions,
  `loadout.json`, the models of checks.
- `agent-skills`: the shared skills and instructions.
- a repository's own `AGENTS.md`: what `facts` found.

Fix the root once, in the layer that is always loaded when the wording is at
fault.

## 5. Close

```
~/.pi/agent/skills/review/scripts/run.sh period.ts done <until> [--here | --project <dir>] <domain>...
```

This records what the review covered; leave out `--here` for an `all`
review. Report what changed, and what the user left for later.
