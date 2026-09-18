import test from 'node:test';
import assert from 'node:assert/strict';
import { createPauseControl } from '../server/pause-control.mjs';

test('pause control blocks until resumed and tracks paused time', async () => {
  const pause = createPauseControl();
  assert.equal(pause.pause(), true);
  let released = false;
  const waiting = pause.wait().then(() => { released = true; });
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(released, false);
  assert.ok(pause.pausedDurationMs() >= 10);
  assert.equal(pause.resume(), true);
  await waiting;
  assert.equal(released, true);
  assert.equal(pause.paused, false);
});

test('pause wait rejects immediately when the scan is cancelled', async () => {
  const pause = createPauseControl();
  const controller = new AbortController();
  const reason = new Error('cancelled');
  pause.pause();
  const waiting = pause.wait(controller.signal);
  controller.abort(reason);
  await assert.rejects(waiting, (error) => error === reason);
});
