import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

const SCRIPT = join(resolve(dirname(fileURLToPath(import.meta.url))), "hosted-commits.mjs");

it("lists the commit and each release since its hosted code last changed", () => {
  const repo = mkdtempSync(join(tmpdir(), "hosted-commits-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
      cwd: repo,
      encoding: "utf8",
    }).trim();
  const commit = (path: string, tag?: string): string => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), `${Math.random()}\n`);
    git("add", "-A");
    git("commit", "-qm", path);
    if (tag !== undefined) {
      git("tag", "-a", tag, "-m", tag);
    }
    return git("rev-parse", "HEAD");
  };
  const hosted = (sha: string): string[] =>
    execFileSync(process.execPath, [SCRIPT, sha], { cwd: repo, encoding: "utf8" })
      .trim()
      .split("\n");
  git("init", "-q");
  const first = commit(".github/actions/admission/action.mjs", "v9.0.0");
  const second = commit(".github/workflows/cloudflare-delivery.yml", "v10.0.0");
  const third = commit("src/cli.ts", "v11.0.0");
  const unreleased = commit(".github/actions/admission/action.test.mjs");
  expect(hosted(unreleased)).toEqual([second, third, unreleased]);
  expect(hosted(third)).toEqual([second, third]);
  expect(hosted(first)).toEqual([first]);
  const renumbered = commit("src/cli.ts", "v0.33.0");
  expect(hosted(renumbered)).toEqual([second, third, renumbered]);
  const changed = commit(".github/cloudflare-delivery/workflow.mjs");
  expect(hosted(changed)).toEqual([changed]);
  expect(spawnSync(process.execPath, [SCRIPT, "HEAD"], { cwd: repo }).status).not.toBe(0);
});
