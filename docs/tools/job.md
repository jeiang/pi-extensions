# job

Reach work that runs past its call: run handles, background subagents (by session), background scripts, and CI or PR watches.

## Use instead of
- `sleep N` before checking again → job wait with wait_on or wait_seconds
- `kill`, `pkill -f` on a command you started → job kill
- `tail -f log` → job read

## Examples
```js
const { jobs, workers } = await tools.job.status();
const busy = jobs.filter(j => j.cancellable).map(j => [j.id, j.kind, j.cwd]);
await tools.job.wait({ job: "job3", wait_on: "listening", wait_seconds: 60 });
await tools.job({ action: "write", job: "job4", input: "yes\n" });
```

Pass `job` to status to inspect one id, including a recent command. Records include
`started` and `ended` (epoch ms), `status`, and a command's `exit_code`.
`workers` counts active scripts, background scripts and the process limit.
`read` advances a cursor. A completed `wait` returns the full result even after
a read. Check `output_kind` for `incremental` or `final` and `result` for a watch's
structured outcome. Completion wakes you unless you collect it or kill the job.

## Errors
- "No job …": the id is wrong, belongs to another session, or expired from recent results.
- write needs a command started with run interactive: true.

## Related
run, subagent, github
