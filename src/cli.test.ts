import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { main, USAGE } from "./cli.ts";
import { appLayout, loadLayout } from "./commands/game.ts";
import { commandUsage } from "./commands/spec.ts";
import { EXIT_INVALID, EXIT_OK, EXIT_USAGE } from "./lib/cli.ts";
import { makeFixture, projectConfig, writeFixtureJson } from "./testing/fixtures.ts";

const CHECK_HINT = "Hint: Run delivery-kit check --help for accepted syntax.\n";

async function run(
  root: string,
  ...argv: string[]
): Promise<{ code: number; out: string; err: string }> {
  return invoke("--root", root, ...argv);
}

async function invoke(...argv: string[]) {
  let out = "";
  let err = "";
  const code = await main(
    { cwd: "/nonexistent", env: {}, err: (text) => (err += text), out: (text) => (out += text) },
    argv,
  );
  return { code, err, out };
}

/** Set the top-level and per-app recipients in the fixture's delivery-workspace.json. */
function notify(root: string, top: string[], apps: Record<string, string[]> = {}): void {
  const path = join(root, "delivery-workspace.json");
  const catalog = JSON.parse(readFileSync(path, "utf8")) as {
    apps: Record<string, Record<string, unknown>>;
    notify?: string[];
  };
  catalog.notify = top;
  for (const [id, addresses] of Object.entries(apps)) {
    catalog.apps[id]!.notify = addresses;
  }
  writeFixtureJson(path, catalog);
}

describe("check", () => {
  it("accepts delivery-workspace.json and every app without reading coordination-kit.json", async () => {
    const { root } = makeFixture();
    notify(root, ["games-workspace"]);
    writeFileSync(join(root, "coordination-kit.json"), "not JSON\n");
    const result = await run(root, "check");
    expect(result).toEqual({
      code: EXIT_OK,
      err: "",
      out:
        '{"schema": 1, "ok": true, "apps": [{"appId": "archies-dog-walks", "problems": []}, ' +
        '{"appId": "chibis-way-home", "problems": []}]}\n',
    });
  });

  it("reports an app without recipients when Coordination Kit is configured", async () => {
    const { root } = makeFixture();
    expect((await run(root, "check")).code).toBe(EXIT_OK);
    writeFileSync(join(root, "coordination-kit.json"), "{}\n");
    notify(root, [], { "archies-dog-walks": ["archies-dog-walks/tech"] });
    const result = await run(root, "check");
    const file = join(root, "delivery-workspace.json");
    const problem = `${file}: /apps/chibis-way-home/notify: no notify recipients; events are logged only`;
    expect(result.code).toBe(EXIT_INVALID);
    expect(result.err).toBe(`delivery-kit: ${problem}\n`);
    expect(JSON.parse(result.out)).toEqual({
      apps: [
        { appId: "archies-dog-walks", problems: [] },
        { appId: "chibis-way-home", problems: [problem] },
      ],
      ok: false,
      schema: 1,
    });
  });

  it("checks hosted Delivery Kit workflow and action pins against the installed source", async () => {
    const { base, root } = makeFixture();
    const app = join(base, "chibis-way-home");
    const workflow = join(app, ".github/workflows/test.yml");
    const installed = join(app, "node_modules/@andornaut/delivery-kit");
    mkdirSync(join(app, ".github/workflows"), { recursive: true });
    mkdirSync(installed, { recursive: true });
    const source = "a".repeat(40);
    writeFileSync(join(installed, "SOURCE_COMMIT"), source);
    const configure = (action: string) =>
      writeFileSync(
        workflow,
        [
          "jobs:",
          "  delivery:",
          `    uses: andornaut/delivery-kit/.github/workflows/cloudflare-delivery.yml@${source}`,
          "  test:",
          "    steps:",
          `      - uses: 'andornaut/delivery-kit/.github/actions/delivery-admission@${action}'`,
          "      # uses: andornaut/delivery-kit/.github/actions/delivery-admission@ignored",
        ].join("\n"),
      );
    configure("v12.2.0");
    const refused = await run(root, "check", "chibis-way-home");
    expect(refused.code).toBe(EXIT_INVALID);
    expect(refused.err).toContain(`v12.2.0 must match installed source ${source}`);
    configure(source);
    expect((await run(root, "check", "chibis-way-home")).code).toBe(EXIT_OK);
  });

  it("rejects a non-main Cloudflare branch and supports it when deployment is disabled", async () => {
    const { base, root } = makeFixture();
    const path = join(base, "chibis-way-home/delivery-kit.json");
    const config = {
      ...projectConfig(),
      git: { github: "owner/game", main: "release", remote: "origin" },
    };
    writeFixtureJson(path, config);
    const result = await run(root, "check", "chibis-way-home");
    const problem = `${path}: /git/main: hosted Cloudflare delivery requires refs/heads/main`;
    expect(result.code).toBe(EXIT_INVALID);
    expect(result.err).toBe(`delivery-kit: ${problem}\n`);
    expect(JSON.parse(result.out)).toEqual({
      apps: [{ appId: "chibis-way-home", problems: [problem] }],
      ok: false,
      schema: 1,
    });

    writeFixtureJson(path, { ...config, deploy: { mode: "none" } });
    expect(await run(root, "check", "chibis-way-home")).toMatchObject({
      code: EXIT_OK,
      err: "",
    });
  });

  it.each(["project", "recipient", "workerParents"])(
    "rejects the removed reports.%s key",
    async (key) => {
      const { base, root } = makeFixture();
      const config = projectConfig();
      (config.reports as Record<string, unknown>)[key] = key === "workerParents" ? [] : "Chibi";
      writeFixtureJson(join(base, "chibis-way-home/delivery-kit.json"), config);
      const result = await run(root, "check");
      expect(result.code).toBe(EXIT_INVALID);
      expect(result.err).toContain(`/reports/${key}`);
      expect(JSON.parse(result.out)).toMatchObject({
        apps: [{ problems: [] }, { problems: [expect.stringContaining(`/reports/${key}`)] }],
        ok: false,
      });
    },
  );

  it("requires delivery-workspace.json", async () => {
    const { root } = makeFixture();
    renameSync(join(root, "delivery-workspace.json"), join(root, "coordination-kit.json"));
    const result = await run(root, "check");
    expect(result).toEqual({
      code: EXIT_INVALID,
      err: "delivery-kit: configure delivery-workspace.json\n",
      out: "",
    });
  });

  it("limits checks to the selected app", async () => {
    const { base, root } = makeFixture();
    writeFixtureJson(join(base, "chibis-way-home/delivery-kit.json"), {
      ...projectConfig(),
      reports: { scheduledTicks: "yes" },
    });
    expect((await run(root, "check")).code).toBe(EXIT_INVALID);
    expect(await run(root, "check", "archies-dog-walks")).toMatchObject({
      code: EXIT_OK,
      err: "",
    });
    expect(await run(root, "check", "nope")).toEqual({
      code: EXIT_USAGE,
      err: `delivery-kit: unknown app: nope\n${CHECK_HINT}`,
      out: "",
    });
    for (const argv of [["check-config"], ["check", "--app", "archies-dog-walks"]]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await run(root, ...argv), argv.join(" ")).toMatchObject({ code: EXIT_USAGE, out: "" });
    }
  });
});

