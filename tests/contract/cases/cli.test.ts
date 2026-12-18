// The shared CLI conventions: help forms, the version identity, one-line usage errors, several
// apps for status and check, and the text format.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { expect } from "vitest";

import { execute, impl } from "../lib/adapter.ts";
import { contract, EXIT_REFUSED, suite, workspaces } from "../lib/cases.ts";
import { nodeConfig } from "../lib/node-adapter.ts";
import { githubCheckout, KIT_ROOT, type Workspace, writeJson } from "../lib/workspace.ts";

const EXIT_USAGE = 2;

/** The fixture app at minute 0 and a second delivery app, `second`, at minute 30. */
function twoApps(ws: Workspace): void {
  ws.config = { schema: 1, cron: "0 * * * *", gate: ["true"], loadLimit: 24 };
  writeJson(ws.configFile, nodeConfig(ws));
  const second = join(ws.root, "second");
  githubCheckout(second, "fixture/second");
  writeJson(join(second, "delivery-kit.json"), { ...nodeConfig(ws), cron: "30 * * * *" });
  ws.listApps({ [ws.app]: ws.repo, second });
}

suite("cli", () => {
  const workspace = workspaces();

  contract("help prints on stdout for -h, --help and help WORDS", async () => {
    const ws = workspace();
    const bare = (...words: string[]) => execute(impl.bare(ws, words));
    const general = await bare("-h");
    expect(general).toMatchObject({ code: 0, stderr: "" });
    expect(general.stdout).toMatch(/^usage: delivery-kit /u);
    expect((await bare("help")).stdout).toBe(general.stdout);
    const deliver = await bare("help", "deliver");
    expect(deliver).toMatchObject({ code: 0, stderr: "" });
    expect(deliver.stdout).toMatch(/^usage: delivery-kit deliver APP --key KEY\n/u);
    for (const words of [
      ["deliver", "-h"],
      ["deliver", ws.app, "--key", "k", "--help"],
    ]) {
      expect(await bare(...words), words.join(" ")).toEqual(deliver);
    }
    expect(ws.effects()).toEqual([]);
  });

  contract("--version --json names the schema, version and running bundle digest", async () => {
    const ws = workspace();
    const result = await execute(impl.bare(ws, ["--version", "--json"]));
    expect(result).toMatchObject({ code: 0, stderr: "" });
    const { version } = JSON.parse(readFileSync(join(KIT_ROOT, "package.json"), "utf8")) as {
      version: string;
    };
    const digest = createHash("sha256")
      .update(readFileSync(join(KIT_ROOT, "dist", "cli.js")))
      .digest("hex");
    expect(result.stdout).toBe(
      `{"schema": 1, "version": "${version}", "distSha256": "${digest}"}\n`,
    );
    expect((await execute(impl.bare(ws, ["--version"]))).stdout).toBe(`${version}\n`);
  });

  contract("a usage error prints the problem and one hint line on stderr", async () => {
    const ws = workspace();
    const cases: [string[], string][] = [
      [["status", "--bogus"], "Hint: run delivery-kit status --help"],
      [["bogus"], "Hint: run delivery-kit --help"],
      [["--format", "yaml", "check"], "Hint: run delivery-kit check --help"],
    ];
    for (const [words, hint] of cases) {
      const result = await execute(impl.bare(ws, words));
      expect(result, words.join(" ")).toMatchObject({ code: EXIT_USAGE, stdout: "" });
      const [problem, ...rest] = result.stderr.split("\n");
      expect(problem, words.join(" ")).toMatch(/^delivery-kit: \S/u);
      expect(rest, words.join(" ")).toEqual([hint, ""]);
    }
    expect(ws.effects()).toEqual([]);
  });

  contract("status and check take several apps and check stays local", async () => {
    const ws = workspace();
    twoApps(ws);
    const ids = async (words: string[]) => {
      const result = await execute(impl.bare(ws, words));
      expect(result.code, result.stderr).toBe(0);
      return (JSON.parse(result.stdout) as { apps: { appId: string }[] }).apps.map(
        ({ appId }) => appId,
      );
    };
    for (const command of ["status", "check"]) {
      expect(await ids([command, "second", ws.app, "second"]), command).toEqual([ws.app, "second"]);
      expect(await ids([command, "second"]), command).toEqual(["second"]);
    }
    const unknown = await execute(impl.bare(ws, ["check", ws.app, "unknown"]));
    expect(unknown).toEqual({
      code: EXIT_REFUSED,
      signal: null,
      stderr: '{"app": "unknown", "error": "unknown-app"}\n',
      stdout: "",
    });
    // check reads the checkout's Git settings and the Coordination Kit app list, nothing remote.
    expect(ws.effects()).toEqual([]);
    expect(
      ws
        .coordinationKitCalls()
        .every(({ args }) => args.includes("--version") || args.includes("role")),
    ).toBe(true);
  });

  contract("--format text renders status and check for people", async () => {
    const ws = workspace();
    twoApps(ws);
    const text = (...words: string[]) => execute(impl.bare(ws, ["--format", "text", ...words]));
    expect(await text("check")).toMatchObject({
      code: 0,
      stdout: [
        "check: ok",
        `${ws.app}: ok, load limit 24 (configured)`,
        "second: ok, load limit 24 (configured)",
        "",
      ].join("\n"),
    });
    const status = await text("status", "second");
    expect(status.code, status.stderr).toBe(0);
    expect(status.stdout).toMatch(
      /^runner: not running, idle\nsecond: not running, delivery \w+, idle, load limit 24 \(configured\)\n$/u,
    );
    expect(ws.effects()).toEqual([]);
  });
});
