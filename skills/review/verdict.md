# Verdict on digests, holds, and messages

Due once, two weeks after the first digest whose `Harness` line names a
commit. Do it in an `all` review. Measure the same things over those two
weeks, and put one card per part into the review's `triage` list: keep it,
change it, or remove it.
Propose removing what nobody used. Then delete this file and its line in
`SKILL.md`.

| Part | Until Dec 26, 2026 |
|---|---|
| Messages the user carried between sessions | 9 in five weeks |
| Restarts of a machine another session had just used | 2 of 27 |
| Switch panes opened while another one waited | 1 of 11 |
| Deploys that overlapped on one host | 0 of 65 |
| Text a session pulled from transcripts to look something up | 75 KB |
| Worktrees left by sessions that were quiet for a day | 23, of which 15 held unmerged commits |

Where to look: calls of `sessions` by op, and how many of its messages woke
a session; restarts held back, and the cards that overrode them; reads of
`history/` and `sessions.read`, with the text they returned, against reads
of `.jsonl` files; and whether a session that was told of another left its
problem to it.
