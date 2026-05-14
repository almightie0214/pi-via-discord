# pi-via-discord-win-supervisor

Windows Job Object supervisor for pi-via-discord. See `docs/13-platform-spec.md` §4.1.1.

This native helper exists only on Windows. POSIX hosts use `setsid` + process-group kill via the Node `PlatformAdapter` directly.

## Responsibilities

- Read a JSON spec describing the child to spawn (`--spec-file`).
- Connect to a parent-created Windows named pipe (`--control-pipe`).
- Create a Win32 Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`.
- `CreateProcessW` for the child with explicit command/args (no shell).
- `AssignProcessToJobObject` immediately; if it fails, terminate the child and exit non-zero.
- Proxy child stdin/stdout/stderr byte-for-byte to supervisor's own stdio (which the Node parent reads).
- Carry control frames (`ready`, `child_exit`, `error`) and commands (`stop`, `close_stdin`) over the named pipe in UTF-8 NDJSON.
- On pipe disconnect, parent death, or termination signal, close the Job handle before exit so all descendants die.
- `taskkill` is never invoked from the happy path; it remains an emergency fallback owned by the Node parent's recovery code.

## Build

```powershell
cd packages/platform/native/win-supervisor
go build -trimpath -ldflags "-s -w" -o ../../dist/win32-x64/pi-via-discord-win-supervisor.exe ./cmd/pi-via-discord-win-supervisor
```

Requires Go `>=1.22 <1.27`.
