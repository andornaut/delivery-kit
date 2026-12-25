import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { USAGE } from "./cli.ts";
import { commandUsage } from "./commands/spec.ts";
import { SOURCE_DIGEST, VERSION } from "./compatibility.ts";
import { EXIT_INVALID, EXIT_OK, EXIT_REFUSED, EXIT_USAGE } from "./lib/cli.ts";
import { COORDINATION_KIT_CLI } from "./lib/coordination.ts";
import { busPaths, ciStatusFile } from "./state/paths.ts";
import { commitFile } from "./testing/app.ts";
import { invokeWith, runAt as run } from "./testing/cli.ts";
import { installFakeCoordinationKit } from "./testing/coordination.ts";
import { makeFixture, projectConfig, writeFixtureJson } from "./testing/fixtures.ts";

const APP = "archies-dog-walks";
const CHIBI = "chibis-way-home";
const CHECK_HINT = "Hint: run delivery-kit check --help\n";
const COMMANDS_HINT = "Hint: run delivery-kit --help\n";

const invoke = (...argv: string[]) => invokeWith({}, ...argv);

describe("check", () => {
  it("validates every delivery app and names each configuration", async () => {
    const { repos, root } = makeFixture();
    const entry = (app: string) => ({
      appId: app,
      config: join(repos[app as keyof typeof repos], "delivery-kit.json"),
      problems: [],
      warnings: [],
    });
    const result = await run(root, "check");
    expect(result).toMatchObject({ code: EXIT_OK, err: "" });
    expect(result.out.startsWith('{"schema":1,')).toBe(true);
    expect(JSON.parse(result.out)).toEqual({
      apps: [entry(APP), entry(CHIBI)],
      ok: true,
      problems: [],
      schema: 1,
      warnings: [],
    });
    expect(JSON.parse((await run(root, "check", APP)).out).apps).toEqual([entry(APP)]);
    expect(existsSync(join(root, ".delivery-kit"))).toBe(false);
  });

  it("reports a root that lists no delivery apps as a root problem", async () => {
    const { repos, root } = makeFixture();
    for (const repo of Object.values(repos)) {
      rmSync(join(repo, "delivery-kit.json"));
    }
    const message = "lists no delivery apps: no listed app checkout holds delivery-kit.json";
    const result = await run(root, "check");
    expect(result).toMatchObject({ code: EXIT_INVALID, err: "" });
    expect(JSON.parse(result.out)).toEqual({
      apps: [],
      ok: false,
      problems: [{ code: "apps-none", message, path: root }],
      schema: 1,
      warnings: [],
    });
  });

  it("reports a scheduled minute of the week two apps share as a root problem", async () => {
    const { repos, root } = makeFixture();
    writeFixtureJson(join(repos[CHIBI], "delivery-kit.json"), {
      ...projectConfig(CHIBI),
      cron: "0,30 9 * * 1-5",
    });
    const message = `schedule minute Mon 09:00 of the week is used by ${APP}, ${CHIBI} (5 shared minutes of the week)`;
    const problem = { code: "schedule-shared", message };
    const result = await run(root, "check");
    expect(result).toMatchObject({ code: EXIT_INVALID, err: "" });
    expect(JSON.parse(result.out)).toMatchObject({ ok: false, problems: [problem] });
    expect(JSON.parse((await run(root, "check", CHIBI)).out).problems).toEqual([problem]);
    expect((await run(root, "check", CHIBI, "--format=text")).out).toBe(
      `error: ${root}: ${message} (schedule-shared)\n1 problem\n`,
    );
  });

  it("checks one-off apps and initially paused apps, including scheduled overlaps", async () => {
    const { repos, root } = makeFixture();
    const oneOff = projectConfig(APP);
    delete oneOff.cron;
    writeFixtureJson(join(repos[APP], "delivery-kit.json"), oneOff);
    writeFixtureJson(join(repos[CHIBI], "delivery-kit.json"), {
      ...projectConfig(APP),
      enabled: false,
    });
    const check = await run(root, "check");
    expect(check.code, check.err).toBe(EXIT_OK);
    expect(JSON.parse(check.out).apps).toMatchObject([
      { appId: APP, problems: [] },
      { appId: CHIBI, problems: [] },
    ]);
    const report = await run(root, "status");
    expect(JSON.parse(report.out).apps).toMatchObject([
      { deliveryMode: "one-off", initialEnabled: true },
      { control: { desired: null }, deliveryMode: "scheduled", initialEnabled: false },
    ]);
    writeFixtureJson(join(repos[APP], "delivery-kit.json"), projectConfig(APP));
    const overlap = await run(root, "check");
    expect(overlap.code).toBe(EXIT_INVALID);
    expect(JSON.parse(overlap.out).problems).toMatchObject([{ code: "schedule-shared" }]);
    rmSync(join(repos[CHIBI], ".git"), { recursive: true });
    const invalid = await run(root, "check", CHIBI);
    expect(invalid.code).toBe(EXIT_INVALID);
    expect(JSON.parse(invalid.out).apps[0].problems.length).toBeGreaterThan(0);
    expect(existsSync(join(root, ".delivery-kit"))).toBe(false);
  });

  it("accepts hosted pins to any release with the running package's hosted code", async () => {
    const { base, repos, root } = makeFixture();
    const app = repos[CHIBI];
    const workflow = join(app, ".github/workflows/test.yml");
    const tool = join(base, "tool");
    mkdirSync(join(tool, "dist"), { recursive: true });
    mkdirSync(join(app, ".github/workflows"), { recursive: true });
    const [earlier, source] = ["b".repeat(40), "a".repeat(40)];
    writeFileSync(join(tool, "HOSTED_COMMITS"), `${earlier}\n${source}\n`);
    writeFileSync(join(tool, "dist", "cli.js"), "");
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
    const check = () =>
      invokeWith(
        { entry: join(tool, "dist", "cli.js") },
        "--root",
        root,
        "check",
        CHIBI,
        "--format=json",
      );
    configure("v12.2.0");
    const refused = await check();
    expect(refused.code).toBe(EXIT_INVALID);
    expect(JSON.parse(refused.out).apps[0].problems).toEqual([
      {
        code: "workflow-pin-mismatch",
        message: `Delivery Kit reference v12.2.0 has other hosted code than the installed release; pin ${source}`,
        path: workflow,
      },
    ]);
    for (const pin of [earlier, source]) {
      configure(pin);
      // eslint-disable-next-line no-await-in-loop
      expect((await check()).code).toBe(EXIT_OK);
    }
    expect((await run(root, "check", CHIBI, "--format=text")).out).toBe(
      `error: ${CHIBI}: the running Delivery Kit has no valid HOSTED_COMMITS ` +
        "(hosted-commits-missing)\n1 problem\n",
    );
  });

  it("accepts a Cloudflare app whose remote HEAD names a branch other than main", async () => {
    const { repos, root } = makeFixture();
    execFileSync("git", [
      "-C",
      repos[CHIBI],
      "symbolic-ref",
      "refs/remotes/origin/HEAD",
      "refs/remotes/origin/release",
    ]);
    const result = await run(root, "check", CHIBI);
    expect(result).toMatchObject({ code: EXIT_OK, err: "" });
    expect(JSON.parse(result.out)).toMatchObject({
      apps: [{ appId: CHIBI, problems: [] }],
      ok: true,
    });
  });

  it("reports the Git settings a checkout cannot supply alongside its configuration", async () => {
    const { repos, root } = makeFixture();
    const repo = repos[APP];
    execFileSync("git", ["-C", repo, "remote", "add", "upstream", "https://github.com/o/n.git"]);
    const message = "has Git remotes origin, upstream; delivery needs exactly one remote";
    const several = { code: "git-remote-count", message, path: repo };
    const result = await run(root, "check", APP);
    expect(result).toMatchObject({ code: EXIT_INVALID, err: "" });
    expect(JSON.parse(result.out)).toMatchObject({ apps: [{ appId: APP, problems: [several] }] });
    expect(await run(root, "delivery", "ship", APP)).toEqual({
      code: EXIT_INVALID,
      err: `error: ${repo}: ${message} (git-remote-count)\n`,
      out: "",
    });
    // pause does not load the configuration, so it still holds deliveries.
    expect((await run(root, "delivery", "pause", APP, "--reason", "x")).code).toBe(EXIT_OK);
    writeFixtureJson(join(repo, "delivery-kit.json"), { ...projectConfig(APP), schema: 2 });
    expect(JSON.parse((await run(root, "check", APP)).out).apps[0].problems).toEqual([
      {
        code: "config-invalid",
        message: "/schema: must be 1",
        path: join(repo, "delivery-kit.json"),
      },
      several,
    ]);
  });

  it("ignores listed apps without delivery-kit.json unless named", async () => {
    const { repos, root } = makeFixture();
    rmSync(join(repos[APP], "delivery-kit.json"));
    expect(JSON.parse((await run(root, "check")).out).apps).toMatchObject([{ appId: CHIBI }]);
    const named = await run(root, "check", APP);
    expect(named).toMatchObject({ code: EXIT_INVALID, out: "" });
    expect(named.err).toContain(
      `${APP} is not a delivery app: ${join(repos[APP], "delivery-kit.json")} is missing`,
    );
  });
});

