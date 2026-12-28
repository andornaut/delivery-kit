import { getEventListeners } from "node:events";

import { afterEach, describe, expect, it, vi } from "vitest";

import { sleepMs } from "./clock.ts";

describe("sleepMs", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("removes each elapsed sleep's listener from the shared runner signal", async () => {
    vi.useFakeTimers();
    const { signal } = new AbortController();
    const first = sleepMs(10, signal);
    const second = sleepMs(20, signal);
    vi.advanceTimersByTime(10);
    await first;
    expect(getEventListeners(signal, "abort")).toHaveLength(1);
    vi.advanceTimersByTime(10);
    await second;
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
  });

  it("clears a pending timer on abort and skips later sleeps", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const pending = sleepMs(1000, controller.signal);
    controller.abort();
    await pending;
    await sleepMs(1000, controller.signal);
    expect(vi.getTimerCount()).toBe(0);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });
});
