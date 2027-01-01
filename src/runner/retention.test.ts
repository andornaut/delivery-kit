import { existsSync, mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, it } from "vitest";

import { writeLines } from "../lib/files.ts";
import { writeRecheck } from "../state/ci-recheck.ts";
import { writePushIntent } from "../state/push-intent.ts";
import { makeProject, manualClock, testContext } from "../testing/project.ts";
import { dailyRetention, pruneRecords, RETENTION_DAYS } from "./retention.ts";

const NOW = 1_800_000_000;
const DAY = 86_400;
const sha = (digit: string): string => digit.repeat(40);

function setup() {
  const clock = manualClock(NOW);
  const context = testContext(makeProject(), { clock });
  const { ciDir, deployDir, gateFailedDir, gateLogsDir } = context.paths;
  for (const directory of [ciDir, deployDir, gateFailedDir, gateLogsDir]) {
    mkdirSync(directory, { recursive: true });
  }
  const record = (file: string, days: number, text = "x\n"): void => {
    writeFileSync(file, text);
    utimesSync(file, NOW - days * DAY, NOW - days * DAY);
  };
  return { clock, context, paths: context.paths, record };
}

it("removes a commit's records once the newest is older than the retention", () => {
  const { context, paths, record } = setup();
  const [old, recent] = [RETENTION_DAYS + 1, RETENTION_DAYS - 1];
  for (const suffix of ["json", "lock", "log", "status"]) {
    record(join(paths.ciDir, `${sha("a")}.${suffix}`), old);
    record(join(paths.ciDir, `${sha("b")}.${suffix}`), suffix === "status" ? recent : old);
  }
  record(join(paths.ciDir, "recheck.lock"), old);
  for (const suffix of ["abandoned", "completed", "skipped", "superseded"]) {
    record(join(paths.deployDir, `${sha("a")}.${suffix}`), old);
  }
  record(join(paths.gateFailedDir, sha("a")), old);
  record(join(paths.gateFailedDir, sha("b")), recent);
  const logs = join(paths.gateLogsDir, `gate-${sha("a").slice(0, 12)}`);
  mkdirSync(join(logs, "attempt.1"), { recursive: true });
  utimesSync(logs, NOW - old * DAY, NOW - old * DAY);

  pruneRecords(context);
  expect(readdirSync(paths.ciDir).sort()).toEqual([
    ...["json", "lock", "log", "status"].map((suffix) => `${sha("b")}.${suffix}`),
    "recheck.lock",
  ]);
  expect(readdirSync(paths.deployDir)).toEqual([]);
  expect(readdirSync(paths.gateFailedDir)).toEqual([sha("b")]);
  expect(readdirSync(paths.gateLogsDir)).toEqual([]);
  expect(context.lines).toEqual([
    "info removed records older than 30 days: CI 1, deployment 1, gate failure 1, gate log 1",
  ]);
});

it("keeps the latest and every unfinished record whatever its age", () => {
  const { context, paths, record } = setup();
  const old = RETENTION_DAYS * 10;
  const pending = (digit: string) => JSON.stringify({ attempt: "1", schema: 2, sha: sha(digit) });
  writeLines(paths.lastPushSha, sha("1"));
  writeLines(paths.lastDeploySha, sha("2"));
  writeLines(paths.lastDeploySkippedSha, sha("3"));
  writeLines(paths.lastCompleteSha, sha("4"));
  writeLines(paths.deployPending, pending("5"));
  record(join(paths.deployDir, "prepared.json"), old, pending("6"));
  writePushIntent(paths, { deploy: false, gated: false, key: "1", sha: sha("8") });
  writeRecheck(paths, { schema: 1, sha: sha("9"), state: "pending" });
  for (const digit of ["1", "2", "3", "4", "5", "6", "8", "9"]) {
    record(join(paths.ciDir, `${sha(digit)}.status`), old, "success\n");
  }
  record(join(paths.ciDir, `${sha("7")}.status`), old, "running\n");
  const logs = join(paths.gateLogsDir, `gate-${sha("1").slice(0, 12)}`);
  mkdirSync(logs);
  utimesSync(logs, NOW - old * DAY, NOW - old * DAY);
  const before = readdirSync(paths.ciDir);
  pruneRecords(context);
  expect(readdirSync(paths.ciDir)).toEqual(before);
  expect(existsSync(join(paths.deployDir, "prepared.json"))).toBe(true);
  expect(existsSync(logs)).toBe(true);
  expect(context.lines).toEqual([]);
});

it("keeps old records when it cannot identify every protected commit", () => {
  const { context, paths, record } = setup();
  const old = join(paths.gateFailedDir, sha("a"));
  record(old, RETENTION_DAYS + 1);
  for (const file of [
    paths.lastPushSha,
    paths.deployPending,
    join(paths.deployDir, "prepared.json"),
    join(paths.ciDir, `${sha("b")}.status`),
  ]) {
    mkdirSync(file);
    pruneRecords(context);
    expect(existsSync(old), file).toBe(true);
    rmSync(file, { recursive: true });
  }
  for (const file of [paths.lastCompleteSha, paths.pushIntent, join(paths.ciDir, "recheck.json")]) {
    writeLines(file, "{}");
    pruneRecords(context);
    expect(existsSync(old), file).toBe(true);
    rmSync(file);
  }
  pruneRecords(context);
  expect(existsSync(old)).toBe(false);
});

it("removes nothing while a deployment record is unreadable", () => {
  const { context, paths, record } = setup();
  writeLines(paths.deployPending, "{");
  record(join(paths.gateFailedDir, sha("a")), RETENTION_DAYS + 1);
  pruneRecords(context);
  expect(readdirSync(paths.gateFailedDir)).toHaveLength(1);
  pruneRecords(context);
  rmSync(paths.deployPending);
  pruneRecords(context);
  expect(context.lines).toEqual([
    expect.stringMatching(/^warning old records not removed: .*; the next day tries again$/u),
    expect.stringMatching(/^debug old records not removed: /u),
    "info removing old records works again after 2 failures",
    expect.stringMatching(/^info removed records older than 30 days: /u),
  ]);
});

it("runs at the start and then once a day", () => {
  const { clock, context, paths, record } = setup();
  const prune = dailyRetention(context);
  record(join(paths.gateFailedDir, sha("b")), RETENTION_DAYS + 1);
  prune();
  expect(readdirSync(paths.gateFailedDir)).toEqual([]);
  record(join(paths.gateFailedDir, sha("a")), RETENTION_DAYS + 1);
  clock.time = NOW + DAY - 1;
  prune();
  expect(readdirSync(paths.gateFailedDir)).toHaveLength(1);
  clock.time = NOW + DAY;
  prune();
  expect(readdirSync(paths.gateFailedDir)).toEqual([]);
});
