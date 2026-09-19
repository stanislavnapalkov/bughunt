# BugHunt v0.9.4 — Performance Engine

This release focuses on making scans materially faster without turning Standard mode into a shallow smoke check.

## Scan modes

- **Quick** — safe flows plus up to 25 representative pages, higher adaptive concurrency, failure-focused screenshots.
- **Standard** — full site crawl up to the configured page limit, adaptive 2→3 workers by default, short DOM stabilization, blocks media and common analytics/tracker requests, keeps image/font/layout checks intact.
- **Deep** — conservative concurrency, longer stabilization, no resource blocking, site-wide Playwright trace in addition to Flow QA evidence.

## Performance changes

- Adaptive page concurrency responds to recent batch latency and failures instead of blindly opening the maximum number of Chromium pages.
- Standard/Quick no longer wait for full network-idle on every page.
- Video/media and known analytics/tracking requests are skipped outside Deep mode; intentionally blocked requests are excluded from reliability failures.
- Repeated route templates use a shorter stabilization window while still running the same assertions.
- Screenshots remain evidence-on-failure; Quick mode captures them only for critical/high findings.
- ETA uses recent crawl batches rather than startup/Flow QA time.

---

# BugHunt — Playwright crawler with PostgreSQL history and accounts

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

When `DATABASE_URL` is configured, scan jobs and results are normalized into PostgreSQL. `GET /api/history` only returns records owned by the server-resolved identity. `GET /api/reports/<scan-id>` also requires ownership unless the request carries an explicit high-entropy share token issued by the owner. A scan UUID by itself is not authorization. Repeated scans of a project automatically include score deltas plus new, resolved, and unchanged issue counts.

When `SUPABASE_URL` and `SUPABASE_ANON_KEY` are configured, visitors can register by email, confirm the address, sign in, recover a password, and sign out globally. Auth access and refresh tokens are kept in `HttpOnly`, `SameSite=Lax`, secure cookies. Guest scans remain isolated from accounts and are never transferred automatically. Signing in rotates the guest identity; account history contains only scans performed while signed in. Expired guest reports and their orphaned anonymous records are removed according to `REPORT_RETENTION_DAYS`. Account deletion requires the current password and a server-only `SUPABASE_SERVICE_ROLE_KEY`; it removes the Supabase identity and application-owned data.

The schema is created automatically at startup and includes `users`, `projects`, `scans`, `scanned_pages`, `issues`, `subscriptions`, and `usage_events`. Scans move through `queued`, `running`, `completed`, and `failed` states. Row Level Security is enabled on every application table so a Supabase public API key cannot read server-owned data.

## Deploy with Docker

The included image pins Playwright and its Chromium runtime to the same version.

```bash
docker build -t bughunt .
docker run --init --ipc=host -p 3000:3000 --env-file .env bughunt
```

The same container serves the website and API, so no cross-origin configuration is needed. It can be deployed to a Docker-capable service such as Render, Railway, Fly.io, Google Cloud Run, or AWS App Runner. Use at least 1 GB RAM for a small MVP and limit concurrency conservatively.

## Configuration

Copy `.env.example` to `.env` and adjust:

- `BUGHUNT_MAX_PAGES` — maximum discoverable same-origin HTML pages per scan. Default: 250; hard safety cap: 1000. The legacy `MAX_PAGES` variable is intentionally ignored so an old Render value such as `MAX_PAGES=3` cannot silently truncate site-wide scans. BugHunt crawls sitemap URLs plus internal links until the crawl queue is exhausted or the configured safety limit is reached.
- `BUGHUNT_PAGE_CONCURRENCY` — number of pages scanned in parallel. Default: 4; hard cap: 6. Use 2–4 on smaller Render instances.
- `MAX_CONCURRENT_SCANS` — active Chromium contexts, default 2
- `RATE_LIMIT_PER_MINUTE` — requests accepted per client IP
- `NAVIGATION_TIMEOUT_MS` — per-page timeout, capped at 45 seconds
- `ALLOWED_ORIGINS` — comma-separated browser origins when the UI is hosted separately
- `API_TOKEN` — optional Bearer token for private API clients; do not embed it in a public browser app
- `DATABASE_URL` — PostgreSQL connection string; persistence remains optional when omitted
- `DATABASE_SSL` — set to `require` only when your PostgreSQL provider requires TLS with a non-system CA
- `DATABASE_POOL_SIZE` — PostgreSQL connection-pool size, capped at 10
- `REPORT_RETENTION_DAYS` — saved-report lifetime, from 1 to 365 days
- `SESSION_SECRET` — long random value used to sign anonymous-user cookies; required for stable history across deploys
- `SUPABASE_URL` — Supabase project URL from Project Settings → API
- `SUPABASE_ANON_KEY` — Supabase publishable/anon key; never use the service-role key here
- `SUPABASE_SERVICE_ROLE_KEY` — server-only secret required for permanent account deletion; never expose it in HTML, browser JavaScript, screenshots, or a repository
- `APP_BASE_URL` — canonical HTTPS deployment origin used in confirmation, recovery, and secure report links

