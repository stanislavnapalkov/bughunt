# BugHunt v0.9.5 — Core

BugHunt Core makes the default scan smaller, faster, and more trustworthy. The goal is simple: **paste a URL and see what is actually broken** without drowning in heuristic warnings.

## Default: Core

Core scans up to 100 internal pages (or `BUGHUNT_MAX_PAGES`, whichever is lower), uses an adaptive 4–5 page worker pool, skips Flow QA/video/trace, and executes **27 high-signal check types** only.

Findings are classified as:

- **Confirmed** — hard technical failures such as HTTP 4xx/5xx, uncaught JavaScript exceptions, insecure password/form behavior, and mixed content.
- **Likely** — strong automated signals that still deserve a quick human confirmation, such as broken images, failed requests, missing accessible names, mobile overflow, and placeholder links.
- **Recommendations** — useful hardening/SEO/performance guidance that should not be presented as a confirmed bug.
- **Manual review** — Deep QA heuristics that automation cannot responsibly call a bug by itself.

Core deliberately excludes noisy heuristics such as 44×44 tap-target failures, skip-link detection, exact H1 count, autofocus warnings, LCP/CLS lab guesses, and other checks that can create false positives. They remain available in Deep QA where appropriate.

## Deep QA

Deep QA keeps the broader v0.9 feature set:

- adaptive Flow QA journeys;
- longer stabilization;
- full heuristic catalog;
- screenshots;
- flow video;
- Playwright flow/site traces;
- richer console/network evidence.

## Speed controls

```env
BUGHUNT_DEFAULT_SCAN_MODE=core
BUGHUNT_CORE_TIME_BUDGET_MS=600000
BUGHUNT_MAX_PAGES=250
BUGHUNT_PAGE_CONCURRENCY=2
```

Core uses a 10-minute safety budget by default and a 100-page cap. Deep QA uses the normal global time/page limits.

## Validation

```bash
npm run check
node --test test/check-policy.test.mjs
```

The build/version marker is **v0.9.5** and `/health` returns `version: "0.9.5"`.
