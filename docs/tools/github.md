# github

Pull requests, CI runs, workflow dispatch, and repository content on GitHub, in the checkout's repository or any owner/name in repo.

## Use instead of
- `gh pr view/create/merge/list/comment/close/edit` → github pr_* ops
- `gh pr ready` → github pr_ready
- `gh pr checks --watch`, `sleep` then `gh pr view` → github pr_watch (until: checks waits for CI without merging)
- `gh run watch`, `gh run view --log`, `gh run list` → github run_watch, run_log, run_list
- `gh run rerun`, `gh run cancel` → github run_rerun, run_cancel
- `gh repo create` → github repo_create
- `gh issue create`, `gh api --method POST …/issues` → github issue_create
- GitHub blob page fails extraction → github repo_file with repo, ref and path
- `curl raw.githubusercontent.com`, `gh api …/contents` → github repo_file, repo_tree
- `gh workflow run` → github workflow_run

## Examples
```js
await tools.github.pr_create({ title: "fix: x", body: "…", push: true });
const watch = await tools.github.pr_watch({ pr: "42", until: "checks", background: true });
// A watch runs outside the script worker. Wait when you need the result, or let the completion wake you.
const { result } = await tools.job.wait({ job: watch.job });
await tools.github.pr_ready({ pr: "42" });
await tools.github.pr_merge({ pr: "42", expect_head: "a1b2c3d", delete_branch: true });
await tools.github.repo_file({ repo: "cli/cli", path: "README.md", ref: "v2.0.0" });
await tools.github.run_log({ run: "123", failed: true, grep: "error", tail: 80 });
await tools.github.run_rerun({ run: "123", failed: true });
await tools.github.repo_create({ repo: "me/new-project", push: true });
await tools.github.issue_create({ title: "Export drops EXIF orientation", body: "…" });
await tools.github.api({ path: "https://api.github.com/repos/cli/cli/releases", jq: ".[].tag_name", paginate: true });
```

## Errors
- "must first push": pass push: true.
- "Permission denied (publickey)" on a push: the error says when the ssh agent refuses connections or holds no keys; only the user can open or unlock it.
- Transient GitHub errors retry on their own; a write retries only after checking it did not happen, and issue_create, which cannot check, does not retry.
- run_log falls back to each job's log from the jobs API when gh truncates a run's log.
- pr_merge makes a merge commit unless method says squash. It has no rebase: GitHub re-creates rebased commits and cannot sign them.
- repo_create is private unless visibility says public.
- api reads only the first page unless paginate is true; jq then runs on each page.
- "changes GitHub, and a subagent only reads it": a subagent has pr_view, pr_watch, pr_list, run_watch, run_log, run_list, repo_file, repo_tree, and api, and no other op.

## Related
job (watches the user interrupted), worktree (ff_main after a merge)