describe("app resolution", () => {
  it("requires APP only on the app commands and refuses one on the runner commands", async () => {
    const { root } = makeFixture();
    for (const command of [
      "delivery ship",
      "delivery show",
      "delivery pause",
      "delivery resume",
      "delivery recheck",
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const missing = await run(root, ...command.split(" "));
      expect(missing, command).toMatchObject({ code: EXIT_USAGE, out: "" });
      expect(missing.err, command).toBe(
        `delivery-kit: APP is required\nHint: run delivery-kit ${command} --help\n`,
      );
    }
    for (const verb of ["start", "stop", "run"]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await run(root, "runner", verb, APP), verb).toMatchObject({
        code: EXIT_USAGE,
        err: expect.stringContaining("delivery-kit: unexpected argument\n"),
      });
    }
    expect(await run(root, "check", APP, "Chibi")).toEqual({
      code: EXIT_USAGE,
      err: `delivery-kit: APP must be an app ID\n${CHECK_HINT}`,
      out: "",
    });
    expect(await run(root, "status", "Archie")).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("APP must be an app ID"),
    });
    expect(existsSync(join(root, ".delivery-kit"))).toBe(false);
  });

  it("rejects a missing or invalid option as a usage error before resolving the root", async () => {
    const outside = makeFixture().base;
    for (const argv of [
      ["delivery", "ship"],
      ["delivery", "ship", APP, "--key", "k"],
      ["delivery", "pause", APP],
      ["delivery", "pause", APP, "--reason", " "],
      ["delivery", "resume", APP, "--reason="],
      ["runner", "stop", "--timeout", "15"],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const result = await run(outside, ...argv);
      expect(result, argv.join(" ")).toMatchObject({ code: EXIT_USAGE, out: "" });
      expect(result.err, argv.join(" ")).not.toContain("Coordination Kit");
    }
    expect((await run(outside, "delivery", "pause", APP)).err).toContain("--reason is required");
    expect((await run(outside, "delivery", "pause", APP, "--reason", " ")).err).toContain(
      "--reason must have 1 to 4096 characters",
    );
  });

  it("refuses an unknown app or one without a path, as text or as a JSON line", async () => {
    const { repos, root } = makeFixture();
    installFakeCoordinationKit(root, { [APP]: repos[APP], pathless: null });
    const refused = (err: string) => ({ code: EXIT_REFUSED, err: `${err}\n`, out: "" });
    const unknown = "Coordination Kit does not list unknown";
    expect(await run(root, "status", "unknown")).toEqual(
      refused(`{"app":"unknown","error":"app-unknown","reason":"${unknown}"}`),
    );
    expect(await run(root, "status", "unknown", "--format=text")).toEqual(
      refused(`delivery-kit: ${unknown} (app-unknown)`),
    );
    expect(await run(root, "check", "pathless")).toEqual(
      refused(
        '{"app":"pathless","error":"app-path-missing",' +
          '"reason":"Coordination Kit lists pathless without a path"}',
      ),
    );
    rmSync(join(root, "coordination-kit.json"));
    expect(await run(root, "status", APP)).toEqual(
      refused(`{"app":"${APP}","error":"config-missing","reason":"no config"}`),
    );
    expect(await run(root, "status")).toEqual(
      refused('{"error":"config-missing","reason":"no config"}'),
    );
  });

  it("prints a refusal without a reason as its code alone", async () => {
    const { root } = makeFixture();
    writeFileSync(
      join(root, COORDINATION_KIT_CLI),
      [
        'if (process.argv.includes("--version")) console.log(\'{"interface":3,"version":"30.0.0"}\');',
        'else { console.error(\'{"error":"registry-invalid"}\'); process.exitCode = 3; }',
      ].join("\n"),
    );
    expect(await run(root, "status", "--format=text")).toMatchObject({
      code: EXIT_REFUSED,
      err: "delivery-kit: registry-invalid\n",
    });
    expect((await run(root, "status")).err).toBe('{"error":"registry-invalid"}\n');
  });

  it("refuses without a supported Coordination Kit", async () => {
    const { repos, root } = makeFixture();
    installFakeCoordinationKit(root, { [APP]: repos[APP] }, { interface: 1 });
    expect(await run(root, "status", "--format=text")).toEqual({
      code: EXIT_REFUSED,
      err:
        "delivery-kit: Coordination Kit 30.0.0 has interface 1, not 3 or 4; " +
        "install a Delivery Kit release that supports it (kit-unsupported)\n",
      out: "",
    });
    const missing = await run(makeFixture().base, "status");
    expect(missing).toMatchObject({ code: EXIT_REFUSED, out: "" });
    expect(JSON.parse(missing.err)).toEqual({
      error: "kit-missing",
      reason: expect.stringContaining("Coordination Kit is not installed: "),
    });
  });

  it("finds the root from --root, else COORDINATION_KIT_ROOT, else the working directory", async () => {
    const { root } = makeFixture();
    const expected = await run(root, "status", APP);
    expect(expected.code).toBe(EXIT_OK);
    expect(await invoke("status", APP, `--root=${root}`, "--format=json")).toEqual(expected);
    expect(
      await invokeWith({ env: { COORDINATION_KIT_ROOT: root } }, "status", APP, "--format=json"),
    ).toEqual(expected);
    expect(await invokeWith({ cwd: root }, "status", APP, "--format=json")).toEqual(expected);
    expect(
      await invokeWith(
        { cwd: root, env: { COORDINATION_KIT_ROOT: "" } },
        "status",
        APP,
        "--format=json",
      ),
    ).toEqual(expected);
    expect(await run(root, "status", APP, "--root=unused")).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("--root is given more than once"),
    });
    expect(await run(root, "status", APP, "--", "--root=unused")).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("APP must be an app ID"),
    });
  });

  it("validates --notify addresses on the runner commands only", async () => {
    const { root } = makeFixture();
    for (const address of ["Games", "a/b/c", "a.b"]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await run(root, "runner", "run", "--notify", address)).toMatchObject({
        code: EXIT_USAGE,
        err: expect.stringContaining("delivery-kit: --notify must be APP or APP/CREW\n"),
      });
    }
    expect(await run(root, "status", APP, "--notify", "games-workspace")).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("delivery-kit: unknown option --notify\n"),
    });
  });
});

