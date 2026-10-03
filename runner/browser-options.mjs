// Keep the deployment probe and the scan engine on identical launch settings.
export function browserOptions(name) {
  return {
    headless: true,
    timeout: 20000,
    ...(name === 'chromium' ? {
      chromiumSandbox: true,
      args: ['--disable-background-networking', '--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'],
    } : {}),
  };
}
