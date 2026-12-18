// CLEANUP (added 2026-12-17): remove with migration.ts once every Delivery Kit root has started an
// 18.x runner, which rewrites older control and request records.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { readDeliveryControl } from "./control.ts";
import { migrateLegacyBus } from "./migration.ts";
import { busPaths } from "./paths.ts";
import { parseRequestReceipt, receiptStem } from "./request-receipts.ts";

const NOW = "2026-12-17T12:00:00.000Z";
const now = (): string => NOW;
const HEAD = "0123456789abcdef0123456789abcdef01234567";

function bus(): string {
  const dir = mkdtempSync(join(tmpdir(), "delivery-migration-"));
  mkdirSync(join(dir, "requests"));
  return dir;
}

/** A control record in the older shape: a desired record that names a requester. */
function legacyControl(dir: string, requester: string | null = "operator"): void {
  writeFileSync(
    busPaths(dir).deliveryControl,
    `${JSON.stringify(
      {
        activities: {},
        desired: {
          reason: "paused for review",
          requester,
          state: "paused",
          revision: 3,
          updatedAt: "2026-11-01T08:00:00.000Z",
        },
        lastFailure: null,
        observed: {
          runnerToken: "token-1",
          sha: null,
          state: "stopped",
          updatedAt: "2026-11-02T08:00:00.000Z",
        },
        revision: 5,
        schema: 1,
      },
      null,
      2,
    )}\n`,
  );
}

/** A receipt in the older shape: named by its request ID, with `id` and `departure_exit`. */
function legacyReceipt(dir: string, id: string, fields: Record<string, unknown>): string {
  const path = join(busPaths(dir).requestsDir, `${id}.json`);
  writeFileSync(path, `${JSON.stringify({ head: HEAD, id, ...fields })}\n`);
  return path;
}

function receipt(dir: string, key: string): ReturnType<typeof parseRequestReceipt> {
  const stem = receiptStem(key);
  const text = readFileSync(join(busPaths(dir).requestsDir, `${stem}.json`), "utf8");
  return parseRequestReceipt(text, stem);
}

function snapshot(dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const name of readdirSync(busPaths(dir).requestsDir)) {
    files[name] = readFileSync(join(busPaths(dir).requestsDir, name), "utf8");
  }
  files.control = readFileSync(busPaths(dir).deliveryControl, "utf8");
  return files;
}