describe("app selection", () => {
  it("prints one app's status for APP and rejects the removed selectors", async () => {
    const { root } = makeFixture();
    const neutral = await run(root, "status", "archies-dog-walks");
    expect(neutral).toMatchObject({ code: EXIT_OK, err: "" });
    expect(JSON.parse(neutral.out)).toMatchObject({ appId: "archies-dog-walks" });
    for (const selector of ["--app", "--scope"]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await run(root, "status", selector, "archies-dog-walks")).toMatchObject({
        code: EXIT_USAGE,
        err: expect.stringContaining(`Unknown option '${selector}'`),
        out: "",
      });
    }
    expect(await run(root, "status", "archies-dog-walks", "chibis-way-home")).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("unexpected argument: chibis-way-home"),
      out: "",
    });
  });

  it("keeps APP required for mutations in single-app workspaces", async () => {
    const root = join(makeFixture().base, "archies-dog-walks");
    writeFixtureJson(join(root, "delivery-workspace.json"), {
      schema: 1,
      timezone: "UTC",
      apps: { "archies-dog-walks": { name: "Archie", path: "." } },
    });
    const usage = { code: EXIT_USAGE, out: "" };
    expect(await run(root, "deliver", "--key", "retry")).toMatchObject(usage);
    expect(await run(root, "run")).toMatchObject(usage);
    expect(await run(root, "stop")).toMatchObject(usage);
    expect(await run(root, "start")).toMatchObject(usage);
    expect(await run(root, "pause", "--reason", "hold")).toMatchObject(usage);
    expect(await run(root, "resume")).toMatchObject(usage);
  });

  it.each([
    { diagnostic: "Unknown option '--game'", selectors: ["archies-dog-walks", "--game=x"] },
    {
      diagnostic: "unexpected argument: chibis-way-home",
      selectors: ["archies-dog-walks", "chibis-way-home"],
    },
    { diagnostic: "Unknown option '--app'", selectors: ["--app", "archies-dog-walks"] },
  ])(
    "rejects ambiguous selectors without creating delivery state ($diagnostic)",
    async ({ diagnostic, selectors }) => {
      const { root } = makeFixture();
      const layout = loadLayout(root);
      const result = await run(root, "pause", ...selectors, "--reason", "test");
      expect(result).toMatchObject({ code: EXIT_USAGE, out: "" });
      expect(result.err).toContain(diagnostic);
      for (const game of Object.keys(layout.config.apps)) {
        expect(existsSync(appLayout(layout, game).busDir)).toBe(false);
      }
      const check = await run(root, "check", ...selectors);
      expect(check).toMatchObject({ code: EXIT_USAGE, out: "" });
      expect(check.err).toMatch(new RegExp(`^delivery-kit: ${diagnostic}`, "u"));
      expect(check.err.endsWith(`\n${commandUsage("check")}\n${CHECK_HINT}`)).toBe(true);
    },
  );
});

