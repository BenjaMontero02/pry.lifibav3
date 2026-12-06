import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const { createAwakeClock } = require("./awake-clock.js");

describe("createAwakeClock", () => {
  let clock;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-05T11:00:00Z"));
    clock = createAwakeClock({ tickMs: 5_000 });
  });

  afterEach(() => {
    clock.stop();
    vi.useRealTimers();
  });

  it("cuenta el tiempo despierto", () => {
    vi.advanceTimersByTime(60_000);
    expect(clock.read()).toBe(60_000);
  });

  it("no cuenta el tiempo suspendido", () => {
    vi.advanceTimersByTime(30_000);
    // La computadora se duerme 6 minutos: el reloj de pared salta, los latidos no corren.
    vi.setSystemTime(Date.now() + 6 * 60_000);
    const afterWake = clock.read();
    expect(afterWake).toBeGreaterThanOrEqual(30_000);
    expect(afterWake).toBeLessThanOrEqual(30_000 + clock.toleranceMs);

    vi.advanceTimersByTime(20_000);
    expect(clock.read()).toBe(afterWake + 20_000);
  });

  it("no retrocede si el reloj de pared se atrasa", () => {
    vi.advanceTimersByTime(10_000);
    vi.setSystemTime(Date.now() - 60_000);
    expect(clock.read()).toBe(10_000);
  });
});
