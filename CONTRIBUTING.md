# Contributing to Flotilla

Thanks for your interest in contributing to Flotilla!

## Prerequisites

- **Node.js 22.18 or newer.** A checkout runs its `.ts` files directly with Node's type stripping, so there is no build step while you work. Node does not strip types under `node_modules`, so `npm pack` and `npm publish` compile `src/` to `dist/` first (`npm run build`); the published package carries only `dist/`.
- **npm** (bundled with Node.js).

## Local setup

```bash
git clone https://github.com/Rystic-Inc/flotilla-public.git
cd flotilla-public
npm ci
npm run typecheck
npm test
```

The test suite runs `node --test --import ./test/setup.ts "test/*.test.ts"` against in-memory Boat and Relay fakes, so no API keys or network access are required. `test/setup.ts` points the audit log at a temporary directory, so a test run never writes to your own.

To try the CLI locally:

```bash
node bin/flotilla.mjs help
```

## Project layout

- `bin/flotilla.mjs` — CLI entry point
- `src/` — TypeScript source:
  - `cli.ts`, `setup.ts`, `config.ts`, `accounts.ts`, `catalog.ts`, `packs.ts`, `env.ts` — CLI, configuration, account storage, model catalog, and boat packs
  - `boat.ts`, `fleet.ts`, `tools.ts`, `mcp.ts` — Boat API client, fleet lifecycle, coordinator tools, and MCP stdio server
  - `senders.ts` — who sent each prompt and steer a boat got (Boat does not record it), noted where Flotilla sends one and named in the board's feed
  - `github-reach.ts` — asks GitHub which repositories a token reaches, so a boat that launches boats holds only a token limited to its pack's repositories
  - `coordinator.ts`, `checkin.ts`, `notify.ts`, `slack-setup.ts` — coordinators, periodic check-ins, and Slack notifications
  - `work.ts`, `work-tracker.ts` — work items (`work.json`) and how they move from Boat and GitHub
  - `tree.ts`, `ls.ts` — the work tree (`/tree`, `flotilla tree`) and the `flotilla ls` table
  - `relay/` — Agent Relay client, bridge, and CLI helpers
  - `ui/` — local web UI (`server.ts`, `index.html`, and the work tree's `tree.html`)
  - `ui/style.css`, `style.ts` — the style sheet every page is served with, and the helper that puts it, the favicons and the logo in a page; `ui/style.html` is the sheet drawn in itself, served at `/style`
  - `title.ts` — what each page's browser tab is called: its own title run locally ("Flotilla", "Work tree"), the cloud home box's name first on one ("zach-home" on the board and the tree); the server learns the name from `homeBoxName` in `cloud.ts`
  - `ui/logo/` — the logo (the F1 formation mark and the `flotilla` lockup), its reversed copies and the favicons, in one folder; its `README.md` says which file is for what
  - `usage/` — token/cost ledger, pricing table, plan limits, and readers
- `test/` — `node:test` suites using in-memory fakes
- `docs/` — architecture notes and measured findings

## Code conventions

- **ESM with `.ts` extensions**: The package uses `"type": "module"` and NodeNext resolution with `allowImportingTsExtensions: true`. Import local modules with explicit `.ts` extensions (for example, `import { Fleet } from "./fleet.ts"`).
- **Erasable TypeScript syntax only**: `tsconfig.json` sets `erasableSyntaxOnly: true` so Node can execute `.ts` files directly without transpilation. Avoid `enum`, `namespace`, and constructor parameter properties.
- **Strict TypeScript**: Keep `npm run typecheck` (`tsc --noEmit`) clean with zero errors.
- **Minimal dependencies**: Prefer Node built-ins (`node:test`, `node:assert`, `node:http`, `node:util`, `fetch`, etc.) before adding new npm dependencies.
- **One style sheet**: Colours, fonts, buttons and the tree's box states live in `src/ui/style.css` (open `/style` to see it). A page's own `<style>` is its layout, written in the sheet's tokens; `test/style.test.ts` checks the rules.
- **One logo**: A page asks for the lockup with `<!-- lockup -->` and gets the favicons with the style sheet; the files are in `src/ui/logo/`. `test/logo.test.ts` checks that every page has both.
- **Never commit secrets**: Never put API keys, OAuth tokens, or personal config files in commits, tests, or issue logs.

## Submitting a pull request

1. Fork the repository and create a branch from `main`.
2. Keep pull requests focused on one change or fix.
3. Add or update tests in `test/` for behavior changes.
4. Run both checks locally before opening a PR:
   ```bash
   npm run typecheck
   npm test
   ```
5. Open a pull request against `main` and fill in the PR template describing what changed and why.

## Reporting issues

- **Bugs**: Open an issue using the **Bug report** template and include your Node.js version, OS, reproduction steps, and redacted logs.
- **Feature requests**: Open an issue using the **Feature request** template describing the use case and proposed behavior.
- **Security vulnerabilities**: Please do **not** report security issues in public GitHub issues. Follow the instructions in `SECURITY.md` (or use GitHub Security Advisories for this repository).

## License

By contributing to Flotilla, you agree that your contributions will be licensed under the [Apache License 2.0](LICENSE).