describe("dispatcher", () => {
  it("shows syntax help for invalid runner arguments and only the cause for a startup failure", async () => {
    const { root } = makeFixture();
    const args = ["run", "archies-dog-walks"];
    const syntax = await run(root, ...args, "--unknown");
    expect(syntax.code).toBe(EXIT_USAGE);
    expect(syntax.err).toContain("Hint: Run delivery-kit run --help");

    const { busDir } = appLayout(loadLayout(root), "archies-dog-walks");
    mkdirSync(join(busDir, "runner.lock"), { recursive: true });
    const failure = await run(root, ...args);
    expect(failure).toMatchObject({ code: EXIT_USAGE, out: "" });
    expect(failure.err).toContain("runner.lock");
    expect(failure.err).not.toContain("--help");
    expect(await run(root, "runner", ...args)).toMatchObject({ code: EXIT_USAGE, out: "" });
    expect(await invoke("status", "--resources")).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("Unknown option '--resources'"),
    });
  });

  it("prints help for the named command without loading configuration", async () => {
    expect(await invoke("check", "--help")).toMatchObject({
      code: EXIT_OK,
      err: "",
      out: expect.stringContaining(
        "validate the workspace configuration and each delivery-kit.json",
      ),
    });
    expect(await invoke("stop", "--help")).toEqual({
      code: EXIT_OK,
      err: "",
      out: [
        "usage: delivery-kit stop APP [--timeout SECONDS]",
        "",
        "wait until the app's runner is idle and drained, then stop it",
        "",
        "The default timeout is 900 seconds.",
        "",
      ].join("\n"),
    });
    expect(await invoke("help", "stop")).toEqual(await invoke("stop", "--help"));
    for (const removed of ["runner", "apps", "control", "request", "check-config"]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await invoke("help", removed), removed).toEqual(await invoke("--help"));
      // eslint-disable-next-line no-await-in-loop
      expect(await invoke(removed, "--help"), removed).toMatchObject({ code: EXIT_USAGE, out: "" });
    }
    // After the terminator, --help is the APP positional, not a help request.
    expect(await invoke("stop", "--", "--help")).toMatchObject({
      code: EXIT_INVALID,
      err: "delivery-kit: configure delivery-workspace.json\n",
      out: "",
    });
  });

  it("accepts an inline root before the terminator and leaves later tokens alone", async () => {
    const { root } = makeFixture();
    const configured = await run(root, "check");
    expect(configured.code).toBe(EXIT_OK);
    expect(await invoke("check", `--root=${root}`)).toEqual(configured);
    expect(await run(root, "check", "--", "--root=unused")).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("Hint: Run delivery-kit check --help"),
      out: "",
    });
    expect(await run(root, "check", "--root=unused")).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("--root is given more than once"),
      out: "",
    });
    expect(await invoke("check", "--root=")).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("--root needs a directory"),
      out: "",
    });
  });

  it("advertises app operations and rejects unknown commands", async () => {
    const { root } = makeFixture();
    const help = await run(root, "--help");
    expect(help.code).toBe(EXIT_OK);
    expect(help.out).toContain("App operations:");
    for (const form of [
      "status [APP]",
      "check [APP]",
      "deliver APP --key KEY",
      "pause APP --reason TEXT",
      "resume APP [--reason TEXT]",
      "start APP",
      "stop APP [--timeout SECONDS]",
      "run APP",
    ]) {
      expect(help.out).toContain(`  ${form}\n`);
    }
    for (const removed of [
      "--app",
      "--game",
      "runner start",
      "check-config",
      "control",
      "request ",
    ]) {
      expect(help.out, removed).not.toContain(removed);
    }
    expect(help.out).not.toMatch(/departure|\bslot|\blane/u);
    expect(help.out).not.toContain("moved to coordination-kit");
    expect(await run(root, "scheduled-once")).toMatchObject({ code: EXIT_USAGE });
    expect((await run(root, "check", "--unknown")).code).toBe(EXIT_USAGE);
  });

  it.each(["channel", "constructor", "apps"])(
    "prints standard usage for an invalid command %s",
    async (command) => {
      const { root } = makeFixture();
      expect(await run(root, command)).toEqual({
        code: EXIT_USAGE,
        err: `${USAGE}Hint: Run delivery-kit --help for available commands.\n`,
        out: "",
      });
    },
  );

  it("prints the version as text or, with --json, as one JSON line", async () => {
    const text = await invoke("--version");
    expect(text).toMatchObject({ code: EXIT_OK, err: "" });
    expect(await invoke("--version", "--json")).toEqual({
      code: EXIT_OK,
      err: "",
      out: `{"version": "${text.out.trim()}"}\n`,
    });
    expect(await invoke("--version", "--yaml")).toMatchObject({ code: EXIT_USAGE, out: "" });
  });

  it("rejects status --harness as an unknown option", async () => {
    const { root } = makeFixture();
    const result = await run(root, "status", "archies-dog-walks", "--harness", "codex");
    expect(result).toMatchObject({ code: EXIT_USAGE, out: "" });
    expect(result.err).toContain("Unknown option '--harness'");
    expect(result.err).toContain("usage: delivery-kit status [APP]");
  });
});

