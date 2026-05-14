# pi-via-discord agent context

This repository implements a Discord bot for the pi coding agent.

## Quick rules for AI coding agents

- Always read `docs/00-overview.md` first.
- For each task, find the matching spec under `docs/` and read its §1~§5 before coding.
- Use `npm run typecheck` and `npm run check` after every file change.
- Never write to `.pi-via-discord/` directories — that's runtime state.
- Tests use vitest. Run `npm test -- --reporter=verbose` for output.

## Source of truth

- Implementation specs: `docs/00-overview.md` through `docs/16-test-fixtures-spec.md`.
- Decisions: `docs/99-decisions.md`.
- Freeze rule: `docs/final_design_freeze.md` §6 lists what may justify implementation.
