import { vi } from "vitest";

/**
 * Moves `Date.now` forward on demand, so a test reaches a product deadline
 * without waiting for it. Timers and child processes keep real time. Skip only
 * after the code under test has computed its deadline.
 */
export function skippableClock(): { skip(ms: number): void; restore(): void } {
  const now = Date.now.bind(Date);
  let skipped = 0;
  const spy = vi.spyOn(Date, "now").mockImplementation(() => now() + skipped);
  return {
    skip(ms) { skipped += ms; },
    restore() { spy.mockRestore(); },
  };
}

/** Skips `ms` shortly after this process first sends SIGTERM to `pid` or its group. */
export function skipAfterSigterm(pid: number, ms: number): { restore(): void } {
  const clock = skippableClock();
  const kill = process.kill.bind(process);
  let timer: NodeJS.Timeout | undefined;
  const spy = vi.spyOn(process, "kill").mockImplementation((target, signal) => {
    const result = kill(target, signal);
    if (timer === undefined && signal === "SIGTERM" && Math.abs(target) === pid) {
      // The caller sets its deadline right after the signal.
      timer = setTimeout(() => clock.skip(ms), 100);
    }
    return result;
  });
  return {
    restore() {
      clearTimeout(timer);
      spy.mockRestore();
      clock.restore();
    },
  };
}
