seccomp_profile.json comes from https://github.com/microsoft/playwright/blob/main/utils/docker/seccomp_profile.json under the Apache-2.0 license. Playwright copyright Microsoft Corporation. Official license: https://github.com/microsoft/playwright/blob/main/LICENSE

Local modification: allow the chroot syscall in seccomp so Chromium can chroot inside its user namespace with container capabilities dropped. This grants no host capability.
