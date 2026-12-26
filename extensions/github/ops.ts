/** Tells the other extensions of a merge that this session made or waited for. */
export const MERGED = "github:merged";

/** Every op of the github tool and what it does. */
export const GITHUB_OPS = {
	ship: "merge the current branch in one call, when the user asked for the merge: push it, open its PR or take the open one, wait for its checks, merge exactly that commit, and return pr.merge_sha; a failed check, a conflict, or a block stops it with the reason, and so, once, do other open PRs that change the same files; calling it again carries on",
	pr_view: "state, checks, merge state",
	pr_create: "open one (push: true pushes the branch first)",
	pr_merge: "merge now, or with auto once checks pass",
	pr_watch: "wait until the PR merges or closes (until: checks, until its checks finish), failing fast on a failed check",
	pr_list: "find PRs, e.g. by head branch",
	pr_comment: "add a comment",
	pr_close: "close it, with body as its comment",
	pr_edit: "change its title, body, or base",
	pr_ready: "mark a draft ready for review",
	issue_create: "open an issue with title and body",
	run_watch: "watch a commit's or PR's CI runs, failing fast with the failed log tail",
	run_log: "a run's or job's log, filtered",
	run_list: "recent runs",
	run_rerun: "rerun a run, its failed jobs, or one job",
	run_cancel: "cancel a run in progress",
	workflow_run: "dispatch a workflow",
	repo_create: "create a repository from this checkout (repo names it, push: true pushes)",
	repo_file: "read a file at a ref, in any repository",
	repo_tree: "list paths at a ref, in any repository",
	api: "a read-only GitHub API GET",
} as const;

export type GithubOp = keyof typeof GITHUB_OPS;

/** The ops that change nothing on GitHub; a subagent gets only these. */
export const GITHUB_READS: readonly GithubOp[] = ["pr_view", "pr_watch", "pr_list", "run_watch", "run_log", "run_list", "repo_file", "repo_tree", "api"];
