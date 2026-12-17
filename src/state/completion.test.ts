import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { commitFile, GAME, gitSync, makeGame, type TestGame } from "../testing/game.ts";
import { Completion, workDone } from "./completion.ts";
import { type EventType, makeEvent } from "./events.ts";
import { busPaths } from "./paths.ts";

function workFile(test: TestGame, id: string, status: string): string {
  mkdirSync(join(test.repo, "docs", "work"), { recursive: true });
  return commitFile(
    test.repo,
    `docs/work/${id}.md`,
    `---\nid: ${id}\nstatus: ${status}\n---\n\nBody\n`,
  );
}

describe("commit completion", () => {
  it("lists work files that became done since the last complete commit on ok or skipped deploys", () => {
    const test = makeGame();
    const paths = busPaths(test.game.busDir);
    const completion = new Completion({ log: () => undefined, paths, repo: test.repo });
    const record = (type: EventType, sha: string): string[] | null => {
      const work = completion.work(type, sha);
      completion.record(makeEvent({ appId: GAME, at: "x", detail: "", work }, type, sha));
      return work;
    };
    workFile(test, "dk-0001", "approved");
    const base = workFile(test, "dk-0003", "done");
    // The first complete commit has no known base.
    record("push", base);
    record("ci_success", base);
    expect(record("deploy_success", base)).toBeNull();
    expect(readFileSync(paths.lastCompleteSha, "utf8")).toBe(`${base}\n`);
    workFile(test, "dk-0001", "done");
    workFile(test, "dk-0002", "done");
    workFile(test, "dk-0004", "approved");
    const head = gitSync(test.repo, "rev-parse", "HEAD");
    expect(record("push", head)).toBeNull();
    expect(record("deploy_failure", head)).toBeNull();
    expect(record("deploy_skipped", head)).toEqual(["dk-0001", "dk-0002"]);
    // A restarted runner reads the last complete commit back.
    const restarted = new Completion({ log: () => undefined, paths, repo: test.repo });
    expect(restarted.work("deploy_success", head)).toEqual(["dk-0001", "dk-0002"]);
  });

  it("is null for an unknown base and [] when nothing became done", () => {
    const test = makeGame();
    const base = workFile(test, "dk-0001", "done");
    const head = commitFile(test.repo, "README.md", "changed\n");
    expect(workDone(test.repo, base, head)).toEqual([]);
    expect(workDone(test.repo, "f".repeat(40), head)).toBeNull();
  });
});
