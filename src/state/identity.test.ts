import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "vitest";

import { readIdentity, recordIdentity } from "./identity.ts";
import { busPaths } from "./paths.ts";

function bus() {
  const paths = busPaths(mkdtempSync(join(tmpdir(), "delivery-kit-identity-")));
  writeFileSync(paths.runnerLock, "");
  return paths;
}

it("writes one runner record, binds its token into runner.lock and drops the 15.x identity", () => {
  const paths = bus();
  writeFileSync(paths.legacyIdentity, JSON.stringify({ pid: 1, token: "old" }));
  recordIdentity(paths, {
    cliPath: "/t/dist/cli.js",
    cliSha256: "a".repeat(64),
    config: null,
    pid: 42,
    sourceCommit: null,
    startedNs: 1_800_000_000_000_000_000n,
    toolRoot: "/t",
    version: "16.0.0",
  });
  const record = JSON.parse(readFileSync(paths.runnerJson, "utf8"));
  expect(record).toEqual({
    cli_path: "/t/dist/cli.js",
    cli_sha256: "a".repeat(64),
    config: null,
    config_sha256: null,
    notify: null,
    pid: 42,
    schema: 2,
    source_commit: null,
    started_at: "2027-01-15T08:00:00Z",
    started_ns: 1_800_000_000_000_000_000,
    state_dir: paths.dir,
    token: expect.stringMatching(/^42:1800000000000000000:/u),
    tool_root: "/t",
    version: "16.0.0",
  });
  expect(readFileSync(paths.runnerLock, "utf8")).toBe(`${record.token}\n`);
  expect(existsSync(paths.legacyIdentity)).toBe(false);
  expect(readIdentity(paths)).toMatchObject({
    started_ns: 1_800_000_000_000_000_000n,
    token: record.token,
  });
});

it("reads the identity of a bus a 15.x runner wrote", () => {
  const paths = bus();
  writeFileSync(paths.runnerJson, JSON.stringify({ cliPath: "/cli.js", pid: 7, schema: 1 }));
  expect(readIdentity(paths)).toEqual({ cliPath: "/cli.js", pid: 7, schema: 1 });
  writeFileSync(
    paths.legacyIdentity,
    '{"pid": 7, "started_ns": 1800000000000000001, "token": "t"}',
  );
  expect(readIdentity(paths)).toEqual({
    pid: 7,
    started_ns: 1_800_000_000_000_000_001n,
    token: "t",
  });
});