describe("status for every app", () => {
  it("prints each app's status with its repository and bus paths, sorted by app ID", async () => {
    const { base, root } = makeFixture();
    const layout = loadLayout(root);
    const result = await run(root, "status");
    expect(result).toMatchObject({ code: EXIT_OK, err: "" });
    expect(result.out.endsWith("\n")).toBe(true);
    expect(result.out.trimEnd().split("\n")).toHaveLength(1);
    expect(result.out.startsWith('{"schema": 1, "apps": [')).toBe(true);
    const parsed = JSON.parse(result.out) as { schema: number; apps: Record<string, unknown>[] };
    expect(Object.keys(parsed)).toEqual(["schema", "apps"]);
    const ids = ["archies-dog-walks", "chibis-way-home"];
    expect(parsed.apps.map((entry) => entry.appId)).toEqual(ids);
    for (const [index, id] of ids.entries()) {
      // eslint-disable-next-line no-await-in-loop
      const single = JSON.parse((await run(root, "status", id)).out) as Record<string, unknown>;
      const { bus, path, ...rest } = parsed.apps[index]!;
      expect(rest).toEqual(single);
      expect(path).toBe(appLayout(layout, id).repo);
      expect(bus).toBe(join(root, "var", "apps", id, "bus"));
      expect(String(path).startsWith("/")).toBe(true);
      expect(single).toMatchObject({
        identity: null,
        loop_lock_held: false,
        runner_lock_held: false,
        status: "not running",
      });
    }
    expect(existsSync(join(root, "var"))).toBe(false);
    // The environment root applies when --root is absent.
    let out = "";
    const code = await main(
      {
        cwd: base,
        env: { DELIVERY_KIT_ROOT: root },
        err: () => undefined,
        out: (text) => (out += text),
      },
      ["status"],
    );
    expect([code, out]).toEqual([EXIT_OK, result.out]);
  });

  it("exits 1 for an invalid workspace or app configuration", async () => {
    const { base, root } = makeFixture();
    writeFixtureJson(join(base, "chibis-way-home/delivery-kit.json"), { schema: 1 });
    const app = await run(root, "status");
    expect(app).toMatchObject({ code: EXIT_INVALID, out: "" });
    expect(app.err).toContain("chibis-way-home");
    writeFileSync(join(root, "delivery-workspace.json"), '{"schema":2}\n');
    const invalid = await run(root, "status");
    expect(invalid).toMatchObject({ code: EXIT_INVALID, out: "" });
    expect(invalid.err).toMatch(/^delivery-kit: .*delivery-workspace\.json is invalid/u);
  });
});
