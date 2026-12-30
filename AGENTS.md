# AGENTS.md

Extensions for pi (`@earendil-works/pi-coding-agent`), one directory per
extension under `extensions/`, each with an `index.ts` default export. pi
loads the TypeScript directly; there is no build step. cornn-flaek consumes
this flake's `packages.default` and lists the extensions in pi's settings.
`prompts/AGENTS.md` is pi's global instruction file, `agents/` holds the
subagent definitions, `skills/` the skills written for pi, and `templates/`
the prompt templates; cornn-flaek links all four into `~/.pi/agent`.

- Check: `npm run check` (typecheck and tests), inside the devshell.
  `nix build` runs the same check.
- A new worktree gets `npm ci` from `worktree.setup` in `.pi/settings.json`.
  One without its own `node_modules` resolves packages from the main
  checkout's: run `npm ci` in it before the first check. The main checkout's
  `node_modules` can be stale (it lags the pinned pi version); use a fresh
  worktree after `npm ci`, or `nix build`, for checks.
- Tests run under Bun (`bun test`), like the compiled pi binary: the
  `@oh-my-pi/pi-natives` loader needs Bun. They use pi's SDK in process with
  scripted providers (`test/harness.ts`) and never call a real model. `npm test`
  passes `--timeout 30000` because a busy Nix builder can take git past Bun's
  5-second default.
- `evals/run.ts` runs real models and costs money or usage limits: ask the user
  before a run of more than one task.
- Pin `@earendil-works/pi-coding-agent` to the pi version cornn-flaek runs.
  Runtime dependencies go in `dependencies`; everything pi supplies stays in
  `devDependencies`.
- On a pi bump, diff pi's `dist/extensions/codemode` against
  `extensions/codemode`, which captures the built-in tool, replaces its
  guideline, and inserts helpers after the `// @options` line;
  `test/codemode.test.ts` fails if the capture breaks.
- Conventional Commits.
- Merge finished work without asking: once `npm run check` and one `check`
  review of the branch pass, call `github` `ship`. This covers this
  repository only, never cornn-flaek's pin or a deploy.
