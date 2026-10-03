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
