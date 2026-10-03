# Render deployment gate

This is the new private runner for the BugHunt Site, separate from the legacy
application on the repository's main branch. Source branch: `fresh/browser-runner`.

## Configure a separate Docker web service

- Repository: `https://github.com/stanislavnapalkov/bughunt`
- Branch: `fresh/browser-runner`
- Root directory: `runner`
- Docker context: `.`; Dockerfile: `./Dockerfile`
- Region: Oregon; instances: one; auto-deploy: off during validation.
- Start command: keep Dockerfile CMD. It runs the browser preflight first.
- Health check: use the default TCP check. `/health` is bearer-authenticated.
- Runtime secrets: `RUNNER_TOKEN` (32+ random characters), `ARTIFACT_KEY`
  (exactly 64 hexadecimal characters). Never put them in Git or chat.
- `ALLOWED_ORIGINS`: explicit HTTPS origins owned by or authorized for the operator.
- `DATA_DIR=/data`; bind to Render's `PORT` on `0.0.0.0` (already implemented).
- Persistent disk mounted at `/data`, writable by image user `pwuser`.

## Gates before enabling the Site integration

1. Choose and approve paid compute and persistent disk pricing. Free ephemeral
   storage does not meet restart persistence requirements; do not enable scans
   there as if they were durable.
2. The host must run Chromium with `chromiumSandbox: true`. The image preflight
   launches Chromium, Firefox and WebKit with the same options as the engine,
   tests axe against a local fixture, and checks screenshot/video/trace output.
   It never visits external sites. Failure prevents the HTTP listener starting.
3. Docker Compose's seccomp, limits and filesystem flags are not automatically
   applied by Render. Verify actual isolation on the host. Do not fix a sandbox
   failure with `--no-sandbox` or by running as root. If host restrictions prevent
   the probe from passing, use a host that supports the required sandbox.
4. Verify persistent-directory ownership without making the service root, then
   check restart recovery, cancellation and encrypted artifact readback.
5. Only after those checks, configure `BUGHUNT_RUNNER_URL` and
   `BUGHUNT_RUNNER_TOKEN` in the Site's server environment and redeploy the Site.

The preflight verifies browser plumbing, not the complete scanner or Render
compatibility. CI uses network-disabled local fixtures. A real authorized scan
and host lifecycle tests are still required. No full platform or public
arbitrary-target isolation claim is made.

## Compatibility probe observed on 2026-10-03

- Render service: `bughunt-browser-runner` (`srv-db0nc3navr4c738ghvcg`).
- Deployment: `dep-db0nc3vavr4c738gi09g`, source `e694faffb2ad0956fa4beeea38862c7ee6f65d2a`.
- Free Oregon instance: 0.1 CPU / 512 MB; auto-deploy off.
- Probe-only Docker command: `node preflight.mjs`. No server listener,
  credentials, allowed origins, or real scan targets were configured.
- Logs confirmed all fixture checks passed:
  Chromium 153.0.8010.12 at 21:40:50 UTC;
  Firefox 155.0 at 21:42:13 UTC;
  WebKit 26.6 at 21:42:37 UTC.
- Render reports "Application exited early" because this one-shot command exits
  after its checks instead of running a web server. This is not a live scan API.
- Chromium used unchanged `chromiumSandbox: true` and a non-root image user.
  This proves the tested browser startup/artifact path, not all production
  isolation guarantees or external-site behavior.

Next: obtain approval for paid compute and durable storage, configure runtime
secrets and authorized origins, restore the Dockerfile CMD, and verify the
persistent volume and full job lifecycle before connecting the Site.
Proposed pilot: one 1-CPU / 2-GB instance ($25/month displayed in Dashboard)
plus 1-GB disk ($0.25/month at current published rate), before taxes and any
usage-based charges. No paid upgrade has been made.

## Free pilot (user selected Free on 2026-10-03)

No paid compute or disk is authorized. Use the existing Free service, keep
auto-deploy off, and restore Dockerfile CMD after the one-shot compatibility
probe. Set STORAGE_MODE=ephemeral explicitly. Jobs and artifacts may disappear
on sleep/restart/redeploy; this does not satisfy durable recovery requirements.
The Site retains report JSON once it has retrieved it; binary evidence remains
on this ephemeral runner and must be downloaded before expiry/restart.

DEMO_ORIGIN may enable a fixed, public /demo fixture with one intentional empty
button. It contains no user data and grants no unauthenticated scan API access.
Initially allow only the runner's own HTTPS origin for this demo. Add an external
origin only after the operator authorizes its use. All scan routes still require
the bearer token and enforce the explicit origin list and SSRF policy.

This free pilot supersedes the paid-storage requirement only for a clearly
labelled ephemeral trial, not for production persistence or public multi-tenancy.
