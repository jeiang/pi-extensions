# run

Run one command: locally in bash inside the directory's devshell, or with `host` on another machine over one shared ssh connection per host.

## Use instead of
- `bash`, `sh`, `ssh host cmd`, `nix develop .#name -c cmd` → run(cmd, { host, devshell })
- `cmd | head`, `cmd | tail` → run(cmd, { tail: N }), then read the log
- `cmd &`, `sleep N; check`, `pkill` → run(cmd, { background: true }) and job wait/kill
- `sudo` → asks the user first; over ssh to a NixOS host it then needs no password, elsewhere without a terminal it fails at once (tty: true when the user is there)

## Examples
```js
const r = await run("npm test", { tail: 40, timeout: 600 });
const crates = await run("cargo metadata --format-version 1 --no-deps").json();
const files = await run("git ls-files", { check: true }).lines();
const up = await run("systemctl is-active nginx", { host: "artemis.jeiang.vpn" });
const server = await run("npm run dev", { wait_on: "ready", background: true });
await server.kill();
```

## Errors
- A non-zero exit returns exit_code and isError; pass check: true to throw instead.
- timeout kills the command; wait_seconds only returns a handle while it keeps running.
- "devshell applies to local commands": a host runs its own shell.

## Related
job, transfer, read (the log)