describe("dispatcher", () => {
  it("shows syntax help for invalid runner arguments and exits 1 with only the cause for a runtime error", async () => {
    const { root } = makeFixture();
    const syntax = await run(root, "runner", "run", "--unknown");
    expect(syntax.code).toBe(EXIT_USAGE);
    expect(syntax.err).toMatch(
      /^delivery-kit: [^\n]*\nHint: run delivery-kit runner run --help\n$/u,
    );

    mkdirSync(join(root, ".delivery-kit", "runner.lock"), { recursive: true });
    const failure = await run(root, "runner", "run");
    expect(failure).toMatchObject({ code: EXIT_INVALID, out: "" });
    expect(failure.err).toContain("runner.lock");
    expect(failure.err).not.toContain("--help");
    expect(failure.err).not.toContain("usage:");
    for (const verb of ["start", "stop", "run"]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await run(root, verb), verb).toEqual({
        code: EXIT_USAGE,
        err: `delivery-kit: unknown command "${verb}"\n${COMMANDS_HINT}`,
        out: "",
      });
    }
    for (const [argv, problem] of [
      [["runner"], "runner requires a verb: start, stop or run"],
      [["runner", "--notify", "a"], "runner requires a verb: start, stop or run"],
      [["runner", "status"], 'unknown command "runner status"'],
      [["delivery"], "delivery requires a verb: ship, show, pause, resume or recheck"],
      [["delivery", APP], 'unknown command "delivery archies-dog-walks"'],
      // The renamed verbs are ordinary unknown verbs, with no hint toward their new names.
      [["delivery", "request", APP], 'unknown command "delivery request"'],
      [["delivery", "check", APP], 'unknown command "delivery check"'],
    ] as const) {
      // eslint-disable-next-line no-await-in-loop
      expect(await run(root, ...argv), argv.join(" ")).toEqual({
        code: EXIT_USAGE,
        err: `delivery-kit: ${problem}\nHint: run delivery-kit ${argv[0]} --help\n`,
        out: "",
      });
    }
    // The removed forms are ordinary unknown commands, with no hint toward the delivery noun.
    for (const command of ["deliver", "pause", "resume", "recheck", "ci", "request"]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await run(root, command, APP), command).toEqual({
        code: EXIT_USAGE,
        err: `delivery-kit: unknown command "${command}"\n${COMMANDS_HINT}`,
        out: "",
      });
    }
  });

  it("never prints an option's value in a usage error", async () => {
    for (const [problem, ...argv] of [
      ["unknown option --bogus", "status", APP, "--bogus=SECRET"],
      ["unknown option --bogus", "--bogus=SECRET", "status"],
      ["unknown option -x", "status", "-xSECRET"],
      ["unknown option --json", "--version", "--json=SECRET"],
      ["--reason needs a value", "delivery", "pause", APP, "--reason", "-SECRET"],
      ["unexpected argument", "delivery", "pause", APP, "--reason", "hold", "SECRET"],
      ["--timeout must be a positive whole number", "runner", "stop", "--timeout=SECRET"],
      ["--notify must be APP or APP/CREW", "runner", "start", "--notify=SECRET"],
      ["--format must be text or json", "status", "--format=SECRET"],
    ] as const) {
      // eslint-disable-next-line no-await-in-loop
      const result = await invoke(...argv);
      expect(result, problem).toMatchObject({ code: EXIT_USAGE, out: "" });
      expect(result.err.startsWith(`delivery-kit: ${problem}`), result.err).toBe(true);
      expect(result.err).not.toContain("SECRET");
    }
  });

  it("prints help for the named command without loading configuration", async () => {
    expect(await invoke("check", "--help")).toMatchObject({
      code: EXIT_OK,
      err: "",
      out: expect.stringContaining("validate delivery-kit.json and hosted workflow pins"),
    });
    expect(await invoke("runner", "stop", "--help")).toEqual({
      code: EXIT_OK,
      err: "",
      out: [
        "usage: delivery-kit runner stop [--timeout DURATION]",
        "",
        "wait until every app is idle, then stop the root runner",
        "",
        "The default timeout is 15m.",
        "",
      ].join("\n"),
    });
    expect(await invoke("help", "runner", "stop")).toEqual(
      await invoke("runner", "stop", "--help"),
    );
    expect(await invoke("help")).toEqual(await invoke("--help"));
    expect(await invoke("help", "runner", "stop", "extra")).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("delivery-kit: help takes one COMMAND\n"),
      out: "",
    });
    const runner = await invoke("help", "runner");
    expect(runner).toMatchObject({ code: EXIT_OK, err: "" });
    expect(runner.out).toMatch(/^usage: delivery-kit runner VERB \[options\]\n/u);
    expect(runner.out.split("\n").filter((line) => line.startsWith("  runner "))).toEqual([
      "  runner start [--notify ADDRESS]...",
      "  runner stop [--timeout DURATION]",
      "  runner run [--notify ADDRESS]...",
    ]);
    expect(await invoke("runner", "-h")).toEqual(runner);
    const delivery = await invoke("help", "delivery");
    expect(delivery).toMatchObject({ code: EXIT_OK, err: "" });
    expect(delivery.out.split("\n").filter((line) => line.startsWith("  delivery "))).toEqual([
      "  delivery ship APP",
      "  delivery show APP [REV]",
      "  delivery pause APP --reason TEXT",
      "  delivery resume APP [--reason TEXT]",
      "  delivery recheck APP",
    ]);
    expect(await invoke("delivery", "--help")).toEqual(delivery);
    expect(await invoke("help", "bogus")).toEqual({
      code: EXIT_USAGE,
      err: `delivery-kit: unknown command "bogus"\n${COMMANDS_HINT}`,
      out: "",
    });
    // After the terminator, --help is the APP positional, not a help request.
    expect(await invoke("status", "--", "--help")).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("APP must be an app ID"),
      out: "",
    });
  });

  it("prints help for -h or --help anywhere before --, and for help WORDS", async () => {
    const general = { code: EXIT_OK, err: "", out: USAGE };
    for (const argv of [["-h"], ["--help"], ["help"], ["help", "-h"], ["--version", "-h"]]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await invoke(...argv), argv.join(" ")).toEqual(general);
    }
    const stop = await invoke("help", "runner", "stop");
    expect(stop).toMatchObject({ code: EXIT_OK, err: "" });
    expect(stop.out.startsWith(`${commandUsage("runner stop")}\n`)).toBe(true);
    for (const argv of [
      ["runner", "stop", "-h"],
      ["-h", "runner", "stop"],
      ["runner", "stop", "--timeout", "0", "--help"],
      ["--root", "/nonexistent", "runner", "stop", "--bogus", "-h"],
      ["--format", "yaml", "runner", "stop", "-h"],
      ["help", "runner", "stop", "--help"],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await invoke(...argv), argv.join(" ")).toEqual(stop);
    }
    expect((await invoke("status", APP, CHIBI, "-h")).out).toContain(commandUsage("status"));
    expect(await invoke("bogus", "-h")).toEqual({
      code: EXIT_USAGE,
      err: `delivery-kit: unknown command "bogus"\n${COMMANDS_HINT}`,
      out: "",
    });
  });

  it("reports a usage error on one line with a one-line hint and no usage", async () => {
    const { root } = makeFixture();
    for (const [argv, hint] of [
      [[], COMMANDS_HINT],
      [["--root"], COMMANDS_HINT],
      [["status", "--root", "a", "--root", "b"], "Hint: run delivery-kit status --help\n"],
      [["check", "--format", "yaml"], CHECK_HINT],
      [["check", APP, "--unknown"], CHECK_HINT],
      [["delivery", "ship", APP, "extra"], "Hint: run delivery-kit delivery ship --help\n"],
      [["runner", "stop", "--timeout", "0"], "Hint: run delivery-kit runner stop --help\n"],
    ] as const) {
      // eslint-disable-next-line no-await-in-loop
      const result = await run(root, ...argv);
      expect(result, argv.join(" ")).toMatchObject({ code: EXIT_USAGE, out: "" });
      const lines = result.err.split("\n");
      expect(lines, argv.join(" ")).toHaveLength(3);
      expect(lines[0], argv.join(" ")).toMatch(/^delivery-kit: \S/u);
      expect(`${lines[1]}\n`, argv.join(" ")).toBe(hint);
    }
    expect((await invoke("--format", "yaml", "check")).err).toBe(
      `delivery-kit: --format must be text or json\n${CHECK_HINT}`,
    );
    expect((await invoke("--format", "--root", root, "check")).err).toBe(
      `delivery-kit: --format needs a value\n${CHECK_HINT}`,
    );
    expect((await invoke("--format=text", "--format", "json", "check")).err).toBe(
      `delivery-kit: --format is given more than once\n${CHECK_HINT}`,
    );
  });

  it("advertises every command form in the help", async () => {
    const help = await invoke("--help");
    expect(help.code).toBe(EXIT_OK);
    expect(help.out).toContain("App operations:");
    expect(help.out).toContain("\nDelivery:\n");
    for (const form of [
      "status [APP...]",
      "check [APP...]",
      "delivery ship APP",
      "delivery show APP [REV]",
      "delivery pause APP --reason TEXT",
      "delivery resume APP [--reason TEXT]",
      "delivery recheck APP",
      "runner start [--notify ADDRESS]...",
      "runner stop [--timeout DURATION]",
      "runner run [--notify ADDRESS]...",
    ]) {
      expect(help.out).toContain(`  ${form}\n`);
    }
  });

  it.each(["bogus", "constructor"])(
    "prints standard usage for an invalid command %s",
    async (command) => {
      expect(await invoke(command)).toEqual({
        code: EXIT_USAGE,
        err: `delivery-kit: unknown command "${command}"\n${COMMANDS_HINT}`,
        out: "",
      });
    },
  );

  it("prints the version as text or, with --format json, as one JSON line", async () => {
    const text = { code: EXIT_OK, err: "", out: `${VERSION}\n` };
    expect(await invoke("--version")).toEqual(text);
    expect(await invoke("--version", "--format", "text")).toEqual(text);
    expect(await invoke("runner", "stop", "--version")).toEqual(text);
    const identity = (digest: string) => ({
      code: EXIT_OK,
      err: "",
      out: `{"schema":1,"distSha256":"${digest}","version":"${VERSION}"}\n`,
    });
    // Without an entry no bundle runs, so the digest is 64 zeros.
    expect(await invoke("--version", "--format", "json")).toEqual(identity(SOURCE_DIGEST));
    expect(await invoke("--format=json", "--version")).toEqual(identity(SOURCE_DIGEST));
    const { base } = makeFixture();
    const entry = join(base, "cli.js");
    writeFileSync(entry, "bundle\n");
    expect(await invokeWith({ entry }, "--version", "--format=json")).toEqual(
      identity(createHash("sha256").update("bundle\n").digest("hex")),
    );
    const absent = { entry: join(base, "missing.js") };
    const missing = await invokeWith(absent, "--version", "--format=json");
    expect(missing).toMatchObject({ code: EXIT_INVALID, out: "" });
    expect(missing.err).toMatch(/^delivery-kit: .*ENOENT/u);
    expect(await invoke("--version", "--json")).toEqual({
      code: EXIT_USAGE,
      err: `delivery-kit: unknown option --json\n${COMMANDS_HINT}`,
      out: "",
    });
    expect((await invoke("--version", "extra")).err).toBe(
      `delivery-kit: unknown command "extra"\n${COMMANDS_HINT}`,
    );
  });
});