describe("migrateLegacyBus", () => {
  it("clears a named requester as the desired-state writer would, keeping state and reason", () => {
    const dir = bus();
    legacyControl(dir);
    expect(migrateLegacyBus(now, dir)).toEqual({
      migrated: [busPaths(dir).deliveryControl],
      problems: [],
    });
    expect(readDeliveryControl({ dir })).toMatchObject({
      desired: {
        reason: "paused for review",
        requester: null,
        revision: 6,
        state: "paused",
        updatedAt: NOW,
      },
      observed: { runnerToken: "token-1", state: "stopped" },
      revision: 6,
    });
  });

  it("renames finished, started and rejected receipts to their key's SHA-256", () => {
    const dir = bus();
    const finished = legacyReceipt(dir, "app-0001-oneoff-1a2b3c", {
      completion: "departure flow only",
      departure_exit: 0,
      state: "finished",
    });
    const started = legacyReceipt(dir, "latest-20261201-abcdef", { state: "started" });
    const rejected = legacyReceipt(dir, "user-oneoff-20261202", {
      reason: "main has no deliverable change",
      state: "rejected",
    });
    const result = migrateLegacyBus(now, dir);
    expect(result.problems).toEqual([]);
    expect([...result.migrated].sort()).toEqual([finished, started, rejected].sort());
    expect([finished, started, rejected].some((path) => existsSync(path))).toBe(false);
    expect(receipt(dir, "app-0001-oneoff-1a2b3c")).toEqual({
      completion: "departure flow only",
      delivery_exit: 0,
      head: HEAD,
      key: "app-0001-oneoff-1a2b3c",
      state: "finished",
    });
    expect(receipt(dir, "latest-20261201-abcdef")).toEqual({
      head: HEAD,
      key: "latest-20261201-abcdef",
      state: "started",
    });
    expect(receipt(dir, "user-oneoff-20261202")).toEqual({
      head: HEAD,
      key: "user-oneoff-20261202",
      reason: "main has no deliverable change",
      state: "rejected",
    });
  });

  it("renames a receipt already in the current shape but still named by its request ID", () => {
    const dir = bus();
    const fields = { completion: "deployed", delivery_exit: 0, head: HEAD, state: "finished" };
    const current = join(busPaths(dir).requestsDir, "oneoff-7.json");
    writeFileSync(current, `${JSON.stringify({ ...fields, key: "oneoff-7" })}\n`);
    const other = join(busPaths(dir).requestsDir, "oneoff-8.json");
    writeFileSync(other, `${JSON.stringify({ ...fields, key: "oneoff-9" })}\n`);
    const mixed = join(busPaths(dir).requestsDir, "oneoff-10.json");
    writeFileSync(mixed, `${JSON.stringify({ ...fields, departure_exit: 0, key: "oneoff-10" })}\n`);
    const result = migrateLegacyBus(now, dir);
    expect(result.migrated).toEqual([current]);
    expect([...result.problems].sort()).toEqual(
      [mixed, other].map((path) => `${path}: not migrated: not a receipt named by its request ID`),
    );
    expect(existsSync(current)).toBe(false);
    expect(receipt(dir, "oneoff-7")).toEqual({ ...fields, key: "oneoff-7" });
    expect([other, mixed].every((path) => existsSync(path))).toBe(true);
  });

  it("changes nothing on a second run and finishes a rename interrupted after the write", () => {
    const dir = bus();
    legacyControl(dir);
    const path = legacyReceipt(dir, "oneoff-1", { departure_exit: 1, state: "finished" });
    const legacy = readFileSync(path, "utf8");
    migrateLegacyBus(now, dir);
    const migrated = snapshot(dir);
    expect(migrateLegacyBus(() => "2026-12-18T00:00:00.000Z", dir)).toEqual({
      migrated: [],
      problems: [],
    });
    expect(snapshot(dir)).toEqual(migrated);
    writeFileSync(path, legacy);
    expect(migrateLegacyBus(now, dir)).toEqual({ migrated: [path], problems: [] });
    expect(snapshot(dir)).toEqual(migrated);
  });

  it("reports and keeps a record it cannot rewrite", () => {
    const dir = bus();
    writeFileSync(busPaths(dir).deliveryControl, "{");
    const unparsable = join(busPaths(dir).requestsDir, "broken.json");
    writeFileSync(unparsable, "{");
    const renamed = legacyReceipt(dir, "other", { state: "finished" });
    const stale = legacyReceipt(dir, "taken", { departure_exit: 0, state: "finished" });
    const target = join(busPaths(dir).requestsDir, `${receiptStem("taken")}.json`);
    writeFileSync(target, `${JSON.stringify({ head: HEAD, key: "taken", state: "pending" })}\n`);
    const moved = join(busPaths(dir).requestsDir, "moved.json");
    writeFileSync(moved, readFileSync(renamed, "utf8"));
    const result = migrateLegacyBus(now, dir);
    expect(result.migrated).toEqual([renamed]);
    expect(result.problems).toHaveLength(4);
    expect(result.problems).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/delivery-control\.json: not migrated: /u),
        expect.stringMatching(/broken\.json: not migrated: /u),
        expect.stringMatching(/moved\.json: not migrated: not a receipt named by its request ID/u),
        `${stale}: not migrated: ${target} already holds a different receipt`,
      ]),
    );
    expect([unparsable, stale, moved].every((path) => existsSync(path))).toBe(true);
    expect(readFileSync(busPaths(dir).deliveryControl, "utf8")).toBe("{");
  });

  it("takes no lock and changes nothing on a current bus", () => {
    const empty = mkdtempSync(join(tmpdir(), "delivery-migration-"));
    expect(migrateLegacyBus(now, empty)).toEqual({ migrated: [], problems: [] });
    expect(readdirSync(empty)).toEqual([]);
    const dir = bus();
    legacyControl(dir, null);
    const current = join(busPaths(dir).requestsDir, `${receiptStem("k")}.json`);
    writeFileSync(current, `${JSON.stringify({ head: HEAD, key: "k", state: "pending" })}\n`);
    const before = snapshot(dir);
    expect(migrateLegacyBus(now, dir)).toEqual({ migrated: [], problems: [] });
    expect(snapshot(dir)).toEqual(before);
    expect(readdirSync(dir).sort()).toEqual(["delivery-control.json", "requests"]);
  });
});