In Supabase Authentication, enable the Email provider and **Confirm email**. Set URL Configuration → Site URL and Redirect URLs to the exact `APP_BASE_URL` (for example `https://bughunt-8qrk.onrender.com`). Recovery and confirmation links return to that allowlisted origin.

## Security controls included

- DNS resolution and private/reserved IP blocking for the target and every browser request
- HTTP/HTTPS-only URLs; credentials in URLs are rejected
- 16 KB request-body limit, URL-length limit, scan concurrency cap, and per-IP authentication throttling
- Isolated browser context per scan and a non-root Docker user
- Escaped rendering with `textContent`, restrictive CSP, clickjacking protection, and no third-party scripts
- Server-mediated Supabase Auth, HttpOnly/Secure/SameSite cookies, origin and Fetch Metadata checks, generic recovery responses, and strict guest/account history isolation
- 15–128 character passphrases without composition rules; existing sessions are globally revoked after password recovery
- Object-level authorization on history and reports; owner-issued share tokens are stored only as SHA-256 hashes and can be revoked
- Re-authentication before permanent account deletion, plus cascading deletion of projects, scans, pages, issues, subscriptions, settings, and usage records
- HSTS, restrictive CSP, COOP/CORP, clickjacking defense, MIME-sniffing protection, and no third-party browser scripts

The implementation follows the practical controls in the OWASP Authentication, Forgot Password, Session Management, CSRF, and IDOR guidance, plus CISA Secure by Design principles. Before a broad production launch, add phishing-resistant MFA/passkeys, a distributed rate limiter, security-event alerting, dependency scanning, backup/deletion verification, and independent penetration testing.

For an internet-scale commercial service, run browser workers in disposable sandboxed containers, add a durable queue and distributed rate limiter, and store scan jobs/results in a database rather than process memory.

## Project structure

- `server/index.mjs` — HTTP API, rate limits, static hosting, and security headers
- `server/crawler.mjs` — Playwright browser agent and scoring
- `server/security.mjs` — URL, DNS, origin, and SSRF protections
- `server/database.mjs` — PostgreSQL schema, lifecycle persistence, history, and regression comparison
- `server/identity.mjs` — signed anonymous session identity
- `server/auth.mjs` — Supabase account sessions and guest/account separation
- `dist/` — responsive front end
- `test/` — security-focused unit tests
- `Dockerfile` — production container

## v0.7.1 — Site-wide crawl + transparent test catalog

The scanner now executes a broader browser-based QA pass intended as a foundation for progressively automating repetitive manual QA work.

Current categories:
- Accessibility: document language/title, H1 and heading order, image alt text, accessible control/link names, duplicate IDs, iframe titles, table headers, main landmark, skip navigation, autofocus.
- Mobile UX: viewport configuration, touch-target sizing, horizontal overflow, mobile form text sizing, large fixed/sticky obstructions.
- Reliability: document/HTTP failures, broken images, failed network requests, HTTP-error resources, console errors, uncaught JavaScript exceptions, redirect origin changes.
- Performance/Core Web Vitals: TTFB, DOMContentLoaded, load timing, transfer size, request count, DOM size, render-blocking JS, script count, large images, LCP, CLS, image dimensions, lazy-loading opportunities.
- Security: CSP, HSTS, X-Content-Type-Options, Referrer-Policy, Permissions-Policy, framing/clickjacking protection.
- SEO/discoverability: title length, meta description presence/length, canonical URL, noindex detection, Open Graph title/description.
- Forms: submit controls, insecure actions, password-over-GET, email input type, password autocomplete, required/ARIA consistency.
- UX/interaction hygiene: placeholder/dead links, vague link text, unsafe new-tab links, mixed-content references.

Reports now include `checksRun` and `checksPassed`, render every detected issue, and preserve findings per page instead of collapsing same-title findings across the whole site. Regression fingerprints therefore remain page-aware.