describe("status", () => {
  it("prints the root runner and every delivery app with absolute paths and creates no state", async () => {
    const { repos, root } = makeFixture();
    const state = (app: string) => join(root, ".delivery-kit", "apps", app, "bus");
    const result = await run(root, "status");
    expect(result).toMatchObject({ code: EXIT_OK, err: "" });
    expect(result.out.trimEnd().split("\n")).toHaveLength(1);
    expect(result.out.startsWith('{"schema":1,')).toBe(true);
    const report = JSON.parse(result.out);
    expect(report.runner).toMatchObject({
      idle: true,
      identity: null,
      runnerLockHeld: false,
      state: join(root, ".delivery-kit"),
      status: "not running",
    });
    expect(report.apps).toMatchObject([
      {
        appId: APP,
        config: join(repos[APP], "delivery-kit.json"),
        problems: [],
        repo: repos[APP],
        state: state(APP),
        status: "not running",
      },
      { appId: CHIBI, state: state(CHIBI) },
    ]);
    expect(JSON.parse((await run(root, "status", CHIBI)).out).apps).toMatchObject([
      { appId: CHIBI },
    ]);
    expect(existsSync(join(root, ".delivery-kit"))).toBe(false);
  });

  it("says why the local HEAD of an app will not be delivered", async () => {
    const { repos, root } = makeFixture();
    const paths = busPaths(join(root, ".delivery-kit", "apps", APP, "bus"));
    const head = commitFile(repos[APP], "a.txt", "1");
    const skipped = async () =>
      (
        JSON.parse((await run(root, "status", APP)).out) as {
          apps: [{ headSkipped: string | null }];
        }
      ).apps[0].headSkipped;
    expect(await skipped()).toBeNull();
    mkdirSync(paths.gateFailedDir, { recursive: true });
    writeFileSync(join(paths.gateFailedDir, head), "gate\n");
    expect(await skipped()).toBe("gate-failed");
    writeFileSync(paths.lastPushSha, `${head}\n`);
    expect(await skipped()).toBe("pushed");
  });

  it("reports an invalid app configuration as a problem of that app", async () => {
    const { repos, root } = makeFixture();
    writeFixtureJson(join(repos[APP], "delivery-kit.json"), { schema: 1 });
    const result = await run(root, "status");
    expect(result).toMatchObject({ code: EXIT_OK, err: "" });
    const [archie, chibi] = JSON.parse(result.out).apps;
    expect(archie.problems).toContainEqual({
      code: "config-invalid",
      message: "/gate: is required",
      path: join(repos[APP], "delivery-kit.json"),
    });
    expect(chibi.problems).toEqual([]);
  });

  it("exits 1 after its report when a source could not be read or parsed", async () => {
    const { repos, root } = makeFixture();
    const bus = join(root, ".delivery-kit", "apps", APP, "bus");
    const sources: [string, () => void][] = [
      ["error: ", () => writeFileSync(join(repos[APP], "delivery-kit.json"), "{")],
      ["identity unreadable", () => writeFileSync(join(root, ".delivery-kit/runner.json"), "{")],
      ["identity_unreadable", () => writeFileSync(join(bus, "runner.json"), "{")],
      ["control record invalid", () => writeFileSync(join(bus, "delivery-control.json"), "{")],
      ["outbox unreadable", () => writeFileSync(join(bus, "outbox"), "")],
      ["ci_dir_unreadable", () => writeFileSync(join(bus, "ci"), "")],
      ["last_push_unreadable", () => mkdirSync(busPaths(bus).lastPushSha)],
      [
        "ci_status_unreadable",
        () => mkdirSync(ciStatusFile(busPaths(bus), "a".repeat(40)), { recursive: true }),
      ],
      ["deploy_pending_invalid", () => writeFileSync(busPaths(bus).deployPending, "{}")],
    ];
    for (const [named, damage] of sources) {
      mkdirSync(bus, { recursive: true });
      writeFixtureJson(join(repos[APP], "delivery-kit.json"), projectConfig(APP));
      // eslint-disable-next-line no-await-in-loop
      expect((await run(root, "status")).code, named).toBe(EXIT_OK);
      damage();
      // eslint-disable-next-line no-await-in-loop
      const text = await run(root, "status", "--format=text");
      expect(text, named).toMatchObject({ code: EXIT_INVALID, err: "" });
      expect(text.out).toContain(named);
      // eslint-disable-next-line no-await-in-loop
      const json = await run(root, "status");
      expect(json, named).toMatchObject({ code: EXIT_INVALID, err: "" });
      expect(JSON.parse(json.out).apps, named).toHaveLength(2);
      rmSync(join(root, ".delivery-kit"), { recursive: true });
    }
  });
});

