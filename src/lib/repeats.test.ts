import { expect, it } from "vitest";

import { nextTry, Repeats } from "./repeats.ts";

it("shows the first failure of a run and each new cause, then counts the run at its end", () => {
  const lines: string[] = [];
  const repeats = new Repeats((message, level = "info") => {
    lines.push(`${level} ${message}`);
  });
  expect(["down", "down", "denied", "denied"].map((cause) => repeats.level("push", cause))).toEqual(
    ["warning", "debug", "warning", "debug"],
  );
  // Another run counts for itself, at the level its first failure needs.
  expect(repeats.level("control", "denied", "error")).toBe("error");
  repeats.end("push", "the push");
  repeats.end("push", "the push");
  repeats.end("control", "delivery control");
  expect(lines).toEqual([
    "info the push works again after 4 failures",
    "info delivery control works again after 1 failure",
  ]);
  expect(repeats.level("push", "denied")).toBe("warning");
});

it.each([
  ["failed to connect after 21 ms", "failed to connect after 134 ms"],
  ["closed by 140.82.112.3 port 22", "closed by 140.82.114.4 port 22"],
  ["connect to 2606:50c0:8000::153 port 22", "connect to 2606:50c0:8003::153 port 22"],
  ["open '/bus/.push.42.0123456789ab.tmp'", "open '/bus/.push.42.ba9876543210.tmp'"],
])("takes one cause for a repeat whatever its wait, address or temporary file: %s", (...causes) => {
  const repeats = new Repeats(() => undefined);
  const levels = [...causes, "HTTP 502", "HTTP 503"].map((cause) => repeats.level("run", cause));
  expect(levels).toEqual(["warning", "debug", "warning", "warning"]);
});

it("ends a run without a line when nothing is named", () => {
  const lines: string[] = [];
  const repeats = new Repeats((message) => {
    lines.push(message);
  });
  repeats.level("held", "");
  repeats.end("held");
  expect([lines, repeats.level("held", "")]).toEqual([[], "warning"]);
});

it("states a wait in seconds or minutes", () => {
  expect([5, 119, 120, 160, 300].map(nextTry)).toEqual([
    "next try in 5 s",
    "next try in 119 s",
    "next try in 2 min",
    "next try in 3 min",
    "next try in 5 min",
  ]);
});