### Scope note
BugHunt v0.7.1 scans the discoverable public same-origin site rather than stopping after three pages, and each report exposes the exact automated test catalog with per-test run/pass/fail counts plus the list of scanned pages. It includes 63 distinct automated check types. It still does not claim to replace all human QA. High-value future layers include authenticated user-flow recording/replay, visual regression baselines, API contract testing, cross-browser/device matrices, deterministic test data, AI-assisted exploratory agents, and human-verification workflows for subjective usability and complex accessibility findings.


## v0.7.2 — Render page-limit fix

BugHunt now ignores the legacy `MAX_PAGES` environment variable and uses `BUGHUNT_MAX_PAGES` instead. This prevents older Render deployments that still have `MAX_PAGES=3` from truncating scans at three pages. Default is 250 pages.


## v0.7.5 — Real progress + controlled parallel crawling

- Replaces the fake client-side progress animation that stalled at 92% with server-reported scan progress.
- Shows the current phase: discovery, page scanning, analysis, and report persistence.
- Shows live page count, checks executed, issues found, elapsed time, ETA, and the current path.
- Adds a per-page hard timeout on top of Playwright navigation timeout so one problematic route does not hold the crawl indefinitely.
- Scans pages in controlled batches; default concurrency is 4 and can be configured with `BUGHUNT_PAGE_CONCURRENCY` (maximum 6).
- Keeps the overall scan request open for the final report while the browser polls a lightweight progress endpoint using a client-generated UUID.
- Extends the browser-side overall timeout to 30 minutes for larger sites.

The live page total can grow during crawling because BugHunt continues discovering internal links while it scans. ETA is therefore an estimate and is recalculated as new pages are found.


## v0.7.5 worker queue

BugHunt now queues scan requests instead of rejecting them when Chromium capacity is busy. The default server policy is one active site scan at a time with two page workers inside that scan. Queue state is visible through the real-time progress endpoint and `/health` reports active scans, queued scans, page concurrency, and Chromium connection status.

Recommended Render environment values:

```env
BUGHUNT_MAX_CONCURRENT_SCANS=1
BUGHUNT_PAGE_CONCURRENCY=2
BUGHUNT_MAX_SCAN_QUEUE=20
BUGHUNT_SCAN_TIMEOUT_MS=1500000
```

A scan-level watchdog releases a stuck worker after 25 minutes by default. Page-level timeouts remain independent. If Chromium disconnects, the shared browser handle is discarded so the next job launches a fresh browser process.


## v0.7.5 hotfix

Fixed a runtime ReferenceError in the scan queue environment payload (`maxConcurrentScans is not defined`). The queue now serializes the configured `maxConcurrent` value correctly.


## v0.7.6 deployment verification
- Renamed the queue capacity constant to `maxConcurrentScans` everywhere to remove the previous naming mismatch completely.
- `/health` now returns `version: 0.7.6`.
- Every JSON response includes `X-BugHunt-Version: 0.7.6`.
- The UI shows a small `Build v0.7.6` badge in the bottom-right corner so you can immediately verify that Render is serving the new frontend.


## v0.7.7 active-scan UI persistence

- A running scan now remains visible while the user opens a saved report from History.
- The header scan button changes to `Running` and always returns to the live progress panel.
- The main `Hunt bugs` button also becomes `Running` while a scan is active and restores the active progress instead of queueing a confusing second scan.
- Opening a saved report no longer reuses or hides the active scan progress UI.
- `Scan another site` redirects to the current live scan while one is still running.
- Build marker and `/health` report version `0.7.7`.

## v0.7.8 — Controlled cancellation, secure password changes, and structured findings

- Adds an owner-authorized `Stop scan` action for queued and running scans. Running Chromium pages are closed and partial reports are discarded.
- Adds in-account password changes with current-password verification, 15–128 character passphrases, and global session revocation.
- Replaces the flat issue feed with compact category accordions and nested findings containing evidence, affected URL, check ID, recommended verification, and QA verification steps.
- Keeps `Expand all` and `Collapse all` controls for fast report review while opening high-priority groups by default.
- Build marker, response header, and `/health` report version `0.7.8`.

## v0.7.9 — Pause and resume scans

- Adds owner-authorized pause and resume controls for both queued and running scans.
- Active crawls pause only at safe page boundaries, keep their isolated browser context, and continue the same job without saving partial results.
- Paused time does not consume the scan watchdog or reported active scan duration.
- Stop remains available while paused, and cancellation wakes paused work immediately.
- The live progress UI exposes clear paused state, resume action, accessible pressed state, and frozen elapsed/ETA indicators.
- Build marker, response header, crawler user agent, and `/health` report version `0.7.9`.

