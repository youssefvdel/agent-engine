# BitDesk — repository engineering instructions

The project is CLI-first **TypeScript + Bun 1.5**, not an OpenCode-specific plugin.
The name BitDesk is provisional. Build no dashboard or daemon until the CLI core passes its quality gates.

## Sources of truth
- `README.md` declares actual implemented features.
- `src/migrations.ts` is the **real v0.1 schema**.
- `db/schema-target.sql` and `docs/*.md` are **future target design**, not deployed.
- `docs/ARCHITECTURE_REVIEW.md` records risks and accepted v0 scope.
- Never confuse design documentation with working features.

## Constraints
- CLI output compact plain text by default; 1 line on writes, 4 lines on standard `task next`.
- Never emit raw large logs or JSON by default.
- Roles are task-scoped assignments, not permanent properties of agent identities.
- Keep business logic independent of CLI parsing and future OpenCode/MCP adapters.
- Keep modules single-purpose and refactor duplicated guards/helpers into shared modules instead of leaving monoliths or copy-pasted patches.
- All mutations use short `BEGIN IMMEDIATE` SQLite transactions and durable event records.
- Every external input must be validated before mutation. Runtime data is not trusted merely because TypeScript types compile.
- Use prepared SQL, argv-based subprocesses and exact Git roots. Never interpolate model text into shell commands.
- No network-accessible server, strong auth or sandbox is present: cooperative same-user only.
- Never modify `~/.config/opencode`, `~/Projects/agent-design`, or other existing projects without explicit authorization.
- Version bump on every change (SemVer): small fix/patch → `0.0.x`, mid feature/minor → `0.x.0`, big/breaking → `x.0.0`. Update `package.json`, `web/package.json`, `src/cli.ts`, `src/cli_help.ts`, `tests/engine.test.ts`, `tests/cli_smoke.sh`, `docs/COMMANDS.md`, and `README.md`, then tag & publish the GitHub release with matching `bitdesk-linux-x64.tar.gz` + `.sha256` assets.

## Mandatory test gates (Bun 1.5)
```sh
~/.bun/bin/bun check --no-script
~/.bun/bin/bun lint --no-script --type-aware --max-warnings 0 adapters src tests scripts/benchmark.ts
~/.bun/bin/bun fmt --check adapters src tests scripts/benchmark.ts
~/.bun/bin/bun test
python3 tests/schema_audit.py
~/.bun/bin/bun run build
bash tests/cli_smoke.sh
```

Reject hidden failures, untested state transitions and stale evidence. State exactly what was tested and what remains uncertain.
