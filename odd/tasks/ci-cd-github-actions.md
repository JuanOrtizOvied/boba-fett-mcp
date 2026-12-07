# Feature: CI/CD con GitHub Actions

## Objetivo
Pipeline de CI (validación en PR y push a main) + CD (auto-deploy del Worker a
Cloudflare al mergear a main). Remote: github.com/JuanOrtizOvied/boba-fett-mcp.

## Decisión del usuario
Alcance: **CI + CD (auto-deploy)**. El deploy corre automático al mergear worker/** a main.

## Contexto (explorado 2026-12-07)
- Worker (TS): `npm run typecheck` (tsc) + `wrangler deploy`. 100% CI-friendly.
- Python: los `tests/test_*.py` NO son pytest — son scripts runnable que necesitan una
  Postgres poblada (consultan productos reales). NO corren en CI → CI solo hace import smoke.
  Sin ruff/mypy configurados.
- `wrangler.jsonc` sin `account_id` → el CD necesita `CLOUDFLARE_ACCOUNT_ID` + `CLOUDFLARE_API_TOKEN`.
- Existe `uv.lock` → CI usa `uv sync --frozen` (reproducible).

## Archivos
- `.github/workflows/ci.yml`: on push a main + PRs. Job worker (npm ci → typecheck →
  `wrangler deploy --dry-run`, sin secretos) + job python (`uv sync --frozen` → import smoke).
- `.github/workflows/deploy.yml`: on push a main con paths `worker/**` + `workflow_dispatch`.
  environment `production`, npm ci → typecheck (gate) → `wrangler deploy` con los secretos de CF.

## Riesgo manejado
Orden obligatorio migración→deploy: el Worker hace SELECT de las columnas, así que staging
debe tener el esquema ANTES del deploy. Mitigación disponible sin tocar código: agregar
required reviewers al Environment `production` (Settings → Environments) para gatear el deploy
con aprobación manual. `workflow_dispatch` permite además disparar el deploy a mano.

## Handoff al usuario (requerido para que el CD funcione)
1. Crear secretos en GitHub (Settings → Secrets and variables → Actions, o en el Environment
   `production`): `CLOUDFLARE_API_TOKEN` (token con permiso "Edit Cloudflare Workers") y
   `CLOUDFLARE_ACCOUNT_ID`.
2. Opcional: crear el Environment `production` con required reviewers si se quiere gate manual.

## Verificado (local, comandos exactos del CI)
- `.github/workflows/*.yml` parsean (yaml.safe_load OK).
- `wrangler deploy --dry-run --outdir dist` → exit 0 (sin auth, bundle 284 KiB gzip).
- `uv sync --frozen` → exit 0; import smoke → OK.

## TDD
Off (sin suite automatizada; los checks son funcionales). Rama feat/ci-cd-github-actions.