describe("several apps", () => {
  it("reports the named apps once each in app ID order", async () => {
    const { root } = makeFixture();
    const ids = async (...argv: string[]) => {
      const result = await run(root, ...argv);
      expect(result, argv.join(" ")).toMatchObject({ code: EXIT_OK, err: "" });
      return (JSON.parse(result.out) as { apps: { appId: string }[] }).apps.map(
        ({ appId }) => appId,
      );
    };
    for (const command of ["status", "check"]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await ids(command, CHIBI, APP, CHIBI), command).toEqual([APP, CHIBI]);
      // eslint-disable-next-line no-await-in-loop
      expect(await ids(command, CHIBI, CHIBI), command).toEqual([CHIBI]);
      // eslint-disable-next-line no-await-in-loop
      expect(await ids(command), command).toEqual([APP, CHIBI]);
    }
  });

  it("refuses the first named app that does not resolve", async () => {
    const { repos, root } = makeFixture();
    installFakeCoordinationKit(root, { [APP]: repos[APP], [CHIBI]: repos[CHIBI], pathless: null });
    for (const command of ["status", "check"]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await run(root, command, APP, "unknown", "pathless"), command).toEqual({
        code: EXIT_REFUSED,
        err: '{"app":"unknown","error":"app-unknown","reason":"Coordination Kit does not list unknown"}\n',
        out: "",
      });
      // eslint-disable-next-line no-await-in-loop
      expect(await run(root, command, "pathless", APP), command).toEqual({
        code: EXIT_REFUSED,
        err:
          '{"app":"pathless","error":"app-path-missing",' +
          '"reason":"Coordination Kit lists pathless without a path"}\n',
        out: "",
      });
    }
    rmSync(join(repos[CHIBI], "delivery-kit.json"));
    const missing = await run(root, "check", APP, CHIBI);
    expect(missing).toMatchObject({ code: EXIT_INVALID, out: "" });
    expect(missing.err).toContain(`${CHIBI} is not a delivery app`);
    rmSync(join(root, "coordination-kit.json"));
    // A root refusal names the app only when one is given.
    expect(await run(root, "status", APP, CHIBI)).toEqual({
      code: EXIT_REFUSED,
      err: '{"error":"config-missing","reason":"no config"}\n',
      out: "",
    });
  });
});

