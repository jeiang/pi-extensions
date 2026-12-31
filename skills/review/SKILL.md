---
name: review
description: Review how agents worked since the last review, across all projects or only the current one, and let the user sort what to change.
disable-model-invocation: true
---

# Review

Find what the sessions since the last review show, prove it, and let the
user sort it. Nothing changes before they have.

| Section | Finds | File |
|---|---|---|
| `harness` | tools that fail or get misused, and open papercuts | [`harness.md`](harness.md) |
| `odd-behaviour` | what an agent should not have done, or only said it did | [`readers.md`](readers.md) |
| `decisions` | choices made without the user, and what was run but not reported | [`readers.md`](readers.md) |
| `facts` | what three sessions of a repository confirm | [`readers.md`](readers.md) |
| `leftovers` | branches, worktrees, and stashes whose session has ended | [`leftovers.md`](leftovers.md) |

## 0. Scope and tools

The request names an optional scope, then the sections to do:

- `here` — only the current project: sessions whose working directory is in
  it (its worktrees included), its papercuts, and leftovers of its
  repository.
- `all` — every project, cross-repo.

The other words are sections; none means all of them. When the request
names no scope, ask with one `questionnaire` question offering `here` and
`all`, with no default. In this harness's codemode-only session the tools
are called in a script: `tools.questionnaire` for that question (give the
script `// @options: {"timeout_ms": 3600000}`, since an answer can take
longer than the default deadline), `tools.sessions.read` for a transcript,
and `tools.triage` for the list in step 3.

The scripts are in this skill's `scripts/` directory. Run them from the
session's directory, so `--here` is the session's project, and through
`run.sh`, which uses `bun` from the devshell or `nix shell nixpkgs#bun` when
the devshell lacks it; do not set `cwd` to the skill's directory (pass
`--project <session directory>` from another directory). The commands below
use the skill's installed path:

```
~/.pi/agent/skills/review/scripts/run.sh period.ts --here [<section>...]
```

Pass `--here` to every script for a `here` review, `--project <directory>`
for another project, and neither for an `all` review. `TMP` is the session's
temp directory for artifacts; its parent is named `<time>_<session id>`.

When [`verdict.md`](verdict.md) is due, do it in an `all` review.

A script's count or a reader's line is a **lead**: it says where to look. A
**finding** is a lead you followed into a transcript with
`tools.sessions.read`, `transcript.ts`, or `fs.text`, and saw.

## 1. Period

`~/.pi/agent/skills/review/scripts/run.sh period.ts [--here] [<section>...]` prints since when each section is due, and an `until` that step 5 needs. Then reduce the transcripts to a **corpus**, one line per session, from the earliest of those dates on:

```
~/.pi/agent/skills/review/scripts/run.sh extract.ts <TMP>/corpus.jsonl --here --since <date> --exclude <session id>
```

`--here` keeps only the sessions of this project; leave it out for an `all`
review. `--exclude` keeps this session out of its own review. `leftovers`
alone needs no corpus.

## 2. Sections

Follow each section's file. Done when each has its findings, with session
and time, or none.

## 3. Sort

Put all findings into one `triage` list, a `group` per section, the
strongest first. Give each card a plain `title`, a short `meta` line
(sessions, reports, days), and three `sections`:

- **Issue** — what the agent or user hit and what it cost, in words
  someone who did not read the code understands, with session and time.
- **Cause** — what in the transcript, code, prompt, or config made it
  happen. Report ids and `file:line` belong here as evidence.
- **Fix** — what changes, where it lands, and what the user gets. For a
  card that only resolves reports or needs no change, say the disposition
  and why.

Set `intro` when yes, maybe, and no mean something specific here (for
example yes = fix now, maybe = later, no = drop), `verdicts` to relabel
them, and `noteHint` to say what a note should contain. Give an item
`options` when the fix has named choices, as `leftovers.md` does. Drop a
finding you would not act on yourself. End your turn; the answers wake
you.

## 4. Act

Do every item the user said yes to, and nothing else. A change lands where
the thing lives, as its own commit in a worktree of that repository, and
ships by that repository's rules:

- `pi-extensions`: tools and their descriptions under `extensions/`,
  `prompts/AGENTS.md`, `agents/`, `skills/`.
- `cornn-flaek`, `modules/agents/pi/`: settings, loaded extensions,
  `loadout.json`, the models of checks.
- `agent-skills`: the shared skills.
- a repository's own `AGENTS.md`: what `facts` found.

Fix the root once, in the layer that is always loaded when the wording is
at fault.

## 5. Close

`~/.pi/agent/skills/review/scripts/run.sh period.ts done <until> --here <section>...` records
what this review covered; leave out `--here` for an `all` review. Report
what changed, and what the user left for later.