## v0.8.0 — Durable queue recovery and resumable scan UX

- Restores active scan progress, pause/resume controls, and polling after a browser refresh.
- Paused scans expose an owner-only interim report built from completed page checks; interim data is clearly marked and cannot be shared as a finished report.
- Adds two-step deletion of completed or failed scans from History. Deletion is ownership-checked on the server and cascades through stored pages, issues, and share credentials.
- Uses PostgreSQL scan rows as durable jobs with atomic worker claims, expiring leases, heartbeats, attempt counters, and automatic recovery after Render restarts or worker loss.
- Recovered jobs are revalidated against SSRF protections before Chromium starts.
- Progress, interim report, pause, resume, cancellation, and deletion endpoints all enforce the scan owner on the server.
- Build marker, response header, crawler user agent, and `/health` report version `0.8.0`.

## v0.8.2 — Flow QA Engine (safe public mode)

- Adds a real browser-driven Flow QA phase after the page crawl.
- Executes a read-only public navigation journey, including a same-origin internal destination.
- Detects and exercises accessible mobile navigation controls at the mobile viewport.
- Executes only same-origin GET search forms with a synthetic query and verifies that the site exposes a response or empty state.
- Detects registration, sign-in, cart, checkout, payment, deletion, and unsubscribe controls but does not activate them in public safe mode.
- Adds a compact expandable Flow QA report with Action, Expected, Actual, Evidence, URL, and per-step status.
- Confirmed flow failures enter the prioritized issue list and affect the quality score; manual and not-applicable steps do not create false failures.
- Adds pause/cancellation checkpoints between flow actions and a dedicated `Testing flows` progress phase.
- Build marker, response header, crawler user agent, and `/health` report version `0.8.2`.

## v0.8.2 — Flow QA Engine: Home → Search → Product → Cart

- Adds an isolated commerce-style journey: Home → Search → Product → Add to Cart → Cart.
- Search is executed only when it is a safe same-origin GET flow.
- Add-to-cart is allowed only inside the disposable scan browser context; checkout, payment, messaging, deletion, unsubscribe, and purchase confirmation remain blocked.
- Each flow records explicit reproduction steps plus Expected and Actual results for every step.
- Product/cart discovery is semantic and URL-aware, with manual/not-applicable fallback when a site does not expose the required public controls.


## v0.9.1 — graceful scan budgets

- Flow QA runs before the large site crawl, so Home → Search → Product → Cart evidence is not lost on large sites.
- A scan now stops scheduling new pages before the hard worker timeout and saves the completed results instead of failing the whole scan.
- Reports distinguish `time_budget` from the page safety limit.
- `BUGHUNT_SCAN_TIME_BUDGET_MS` controls the graceful budget; the hard `BUGHUNT_SCAN_TIMEOUT_MS` remains a last-resort watchdog.
- `/health` exposes both values.


## v0.9.1 Adaptive Flow QA

BugHunt now profiles the public product before selecting a specialized flow instead of assuming every site is e-commerce. Education sites use a safe `Home → Courses → Search/Filter → Course → Enroll entry` journey. E-commerce/marketplace sites continue to use `Home → Search → Product → Cart`. SaaS/content/generic sites retain navigation, search, and mobile checks without reporting a missing cart as a defect. The report records the detected site type and confidence.


## v0.9 — Evidence & Replay

BugHunt now records Playwright tracing (DOM snapshots + screenshots), per-page video, screenshot evidence for pages with findings, and bounded console/network diagnostics. Artifacts are exposed only through the authenticated/shared report route. The default artifact directory is local and ephemeral; production should move this adapter to S3 or Cloudflare R2 before relying on long-term Replay retention.


## v0.9.3 — stable crawl ETA

- ETA is calculated from crawl time only; Chromium startup, discovery, and Flow QA are excluded.
- ETA is hidden until at least 4 pages (or two concurrency batches) provide a useful sample.
- ETA is capped by the remaining scan time budget and marked `budget` when the full crawl is unlikely to finish before the safe stop.
- Early scans show an explicit sampling indicator instead of a misleading multi-hour estimate.


## v0.9.3 — smooth live scan telemetry

- Elapsed is now a client-side monotonic timer that updates every second independently of backend polling.
- Progress events can no longer reset elapsed time backwards or make it jump.
- Checks and issue counters animate to new server values instead of snapping abruptly.
- ETA remains backend-derived because it depends on real crawl throughput.
