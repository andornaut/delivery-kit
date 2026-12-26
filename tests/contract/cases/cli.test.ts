// The shared CLI conventions through the built bundle: the version identity and a check that
// stays local.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { expect } from "vitest";

import { projectCommand, bareCommand, execute } from "../lib/adapter.ts";
import { contract, suite, workspaces } from "../lib/cases.ts";
import { KIT_ROOT } from "../lib/workspace.ts";

suite("cli", () => {
  const workspace = workspaces();

  contract(
    "--version --format json names the schema, version and running bundle digest",
    async () => {
      const ws = workspace();
      const result = await execute(bareCommand(ws, ["--version", "--format", "json"]));
      expect(result).toMatchObject({ code: 0, stderr: "" });
      const { version } = JSON.parse(readFileSync(join(KIT_ROOT, "package.json"), "utf8")) as {
        version: string;
      };
      const digest = createHash("sha256")
        .update(readFileSync(join(KIT_ROOT, "dist", "cli.js")))
        .digest("hex");
      expect(result.stdout).toBe(`{"schema":1,"distSha256":"${digest}","version":"${version}"}\n`);
      expect((await execute(bareCommand(ws, ["--version"]))).stdout).toBe(`${version}\n`);
    },
  );

  contract("check reads only Git settings and the project list, nothing remote", async () => {
    const ws = workspace();
    ws.config = { schema: 1, cron: "0 * * * *", gate: ["true"], loadLimit: 24 };
    const result = await execute(projectCommand(ws, ["check"]));
    expect(result.code, result.stderr).toBe(0);
    // The lookups ran, so the empty lists below are not an idle fake.
    expect(ws.calls("git").length).toBeGreaterThan(0);
    expect(ws.effects()).toEqual([]);
    const calls = ws.coordinationKitCalls();
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every(({ args }) => args.includes("--version") || args.includes("session"))).toBe(
      true,
    );
  });
});
