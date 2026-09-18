# BugHunt — Playwright crawler MVP

BugHunt is now a working full-stack website quality scanner. The Node API opens public pages in Chromium, crawls same-origin links, and returns a prioritized report to the responsive front end.

## What the live scan checks

- HTTP failures, redirects, broken images, failed requests, and browser-console errors
- Mobile overflow and undersized touch targets at a 390 × 844 viewport
- Page title, language, heading structure, image alt text, and accessible control names
- DOM load timing, transferred bytes, and request count
- CSP, HSTS, MIME-sniffing, and Referrer-Policy response headers
- Up to three same-origin pages by default

Automated checks are evidence for triage, not a replacement for exploratory testing, assistive-technology testing, or a security assessment.

## Run locally

Requirements: Node.js 20+, npm, and a Chromium build installed by Playwright.

```bash
npm ci
npx playwright install chromium
npm start
```

Open `http://localhost:3000`. Health check: `GET /health`. Scan endpoint: `POST /api/scan` with JSON `{ "url": "https://example.com" }`.

## Deploy with Docker

The included image pins Playwright and its Chromium runtime to the same version.

```bash
docker build -t bughunt .
docker run --init --ipc=host -p 3000:3000 --env-file .env bughunt
```

The same container serves the website and API, so no cross-origin configuration is needed. It can be deployed to a Docker-capable service such as Render, Railway, Fly.io, Google Cloud Run, or AWS App Runner. Use at least 1 GB RAM for a small MVP and limit concurrency conservatively.

## Configuration

Copy `.env.example` to `.env` and adjust:

- `MAX_PAGES` — same-origin pages per scan, capped at 5
- `MAX_CONCURRENT_SCANS` — active Chromium contexts, default 2
- `RATE_LIMIT_PER_MINUTE` — requests accepted per client IP
- `NAVIGATION_TIMEOUT_MS` — per-page timeout, capped at 45 seconds
- `ALLOWED_ORIGINS` — comma-separated browser origins when the UI is hosted separately
- `API_TOKEN` — optional Bearer token for private API clients; do not embed it in a public browser app

## Security controls included

- DNS resolution and private/reserved IP blocking for the target and every browser request
- HTTP/HTTPS-only URLs; credentials in URLs are rejected
- 16 KB request-body limit, URL-length limit, scan concurrency cap, and per-IP rate limiting
- Isolated browser context per scan and a non-root Docker user
- Escaped rendering with `textContent`, restrictive CSP, clickjacking protection, and no third-party scripts

For an internet-scale commercial service, run browser workers in disposable sandboxed containers, add a durable queue and distributed rate limiter, and store scan jobs/results in a database rather than process memory.

## Project structure

- `server/index.mjs` — HTTP API, rate limits, static hosting, and security headers
- `server/crawler.mjs` — Playwright browser agent and scoring
- `server/security.mjs` — URL, DNS, origin, and SSRF protections
- `dist/` — responsive front end
- `test/` — security-focused unit tests
- `Dockerfile` — production container
