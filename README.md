# Sitewise backend

The backend of Sitewise, a secure multi-client RAG search platform. One platform serves many clients; each client has a plan and one or more websites, and each website has its own isolated search index built from:
- its crawled site (once the owner has verified the domain), kept fresh by scheduled recrawls and page-update webhooks, and
- its published Payload CMS content.

The admin dashboard is a separate repository: [sitewise-frontend](https://github.com/shaileshbind/sitewise-frontend). It calls this backend only from its own server (BFF).

| Folder | What it is |
| --- | --- |
| `src/` | Next.js + Payload 3 (admin sign-in), the platform admin API, the client search API and the background worker (`src/worker`) |
| `tests/` | Unit, integration (Testcontainers) and load tests |
| [`sdk/`](sdk) | Browser SDK, server SDK and the embeddable search widget; `npm run build` in `sdk/` publishes it to `public/widget/`, which this backend serves from `/widget/` |
| `docker-compose.yml`, `docker/` | Local PostgreSQL 18 + pgvector on port 5440 |
| [`docs/USER_GUIDE.md`](docs/USER_GUIDE.md) | **How to use the platform:** admin dashboard, client dashboard (`/portal`), the widget, everyday tasks, troubleshooting |
| [`docs/integration/`](docs/integration) | For site owners: [search widget](docs/integration/widget.md), [client API and SDK](docs/integration/rest-api.md), [domain verification](docs/integration/domain-verification.md), [page-update webhooks](docs/integration/site-webhooks.md) |
| [`docs/rag/`](docs/rag) | [Plan](docs/rag/PLAN.md), [plan v2: multi-website](docs/rag/PLAN_V2.md), [decisions](docs/rag/DECISIONS.md), [progress](docs/rag/PROGRESS.md), [runbook](docs/rag/RUNBOOK.md), [deployment](docs/rag/DEPLOYMENT.md), [production checklist](docs/rag/PRODUCTION_CHECKLIST.md), [privacy](docs/rag/PRIVACY.md) |

## Run locally

```bash
docker compose up -d          # Postgres + pgvector on 127.0.0.1:5440
cp .env.example .env          # then fill in the values
npm install
npm run migrate
npm run dev                   # http://localhost:3003 (admin panel at /admin) + the worker (crawling, indexing, scheduled jobs)
```

`npm run dev` and `npm run start` run the API and the worker together, with their logs prefixed `[web]` and `[worker]`. To run one alone: `npm run dev:web` or `npm run start:web` (API only), `npm run worker` (worker only).

More run and test instructions: [`docs/rag/PROGRESS.md`](docs/rag/PROGRESS.md#how-to-run). The docs were written when backend and frontend shared one repository, so their `backend/…` paths are this repository's root.

Secrets live only in `.env` and `.env.local` (local AWS key), which are git-ignored. `.env.example` contains placeholders only.
