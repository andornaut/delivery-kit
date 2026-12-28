import { describe, expect, it } from "vitest";

import type { ExecResult } from "../../lib/exec.ts";
import { FIXTURE_GITHUB } from "../../testing/fixtures.ts";
import { makeProject, testContext } from "../../testing/project.ts";
import { commitDescends, listAll } from "./ci-source.ts";

const SHA = "c".repeat(40);
/** A later commit on the delivered branch. */
const LATER = "e".repeat(40);

describe("listAll", () => {
  function pages(total: number, sizes: number[]) {
    const requested: string[] = [];
    const get = (path: string) => {
      requested.push(path);
      const size = sizes.shift() ?? 0;
      return Promise.resolve({
        jobs: Array.from({ length: size }, (_, index) => ({
          conclusion: "success",
          name: `j${index}`,
          status: "completed",
        })),
        total_count: total,
      });
    };
    return { get, requested };
  }

  it("reads every page of a listing", async () => {
    const { get, requested } = pages(250, [100, 100, 50]);
    const rows = await listAll(get, "repos/o/r/actions/runs/1/attempts/1/jobs", "jobs");
    expect(rows).toHaveLength(250);
    expect(requested.map((path) => path.split("?")[1])).toEqual([
      "per_page=100&page=1",
      "per_page=100&page=2",
      "per_page=100&page=3",
    ]);
  });

  it("rejects a changed total even when the rows add up to the last page's total", async () => {
    const { get } = pages(150, [100, 20]);
    const changed = async (path: string) => ({
      ...(await get(path)),
      total_count: path.endsWith("page=1") ? 150 : 120,
    });
    await expect(listAll(changed, "x", "jobs")).rejects.toThrow("incomplete GitHub jobs listing");
  });

  it("rejects an oversized page even when its row count matches the total", async () => {
    await expect(listAll(pages(101, [101]).get, "x", "jobs")).rejects.toThrow(
      "incomplete GitHub jobs listing",
    );
  });

  it("fails closed on a listing that disagrees with its total or exceeds ten pages", async () => {
    await expect(listAll(pages(150, [100, 20]).get, "x", "jobs")).rejects.toThrow(
      "incomplete GitHub jobs listing",
    );
    await expect(listAll(pages(1001, [100]).get, "x", "jobs")).rejects.toThrow(
      "GitHub lists 1001 jobs, more than 1000",
    );
    await expect(
      listAll(() => Promise.resolve({ jobs: "none", total_count: 0 }), "x", "jobs"),
    ).rejects.toThrow("malformed GitHub jobs listing");
  });
});

describe("commitDescends", () => {
  function check(local: number, comparison: unknown = {}) {
    const requested: string[] = [];
    const exec = (): Promise<ExecResult> =>
      Promise.resolve({ status: local, stderr: "", stdout: "" });
    const context = testContext(makeProject(), { exec });
    const get = (path: string) => {
      requested.push(path);
      return Promise.resolve(comparison);
    };
    return { descends: () => commitDescends(context, get, SHA, LATER), requested };
  }

  it("answers from Git in the project checkout when it has both commits", async () => {
    for (const [status, expected] of [
      [0, true],
      [1, false],
    ] as const) {
      const { descends, requested } = check(status);
      // eslint-disable-next-line no-await-in-loop
      expect(await descends()).toBe(expected);
      expect(requested).toEqual([]);
    }
  });

  it("asks GitHub for a commit the checkout does not have", async () => {
    const ahead = { behind_by: 0, merge_base_commit: { sha: SHA }, status: "ahead" };
    const local = check(128, ahead);
    expect(await local.descends()).toBe(true);
    expect(local.requested).toEqual([
      `repos/${FIXTURE_GITHUB}/compare/${SHA}...${LATER}?per_page=1`,
    ]);
    expect(await check(128, { ...ahead, status: "diverged" }).descends()).toBe(false);
    expect(await check(128, { ...ahead, merge_base_commit: { sha: LATER } }).descends()).toBe(
      false,
    );
    await expect(check(128, { status: 3 }).descends()).rejects.toThrow(
      "malformed GitHub comparison",
    );
  });
});