describe("text format", () => {
  it("renders status, check and runner stop briefly and other output as key: value lines", async () => {
    const { repos, root } = makeFixture();
    const text = (...argv: string[]) => run(root, "--format", "text", ...argv);
    expect(await text("status", CHIBI)).toEqual({
      code: EXIT_OK,
      err: "",
      out: [
        "runner: not running, idle",
        `${CHIBI}: not running, delivery unknown, mode scheduled, idle, load limit 24 (configured)`,
        "  initial delivery enabled",
        "",
      ].join("\n"),
    });
    expect(await text("check")).toEqual({
      code: EXIT_OK,
      err: "",
      out: "No problems in 2 apps\n",
    });
    expect(await text("runner", "stop")).toEqual({
      code: EXIT_OK,
      err: "",
      out: "stopped, method none, pid none\n",
    });
    const paused = await run(root, "delivery", "pause", APP, "--reason", "hold", "--format=text");
    expect(paused).toMatchObject({ code: EXIT_OK, err: "" });
    expect(paused.out).toContain("state: paused\n");
    expect(paused.out).toContain("reason: hold\n");
    writeFixtureJson(join(repos[APP], "delivery-kit.json"), { ...projectConfig(APP), schema: 2 });
    const config = join(repos[APP], "delivery-kit.json");
    expect(await text("check", APP)).toEqual({
      code: EXIT_INVALID,
      err: "",
      out: `error: ${config}/schema: must be 1 (config-invalid)\n1 problem\n`,
    });
    expect(await run(root, "--format", "json", "check", CHIBI)).toEqual(
      await run(root, "check", CHIBI),
    );
  });
});
