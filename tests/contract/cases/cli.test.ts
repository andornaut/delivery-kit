// The shared CLI conventions through the built bundle: the version identity and several apps for
// status and check.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { expect } from "vitest";

import { bareCommand, deliveryConfig, execute } from "../lib/adapter.ts";
import { contract, EXIT_REFUSED, suite, workspaces } from "../lib/cases.ts";
import { githubCheckout, KIT_ROOT, type Workspace, writeJson } from "../lib/workspace.ts";

/** The fixture app at minute 0 and a second delivery app, `second`, at minute 30. */
function twoApps(ws: Workspace): void {
  ws.config = { schema: 1, cron: "0 * * * *", gate: ["true"], loadLimit: 24 };
  writeJson(ws.configFile, deliveryConfig(ws));
  const second = join(ws.root, "second");
  githubCheckout(second, "fixture/second");
  writeJson(join(second, "delivery-kit.json"), { ...deliveryConfig(ws), cron: "30 * * * *" });
  ws.listApps({ [ws.app]: ws.repo, second });
}

suite("cli", () => {
  const workspace = workspaces();

  contract("--version --json names the schema, version and running bundle digest", async () => {
    const ws = workspace();
    const result = await execute(bareCommand(ws, ["--version", "--json"]));
    expect(result).toMatchObject({ code: 0, stderr: "" });
    const { version } = JSON.parse(readFileSync(join(KIT_ROOT, "package.json"), "utf8")) as {
      version: string;
    };
    const digest = createHash("sha256")
      .update(readFileSync(join(KIT_ROOT, "dist", "cli.js")))
      .digest("hex");
    expect(result.stdout).toBe(`{"schema":1,"distSha256":"${digest}","version":"${version}"}\n`);
    expect((await execute(bareCommand(ws, ["--version"]))).stdout).toBe(`${version}\n`);
  });

  contract("status and check take several apps and check stays local", async () => {
    const ws = workspace();
    twoApps(ws);
    const ids = async (words: string[]) => {
      const result = await execute(bareCommand(ws, ["--format", "json", ...words]));
      expect(result.code, result.stderr).toBe(0);
      return (JSON.parse(result.stdout) as { apps: { appId: string }[] }).apps.map(
        ({ appId }) => appId,
      );
    };
    for (const command of ["status", "check"]) {
      expect(await ids([command, "second", ws.app, "second"]), command).toEqual([ws.app, "second"]);
      expect(await ids([command, "second"]), command).toEqual(["second"]);
    }
    const unknown = await execute(bareCommand(ws, ["check", ws.app, "unknown"]));
    expect(unknown).toEqual({
      code: EXIT_REFUSED,
      signal: null,
      stderr:
        '{"app":"unknown","error":"app-unknown","reason":"Coordination Kit does not list the app"}\n',
      stdout: "",
    });
    // check reads the checkout's Git settings and the Coordination Kit app list, nothing remote.
    expect(ws.effects()).toEqual([]);
    expect(
      ws
        .coordinationKitCalls()
        .every(({ args }) => args.includes("--version") || args.includes("crew")),
    ).toBe(true);
  });
});
