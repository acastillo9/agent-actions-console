---
title: Documentation Site
description: Develop, build, test, and extend the VitePress documentation.
outline: deep
---

# Documentation site

The documentation is a VitePress site rooted at `docs/`. It uses the default theme with a custom
brand theme, local search, Mermaid diagrams, section sidebars, edit links, and strict dead-link
checking. It is built independently from the production dashboard.

## Commands

| Command | Purpose |
|---|---|
| `pnpm docs:dev` | Start the VitePress dev server on `127.0.0.1:4322`. |
| `pnpm docs:build` | Build the static site into `docs/.vitepress/dist` and validate internal links. |
| `pnpm docs:preview` | Serve the built site on `127.0.0.1:4322`. |
| `pnpm docs:test` | Build and run the Playwright documentation preview and dev-server smoke suites. |
| `pnpm docs:test:dev` | Run only the VitePress dev-server smoke suite. |

`pnpm typecheck` includes `tsc -p docs/tsconfig.json --noEmit`, covering the VitePress config,
theme, Playwright config, and docs tests. `pnpm lint` covers TypeScript files.

## Configuration

- `docs/.vitepress/config.ts` defines metadata, top navigation, section sidebars, local search,
  edit links, footer, Mermaid options, and the GitHub repository URL.
- `docs/.vitepress/theme/index.ts` extends the default theme.
- `docs/.vitepress/theme/custom.css` defines brand colors, dark mode, home-page sections, and
  responsive behavior.
- `docs/public/` contains `logo.svg`, `favicon.svg`, `social-card.svg`, and `social-card.png`.
- `playwright.docs.config.ts` starts the built preview server and runs `tests/docs/`.
- `playwright.docs-dev.config.ts` starts the actual VitePress dev server and runs
  `tests/docs/dev/` to catch dev-only module/interop failures that do not affect the build.
- `docs/tsconfig.json` typechecks documentation tooling and tests.
- Mermaid’s Vite prebundling requires its mixed CommonJS dependencies (`dayjs`, `debug`,
  `cytoscape`, `cytoscape-cose-bilkent`, `@braintree/sanitize-url`) to be direct, exact root dev
  dependencies under pnpm’s strict layout. `vite.optimizeDeps.include` also includes `mermaid`
  itself so its dynamic diagram chunks are converted correctly in dev mode.

Generated cache and build directories (`docs/.vitepress/cache`, `docs/.vitepress/dist`) are
git-ignored.

## Content structure

| Path | Content |
|---|---|
| `docs/index.md` | Branded landing page with mode comparison, control loop, safety notice, and documentation map. |
| `docs/guide/` | Introduction, installation, quick start, local bridge, remote runs. |
| `docs/console/` | Console overview, runs/prompts, dialogs/approvals, workflow dashboard, checkpoints/resume, results/finishing. |
| `docs/deployment/` | Deployment overview, production, GitHub setup, Jira setup, security/roles, backup/retention/rotation, troubleshooting. |
| `docs/reference/` | Protocol model, commands, events, relay, HTTP API, authorization/lifecycle, CLI, configuration, errors/limits. |
| `docs/development/` | Development overview, repository layout, testing, documentation site. |
| `docs/architecture.md` | Canonical architecture reference. |
| `docs/operations.md` | Canonical operations runbook. |
| `docs/threat-model.md` | Canonical threat model and residual risks. |
| `docs/verification/` | Phase 1–5, Plan 1–4, production-readiness, and support verification reports and index. |

The architecture, operations, and threat-model documents remain canonical deep references. New
guides link to them instead of duplicating large sections.

## Authoring conventions

1. Use one H1 per page and frontmatter with `title`, `description`, and optional `outline: deep`.
2. Use VitePress route links without `.md` for internal pages, for example
   `/reference/configuration`.
3. Use fenced `mermaid` blocks for diagrams. Keep node labels short enough for mobile horizontal
   scrolling.
4. Use VitePress custom blocks (`::: tip`, `::: warning`, `::: danger`, `::: info`) for important
   safety and operational guidance.
5. Keep secrets, real credentials, and private evidence out of examples. Use clearly fake values.
6. Validate behavior claims against source, scripts, and tests before documenting them.
7. Add new pages to the appropriate sidebar in `docs/.vitepress/config.ts`.
8. For moved or renamed existing pages, update inbound links in `README.md`, source docs, and tests.
9. Prefer task-oriented steps in guides and exhaustive tables in reference pages.
10. Do not add analytics, external fonts, or third-party scripts without an explicit privacy review.

## Verification

The docs build fails on broken internal Markdown links. The smoke suite in `tests/docs/` checks:

- Landing page content and calls to action.
- Top navigation and sidebar navigation.
- Local search results for protocol terms.
- Installation and protocol reference content.
- Mermaid diagram rendering.
- Mobile navigation and dark mode.
- Not-found behavior.
- Internal links discovered from the landing page and primary sections.
- Every Markdown page is present in the configured navigation (home excepted) and resolves on the
  built preview, and every configured navigation link resolves.

The dev-server smoke test in `tests/docs/dev/` starts `pnpm docs:dev`, verifies the landing page
mounts, renders a Mermaid diagram, and fails on uncaught page or console errors. This catches
Vite dev-only dependency interop problems that a production build does not expose.

Run both before committing documentation changes:

```bash
pnpm docs:build
pnpm docs:test
pnpm lint
pnpm typecheck
```

## Deployment

`pnpm docs:build` produces a static site in `docs/.vitepress/dist` that can be served by any static
host. If deploying under a subpath, set VitePress `base` and rebuild. The initial setup does not
include a hosting workflow; the production Compose stack serves the application dashboard, not this
documentation site.
