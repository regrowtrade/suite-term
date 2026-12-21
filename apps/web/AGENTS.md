# AGENTS.md

Trading journal app: Next.js 16 (App Router) + React 19 + Tailwind v4 + Drizzle ORM on Neon Postgres, Neon Auth.

## Commands
- `npm run dev` / `npm run build` / `npm run start` / `npm run lint` (eslint flat config, `eslint.config.mjs`)
- No test runner and no `typecheck` script exist. Verify types with `npx tsc --noEmit`.
- Drizzle has no npm scripts — run directly: `npx drizzle-kit generate` / `push` / `migrate`. Config: `drizzle.config.ts` (schema `./db/schema.ts`, out `./drizzle`). The `drizzle/` migrations folder does not exist yet — generate it before migrating.

## Environment
- Required vars in `.env.local`: `DATABASE_URL`, `NEON_AUTH_BASE_URL`, `NEON_AUTH_COOKIE_SECRET`. See `.env.example` at the repository root for the engine connection and operator settings.
- `app/lib/db.ts` throws at import time if `DATABASE_URL` is unset — any SSR path touching it will crash without env.
- `drizzle.config.ts` loads `.env.local` via dotenv, so drizzle-kit commands need that file present.

## Architecture quirks
- Path alias `@/*` maps to repo root (`tsconfig.json`), so imports look like `@/app/...`, `@/components/...`, `@/db/schema`.
- All DB access is via server actions in `app/actions.ts`; the client calls them from components/context (`AccountContext` in `app/context/AccountContext.tsx`).
- Neon Auth uses the same-origin `/api/auth` route. `app/(main)/layout.tsx` checks the session on the server; journal actions verify ownership and `/api/engine` requires the configured operator. `useAuth` exposes session state to client components.
- `db/schema.ts` deliberately omits the `user` table (Neon owns it): `accounts.userId`/`trades.userId`/`userProfiles.userId` are plain text, and only `trades.accountId -> accounts.id` has a real FK. Profile name/email come from the auth client, not the DB.
- Numeric columns are `numeric` → returned as strings; `pnl` is recomputed server-side on create/update as `(exit-entry)*size*(LONG?1:-1)` and drives `status` (WIN/LOSS/BREAKEVEN/OPEN).
- UI copy is largely Spanish, landing page English, `<html lang="es">`.

## Gotchas
- No tests, no CI, no pre-commit. Don't invent test commands.
- `revalidatePath('/')` is used everywhere; pages rely on it rather than router.refresh().
- `trades.status` values WIN/LOSS/BREAKEVEN/OPEN; `type` is SHORT/LONG; symbol stored uppercased.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->
