# Contributing

## Spec authority

This repository implements a frozen design. Before any non-trivial change:

1. Read `docs/00-overview.md` §3 (authority order) and `docs/final_design_freeze.md` §6.
2. Find the relevant spec under `docs/`.
3. Behavior changes require a design-change request via `docs/final_design_change_request.md` and an updated spec or new ADR before code lands.

Typo fixes, file path corrections, and refactoring that does not change observable behavior do not require a design-change request (see `final_design_freeze.md` §5).

## Code style

- TypeScript strict mode, ESM only, `.js` extensions in source imports.
- `npm run check` (Biome) and `npm run typecheck` (tsc project references) must pass.
- No `console.*` calls outside CLI boundaries; use `@pi-via-discord/observability` logger.
- No `any`; use `unknown` + narrowing.
- Error classes must extend the hierarchy from `@pi-via-discord/types`.

## Tests

- Unit tests in `packages/<name>/test/unit/`.
- Integration tests in `packages/<name>/test/integration/`.
- Spec-owned fixtures live in `docs/16-test-fixtures-spec.md` and must not be weakened without a design-change request.

## Commits

- One logical change per commit.
- Reference the spec section or ADR that justifies the change.
- CI (`bash scripts/ci-check.sh`) must pass before merge.

## Development setup

```bash
git clone <repo>
cd pi-via-discord
npm install
npm run build          # workspace build via tsup project chain
npm test               # vitest across all packages
npm run typecheck      # tsc project references
npm run check          # biome lint + format
npm run check:fix      # biome auto-fix
npm run dev            # watch mode across packages (via tsup --watch)
```

To run the locally built bot directly without `npm link`:

```bash
DISCORD_TOKEN=... DISCORD_APPLICATION_ID=... \
  node packages/cli/dist/bin/pi-via-discord.js start
```

For end users, see [README.md](./README.md) for install and configuration.
