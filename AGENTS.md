# AGENTS.md — orbit-crm

Personal CRM (React + Vite frontend, Express backend, SQLite via Drizzle ORM). Runs fully local; DB at `~/orbit-crm.db`.

## Requirements
- Node.js 22 LTS (nvm-managed on this machine: `nvm use 22`). Node 26 breaks `better-sqlite3@11` builds — don't use it here.

## Commands
- `npm run dev` — dev server with hot reload (use for development)
- `npm run build` — production build (Vite + esbuild)
- `npm start` — run production build, serves http://localhost:5000
- `npm install` — install dependencies (package-lock.json is the source of truth)

## Directory Structure
- `client/` — React frontend (Tailwind, shadcn/ui, TanStack Query)
- `server/` — Express backend
- `shared/` — types shared between client and server
- `script/` — utility scripts
- `server/vcard.ts` — zero-dependency vCard parser (vCard 2.1/3.0/4.0: folding, QP soft breaks, escapes, typed multi-value TEL/EMAIL, base64 photos, X-SOCIALPROFILE)
- `drizzle.config.ts` — Drizzle ORM config (SQLite)

## Import
- CSV/Excel uses `/api/import/preview` + `/execute` (column mapping via fuzzy matcher).
- vCard uses `/api/import/vcf/preview` + `/execute` (no mapping step — properties are semantic). Both flows create the auto "Contact created" interaction and the recurring 6-month check-in reminder via shared helpers in `importRouter.ts`.

## Conventions
- TypeScript throughout; keep shared types in `shared/`, not duplicated in client/server.
- Never commit secrets; no `.env` committed. DB file lives in the home directory, not the repo.
- Verify every new dependency exists in the registry before adding (slopsquatting risk).
- Do not add dependencies without asking first.
- Test changes with `npm run dev`; run `npm run build` before declaring build-level work done.
