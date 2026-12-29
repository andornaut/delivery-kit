import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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

it("clears the old lock token even when the new runner record cannot be written", () => {
  const paths = bus();
  writeFileSync(paths.runnerLock, "previous\n");
  const broken = { ...paths, runnerJson: join(paths.dir, "missing", "runner.json") };
  expect(() =>
    recordIdentity(broken, {
      cliPath: "/t/dist/cli.js",
      config: null,
      pid: 42,
      sourceCommit: null,
      toolRoot: "/t",
      version: "16.0.0",
    }),
  ).toThrow(/ENOENT/u);
  expect(readFileSync(paths.runnerLock, "utf8")).toBe("");
});

it("writes one runner record and binds its token into runner.lock", () => {
  const paths = bus();
  recordIdentity(paths, {
    cliPath: "/t/dist/cli.js",
    cliSha256: "a".repeat(64),
    config: null,
    pid: 42,
    sourceCommit: null,
    startedMs: 1_800_000_000_000,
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
    protocol: 1,
    schema: 2,
    source_commit: null,
    started_at: "2027-01-15T08:00:00Z",
    state_dir: paths.dir,
    token: expect.stringMatching(/^42:[0-9a-f-]{36}$/u),
    tool_root: "/t",
    version: "16.0.0",
  });
  expect(readFileSync(paths.runnerLock, "utf8")).toBe(`${record.token}\n`);
  expect(readIdentity(paths)).toEqual(record);
});
