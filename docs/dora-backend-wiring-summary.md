# DORA Metrics — Backend Wiring Work Summary

Branch: `dora-backend-wiring` (based on `main` @ `7fe06d6`)

## Goal

Make the DORA metrics frontend (`plugins/devlake-dora`) fetch real data from the
backend plugin (`plugins/devlake-dora-backend`) instead of using hardcoded/mock
data, and fix the ArgoCD-based release history to reflect actual deployments.

## Commits

| Commit | Description |
|---|---|
| `00373d6` | Wire DORA metrics to fetch data from the backend via DiscoveryApi/FetchApi |
| `28aca36` | Fix DORA ArgoCD deployment queries and release promotion history |
| `ff0ecbf` | Show one row per image version in DORA release history |
| `c44915f` | Fix release history image versions to use actual deployed images from raw ArgoCD data |
| `4919432` | Show latest deployment time per version per env in release history |

## Changes

### Frontend (`plugins/devlake-dora`)

- **`src/api.ts`** — Replaced the mock data client with a real client that calls
  the backend REST endpoint (`/api/devlake-dora/metrics`) via
  `DiscoveryApi` + `FetchApi` (backend discovery + auth included).
- **`src/api.ts`** — Registered `devlakeDoraApiRef` and exported it from `src/index.ts`.
- **`src/plugin.ts`** — Bound the API implementation in the plugin's
  `createPlugin` using `createApiFactory` (`devlakeDoraApiRef` → `DoraMetricsClient`).
- **`src/components/DoraMetricsCard.tsx`** — Uses `useApi(devlakeDoraApiRef)`
  instead of the static sample data.
- **`packages/app/src/App.tsx`** — Added the `/devlake-dora` route using the plugin.

### Backend (`plugins/devlake-dora-backend`)

- **`src/services/devlakeService.ts`** — Rewrote the release-promotion-history
  SQL against the DevLake Lake database (ArgoCD tables):
  - One row per image version (earliest env = dev; subsequent envs show status
    "Waiting for QA" / "Waiting for Prod" / "Completed").
  - **Image tags come from the raw layer** `_raw_argocd_api_sync_operations`
    (`$.syncResult.resources[*].images`), because the transformed table
    `_tool_argocd_sync_operations.container_images` derives the tag from the
    Helm chart `targetRevision` (which can lag the actually-deployed image).
    Fallback to `container_images` for records whose raw data was pruned.
  - **Deployment time per env = `MAX(finished_at)`** (latest deployment), not
    `MIN` — matches what ArgoCD shows.
  - Sync time match: `STR_TO_DATE($.startedAt, '%Y-%m-%dT%H:%i:%s')` from the
    raw layer joined to the tool table on application + started time.

## Verified results (live Lake DB)

| version | dev (latest) | qa (latest) | prod | status |
|---|---|---|---|---|
| 0.0.12 | Sep 7 05:18 UTC | — | — | Waiting for QA |
| 0.0.13 | Sep 7 09:55 UTC | Sep 7 11:20:50 UTC (16:50:50 IST) | — | Waiting for Prod |

Dev→QA promotion time correctly reads 85.75 min.

## Known limitations

- No `inventory-batch-prod` ArgoCD application exists in the DevLake collection
  scope (only `-dev` and `-qa`), so prod always shows "—" and "Completed" never
  triggers until a prod app is added to the collection scope.
- Pre-existing, unrelated tsc errors remain: `test-db.ts` debug file,
  `deploymentTrend` property, `httpAuth` in a router test.

## How to run

1. `yarn install`
2. `yarn dev:backend` (backend on :7007) and `yarn start` (frontend on :3000)
3. Open `http://localhost:3000/devlake-dora`

## Follow-ups (suggestions)

- Add `inventory-batch-prod` to the DevLake ArgoCD collection scope.
- Clean up pre-existing tsc errors.
- Add changesets only if/when packages are published (both plugins are private).
