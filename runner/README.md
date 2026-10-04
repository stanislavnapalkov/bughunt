# BugHunt private browser runner — 0.3

Runnable service and Site integration. This runner is **not deployed** by the Sites publication; configure a separate Linux Docker host. Browser execution is not yet end-to-end validated in this workspace. Use only on explicitly allowlisted sites you own or are authorized to test. This is a single-tenant private runner, not a hardened public arbitrary-website scanning service.

## Start

1. Install Docker Engine and Compose on an isolated Linux host.
2. Copy `.env.example` to `.env`. Set `RUNNER_TOKEN` to at least 32 random characters; set `ARTIFACT_KEY` to 32 random bytes encoded as 64 hex characters. Generate locally with `openssl rand -hex 32`; do not paste secrets into chat.
3. Set `ALLOWED_ORIGINS` to comma-separated HTTPS origins you own, such as `https://your-site.com`. The list is checked before enqueueing any job.
4. Run `docker compose up --build -d` from this directory. The service binds host loopback port 8080. Put a TLS reverse proxy in front of it, retaining Authorization headers and applying request-size/rate limits. Do not expose an unauthenticated service.
5. Set the Site secret `BUGHUNT_RUNNER_TOKEN` to the same token and `BUGHUNT_RUNNER_URL` to the HTTPS origin. Redeploy the Site. Browser lab checks `/health`; a missing runner never produces fake success.
6. Run an authorized page with 1 repetition, inspect artifacts, then use 3 repetitions. View traces locally: `npx playwright show-trace trace-1.zip`.

Playwright and container versions are pinned together. The official Playwright Docker/seccomp guidance is at https://playwright.dev/docs/docker. `seccomp_profile.json` is copied from the official microsoft/playwright repository (Apache-2.0). Review and update package/image versions together as part of maintenance.

## Implemented behavior

- Chromium, Firefox or WebKit; one selected browser per job. 1440×900, 390×844 or 820×1180 viewports; light/dark; 1 or 3 fresh contexts.
- Page load followed by HTTP/title/language/overflow/broken-image/uncaught-JS checks and axe WCAG-tagged analysis. No clicks or forms, so this is not exploration-to-test or full journey replay.
- PNG, WebM video, Playwright trace, bounded console/page-error and network metadata; observed failure counts per rule across repeated runs. Failed attempts are not counted as passes.
- Persisted on-disk queue, sequential execution independent of Site/browser, restart recovery, 180-second job timeout, cancellation kills the child process group, 24-hour evidence retention.
- AES-256-GCM artifact and completed-report encryption. Keep ARTIFACT_KEY stable to read retained data; back it up separately from the evidence volume. Temporary capture files are plaintext on the private runner volume until processing finishes, then removed. For encryption of temporary files use an encrypted host volume.
- Node HTTPS proxy pins each request to a DNS-checked public address; validates every redirected browser request; rejects private/special ranges, IP literals, credentials and sensitive URL keys. Only GET/HEAD. Service workers, WebSockets and common WebRTC APIs blocked. Cookies/Authorization are not forwarded by the proxy. Browser storage is fresh per repetition.
- Dedicated browser process per job, Chromium sandbox enabled, non-root user, container CPU/RAM/PID limits and read-only root filesystem. The container is shared sequentially by jobs: **not one container per scan**. Not a complete security boundary against hostile browser exploits or bypasses; no arbitrary public targets or multi-tenant hosting until separately hardened.
- Request interception changes browser networking, sessions and timing. No true geolocation/OS emulation, Safari certification, field INP, Lighthouse or Core Web Vitals claim.

## API

All endpoints require `Authorization: Bearer <RUNNER_TOKEN>`.

- `GET /health`
- `POST /jobs` with `{id,url,browser,device,colorScheme,repeats}`. IDs are UUIDs; retries with the same configuration are idempotent.
- `GET /jobs/:id` returns status, queuePosition and completed report.
- `POST /jobs/:id/cancel`
- `GET /jobs/:id/artifacts/:name`

The Site verifies user ownership before calling these endpoints. Runner keys never reach the browser. A lost dispatch response is reconciled with the same job ID; retry-dispatch never silently creates a different job.

## Validation status

Policy unit tests and syntax checks run in this workspace. Site integration tests use a controlled runner HTTP fixture, not a live Playwright service. Before enabling for regular use, build the Docker image and verify browser launch, queue restart, cancellation, encrypted evidence readback and retention on the deployment host. Do not use `--no-sandbox` to work around a failed sandbox launch.

## Incremental reports (0.3.2)

Encrypted, atomically replaced checkpoints are written before browser launch, at each stage, and every five seconds during execution. GET /jobs/:id returns the last checkpoint while running, after cancellation, and after a timeout. Only fully saved artifacts are advertised and downloadable. The 180-second job ceiling remains; DOM, accessibility, and evidence-finalization operations also have bounded waits. Missing assertions are not passes. Interrupted jobs are marked failed on restart instead of silently mixing evidence from a new attempt. On Free, checkpoints and artifacts still disappear if the host discards its ephemeral disk. The Site saves fetched JSON checkpoints; keep its report open or download JSON.
