export function createPauseControl() {
  let paused = false;
  let pausedAt = 0;
  let totalPausedMs = 0;
  const waiters = new Set();
  return {
    get paused() { return paused; },
    pause() {
      if (paused) return false;
      paused = true;
      pausedAt = Date.now();
      return true;
    },
    resume() {
      if (!paused) return false;
      totalPausedMs += Date.now() - pausedAt;
      paused = false;
      pausedAt = 0;
      for (const waiter of waiters) waiter.resolve();
      waiters.clear();
      return true;
    },
    pausedDurationMs() {
      return totalPausedMs + (paused ? Date.now() - pausedAt : 0);
    },
    async wait(signal) {
      if (!paused) return;
      await new Promise((resolve, reject) => {
        const waiter = { resolve: finish };
        const onAbort = () => finish(signal?.reason || new DOMException('Aborted', 'AbortError'), true);
        function finish(value, failed = false) {
          waiters.delete(waiter);
          signal?.removeEventListener('abort', onAbort);
          if (failed) reject(value); else resolve();
        }
        waiters.add(waiter);
        if (signal?.aborted) onAbort();
        else signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
  };
}
