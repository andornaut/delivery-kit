import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { USAGE } from "./commands/help.ts";
import { COMMANDS, commandUsage, synopsis } from "./commands/spec.ts";
import { SOURCE_DIGEST, VERSION } from "./compatibility.ts";
import { EXIT_INVALID, EXIT_OK, EXIT_REFUSED, EXIT_USAGE } from "./lib/cli.ts";
import { COORDINATION_KIT_CLI } from "./lib/coordination.ts";
import { sortedJson } from "./lib/json.ts";
import { busPaths, ciStatusFile } from "./state/paths.ts";
import { invokeWith, runAt as run } from "./testing/cli.ts";
import { installFakeCoordinationKit } from "./testing/coordination.ts";
import { makeFixture, projectConfig, writeFixtureJson } from "./testing/fixtures.ts";
import { commitFile, gitSync } from "./testing/project.ts";

const PROJECT = "archies-dog-walks";
const CHIBI = "chibis-way-home";
const CHECK_HINT = "Hint: run delivery-kit check --help\n";
const COMMANDS_HINT = "Hint: run delivery-kit --help\n";

const invoke = (...argv: string[]) => invokeWith({}, ...argv);

describe("check", () => {
  it("validates every delivery project and names each configuration", async () => {
    const { repos, workspace } = makeFixture();
    const entry = (project: string) => ({
      projectId: project,
      config: join(repos[project as keyof typeof repos], "delivery-kit.json"),
      problems: [],
      warnings: [],
    });
    const result = await run(workspace, "check");
    expect(result).toMatchObject({ code: EXIT_OK, err: "" });
    expect(result.out.startsWith('{"schema":1,')).toBe(true);
    expect(JSON.parse(result.out)).toEqual({
      projects: [entry(PROJECT), entry(CHIBI)],
      ok: true,
      problems: [],
      schema: 1,
      warnings: [],
      workspace,
    });
    expect(JSON.parse((await run(workspace, "check", PROJECT)).out).projects).toEqual([
      entry(PROJECT),
    ]);
    expect(existsSync(join(workspace, ".delivery-kit"))).toBe(false);
  });

  it("reports a workspace that lists no delivery projects as a workspace problem", async () => {
    const { repos, workspace } = makeFixture();
    for (const repo of Object.values(repos)) {
      rmSync(join(repo, "delivery-kit.json"));
    }
    const message =
      "lists no delivery projects: no listed project checkout holds delivery-kit.json";
    const result = await run(workspace, "check");
    expect(result).toMatchObject({ code: EXIT_INVALID, err: "" });
    expect(JSON.parse(result.out)).toEqual({
      projects: [],
      ok: false,
      problems: [{ code: "projects-none", message, path: workspace }],
      schema: 1,
      warnings: [],
      workspace,
    });
  });

  it("reports a scheduled minute of the week two projects share as a workspace problem", async () => {
    const { repos, workspace } = makeFixture();
    writeFixtureJson(join(repos[CHIBI], "delivery-kit.json"), {
      ...projectConfig(CHIBI),
      cron: "0,30 9 * * 1-5",
    });
    const message =
      `schedule minute Mon 09:00 of the week is used by ${PROJECT}, ${CHIBI} ` +
      "(5 shared minutes of the week)";
    const problem = { code: "schedule-shared", message };
    const result = await run(workspace, "check");
    expect(result).toMatchObject({ code: EXIT_INVALID, err: "" });
    expect(JSON.parse(result.out)).toMatchObject({ ok: false, problems: [problem] });
    expect(JSON.parse((await run(workspace, "check", CHIBI)).out).problems).toEqual([problem]);
    expect((await run(workspace, "check", CHIBI, "--format=text")).out).toBe(
      `1 problem in ${CHIBI} of workspace\nerror: ${workspace}: ${message} (schedule-shared)\n`,
    );
  });

  it("checks one-off projects and initially paused projects, including scheduled overlaps", async () => {
    const { repos, workspace } = makeFixture();
    const oneOff = projectConfig(PROJECT);
    delete oneOff.cron;
    writeFixtureJson(join(repos[PROJECT], "delivery-kit.json"), oneOff);
    writeFixtureJson(join(repos[CHIBI], "delivery-kit.json"), {
      ...projectConfig(PROJECT),
      enabled: false,
    });
    const check = await run(workspace, "check");
    expect(check.code, check.err).toBe(EXIT_OK);
    expect(JSON.parse(check.out).projects).toMatchObject([
      { projectId: PROJECT, problems: [] },
      { projectId: CHIBI, problems: [] },
    ]);
    const report = await run(workspace, "status");
    expect(JSON.parse(report.out).projects).toMatchObject([
      { deliveryMode: "one-off", initialEnabled: true },
      { control: { desired: null }, deliveryMode: "scheduled", initialEnabled: false },
    ]);
    writeFixtureJson(join(repos[PROJECT], "delivery-kit.json"), projectConfig(PROJECT));
    const overlap = await run(workspace, "check");
    expect(overlap.code).toBe(EXIT_INVALID);
    expect(JSON.parse(overlap.out).problems).toMatchObject([{ code: "schedule-shared" }]);
    rmSync(join(repos[CHIBI], ".git"), { recursive: true });
    const invalid = await run(workspace, "check", CHIBI);
    expect(invalid.code).toBe(EXIT_INVALID);
    expect(JSON.parse(invalid.out).projects[0].problems.length).toBeGreaterThan(0);
    expect(existsSync(join(workspace, ".delivery-kit"))).toBe(false);
  });

  it("accepts hosted pins to any release with the running package's hosted code", async () => {
    const { base, repos, workspace } = makeFixture();
    const project = repos[CHIBI];
    const workflow = join(project, ".github/workflows/test.yml");
    const tool = join(base, "tool");
    mkdirSync(join(tool, "dist"), { recursive: true });
    mkdirSync(join(project, ".github/workflows"), { recursive: true });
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
        "--workspace",
        workspace,
        "check",
        CHIBI,
        "--format=json",
      );
    configure("v12.2.0");
    const refused = await check();
    expect(refused.code).toBe(EXIT_INVALID);
    expect(JSON.parse(refused.out).projects[0].problems).toEqual([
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
    expect((await run(workspace, "check", CHIBI, "--format=text")).out).toBe(
      `1 problem in ${CHIBI} of workspace\n` +
        `error: ${CHIBI}: the running Delivery Kit has no valid HOSTED_COMMITS (hosted-commits-missing)\n`,
    );
  });

  it("accepts a Cloudflare project whose remote HEAD names a branch other than main", async () => {
    const { repos, workspace } = makeFixture();
    execFileSync("git", [
      "-C",
      repos[CHIBI],
      "symbolic-ref",
      "refs/remotes/origin/HEAD",
      "refs/remotes/origin/release",
    ]);
    const result = await run(workspace, "check", CHIBI);
    expect(result).toMatchObject({ code: EXIT_OK, err: "" });
    expect(JSON.parse(result.out)).toMatchObject({
      projects: [{ projectId: CHIBI, problems: [] }],
      ok: true,
    });
  });

  it("reports the Git settings a checkout cannot supply alongside its configuration", async () => {
    const { repos, workspace } = makeFixture();
    const repo = repos[PROJECT];
    execFileSync("git", ["-C", repo, "remote", "add", "upstream", "https://github.com/o/n.git"]);
    const message = "has Git remotes origin, upstream; delivery needs exactly one remote";
    const several = { code: "git-remote-count", message, path: repo };
    const result = await run(workspace, "check", PROJECT);
    expect(result).toMatchObject({ code: EXIT_INVALID, err: "" });
    expect(JSON.parse(result.out)).toMatchObject({
      projects: [{ projectId: PROJECT, problems: [several] }],
    });
    expect(await run(workspace, "delivery", "ship", PROJECT)).toEqual({
      code: EXIT_INVALID,
      err: `error: ${repo}: ${message} (git-remote-count)\n`,
      out: "",
    });
    // pause does not load the configuration, so it still holds deliveries.
    expect((await run(workspace, "delivery", "pause", PROJECT, "--reason", "x")).code).toBe(
      EXIT_OK,
    );
    writeFixtureJson(join(repo, "delivery-kit.json"), { ...projectConfig(PROJECT), schema: 2 });
    expect(JSON.parse((await run(workspace, "check", PROJECT)).out).projects[0].problems).toEqual([
      {
        code: "config-invalid",
        message: "/schema: must be 1",
        path: join(repo, "delivery-kit.json"),
      },
      several,
    ]);
  });

  it("warns of a listed project whose folder is gone, and passes", async () => {
    const { repos, workspace } = makeFixture();
    rmSync(repos[PROJECT], { force: true, recursive: true });
    const result = await run(workspace, "check");
    expect(result).toMatchObject({ code: EXIT_OK, err: "" });
    expect(JSON.parse(result.out)).toMatchObject({
      ok: true,
      problems: [],
      projects: [{ projectId: CHIBI }],
      warnings: [
        {
          code: "project-folder-missing",
          message: expect.any(String),
          path: repos[PROJECT],
          subject: PROJECT,
        },
      ],
    });
    expect(JSON.parse((await run(workspace, "check", CHIBI)).out).warnings).toEqual([]);
  });

  it("warns only for forbidden paths tracked on the delivered branch, and passes", async () => {
    const { repos, workspace } = makeFixture();
    const repo = repos[CHIBI];
    commitFile(repo, "README.md", "");
    gitSync(repo, "switch", "-c", "release");
    gitSync(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/release");
    writeFileSync(join(repo, "AGENTS.md"), "");
    expect(JSON.parse((await run(workspace, "check", CHIBI)).out).projects[0].warnings).toEqual([]);
    commitFile(repo, "AGENTS.md", "");
    gitSync(repo, "switch", "main");
    const result = await run(workspace, "check", CHIBI);
    expect(result).toMatchObject({ code: EXIT_OK, err: "" });
    expect(JSON.parse(result.out).projects[0].warnings).toEqual([
      {
        code: "tracked-path-forbidden",
        message: "is tracked on release; the gate refuses every commit that has it",
        path: join(repo, "AGENTS.md"),
      },
    ]);
  });

  it("ignores listed projects without delivery-kit.json unless named", async () => {
    const { repos, workspace } = makeFixture();
    rmSync(join(repos[PROJECT], "delivery-kit.json"));
    expect(JSON.parse((await run(workspace, "check")).out).projects).toMatchObject([
      { projectId: CHIBI },
    ]);
    const named = await run(workspace, "check", PROJECT);
    expect(named).toMatchObject({ code: EXIT_INVALID, out: "" });
    expect(named.err).toContain(
      `${PROJECT} is not a delivery project: ${join(repos[PROJECT], "delivery-kit.json")} is missing`,
    );
  });
});

describe("project resolution", () => {
  it("requires PROJECT only on the project commands and refuses one on the runner commands", async () => {
    const { workspace } = makeFixture();
    for (const command of [
      "delivery ship",
      "delivery show",
      "delivery pause",
      "delivery resume",
      "delivery recheck",
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const missing = await run(workspace, ...command.split(" "));
      expect(missing, command).toMatchObject({ code: EXIT_USAGE, out: "" });
      expect(missing.err, command).toBe(
        `delivery-kit: PROJECT is required\nHint: run delivery-kit ${command} --help\n`,
      );
    }
    for (const verb of ["start", "stop", "run"]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await run(workspace, "runner", verb, PROJECT), verb).toMatchObject({
        code: EXIT_USAGE,
        err: expect.stringContaining("delivery-kit: unexpected argument\n"),
      });
    }
    expect(await run(workspace, "check", PROJECT, "Chibi")).toEqual({
      code: EXIT_USAGE,
      err: `delivery-kit: PROJECT must be a project ID\n${CHECK_HINT}`,
      out: "",
    });
    expect(await run(workspace, "status", "Archie")).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("PROJECT must be a project ID"),
    });
    expect(existsSync(join(workspace, ".delivery-kit"))).toBe(false);
  });

  it("rejects a missing or invalid option as a usage error before resolving the workspace", async () => {
    const outside = makeFixture().base;
    for (const argv of [
      ["delivery", "ship"],
      ["delivery", "ship", PROJECT, "--key", "k"],
      ["delivery", "pause", PROJECT],
      ["delivery", "pause", PROJECT, "--reason", " "],
      ["delivery", "resume", PROJECT, "--reason="],
      ["runner", "stop", "--timeout", "15"],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const result = await run(outside, ...argv);
      expect(result, argv.join(" ")).toMatchObject({ code: EXIT_USAGE, out: "" });
      expect(result.err, argv.join(" ")).not.toContain("Coordination Kit");
    }
    expect((await run(outside, "delivery", "pause", PROJECT)).err).toContain(
      "--reason is required",
    );
    expect((await run(outside, "delivery", "pause", PROJECT, "--reason", " ")).err).toContain(
      "--reason must have 1 to 4096 characters",
    );
  });

  it("refuses an unknown project or one without a path, as text or as a JSON line", async () => {
    const { repos, workspace } = makeFixture();
    installFakeCoordinationKit(workspace, { [PROJECT]: repos[PROJECT], pathless: null });
    const refused = (err: string) => ({ code: EXIT_REFUSED, err: `${err}\n`, out: "" });
    const unknown = "Coordination Kit does not list unknown in workspace";
    expect(await run(workspace, "status", "unknown")).toEqual(
      refused(
        sortedJson({
          error: "project-unknown",
          project: "unknown",
          reason: unknown,
          workspace,
        }),
      ),
    );
    expect(await run(workspace, "status", "unknown", "--format=text")).toEqual(
      refused(`delivery-kit: ${unknown} (project-unknown)`),
    );
    expect(await run(workspace, "check", "pathless")).toEqual(
      refused(
        '{"error":"project-path-missing","project":"pathless","reason":"Coordination Kit lists ' +
          `pathless without a path in workspace","workspace":"${workspace}"}`,
      ),
    );
    rmSync(join(workspace, "coordination-kit.json"));
    expect(await run(workspace, "status", PROJECT)).toEqual(
      refused(
        `{"error":"config-missing","project":"${PROJECT}","reason":"no config","workspace":"${workspace}"}`,
      ),
    );
    expect(await run(workspace, "status")).toEqual(
      refused(`{"error":"config-missing","reason":"no config","workspace":"${workspace}"}`),
    );
  });

  it("prints a refusal without a reason as its code alone", async () => {
    const { workspace } = makeFixture();
    writeFileSync(
      join(workspace, COORDINATION_KIT_CLI),
      [
        'if (process.argv.includes("--version")) console.log(\'{"interface":6,"version":"0.38.0"}\');',
        'else { console.error(\'{"error":"registry-invalid"}\'); process.exitCode = 3; }',
      ].join("\n"),
    );
    expect(await run(workspace, "status", "--format=text")).toMatchObject({
      code: EXIT_REFUSED,
      err: "delivery-kit: workspace: registry-invalid\n",
    });
    expect((await run(workspace, "status")).err).toBe(
      `{"error":"registry-invalid","workspace":"${workspace}"}\n`,
    );
  });

  it("refuses without a supported Coordination Kit", async () => {
    const { repos, workspace } = makeFixture();
    installFakeCoordinationKit(workspace, { [PROJECT]: repos[PROJECT] }, { interface: 1 });
    expect(await run(workspace, "status", "--format=text")).toEqual({
      code: EXIT_REFUSED,
      err:
        "delivery-kit: workspace: Coordination Kit 0.38.0 has interface 1, not 6; " +
        "install a Delivery Kit release that supports it (kit-unsupported)\n",
      out: "",
    });
    const { base } = makeFixture();
    const missing = await run(base, "status");
    expect(missing).toMatchObject({ code: EXIT_REFUSED, out: "" });
    expect(JSON.parse(missing.err)).toEqual({
      error: "kit-missing",
      reason: expect.stringContaining("Coordination Kit is not installed: "),
      workspace: base,
    });
  });

  it("takes --workspace, else COORDINATION_KIT_WORKSPACE, else the working directory", async () => {
    const { workspace } = makeFixture();
    const expected = await run(workspace, "status", PROJECT);
    expect(expected.code).toBe(EXIT_OK);
    expect(await invoke("status", PROJECT, `--workspace=${workspace}`, "--format=json")).toEqual(
      expected,
    );
    expect(
      await invokeWith(
        { env: { COORDINATION_KIT_WORKSPACE: workspace } },
        "status",
        PROJECT,
        "--format=json",
      ),
    ).toEqual(expected);
    expect(await invokeWith({ cwd: workspace }, "status", PROJECT, "--format=json")).toEqual(
      expected,
    );
    expect(
      await invokeWith(
        { cwd: workspace, env: { COORDINATION_KIT_WORKSPACE: "" } },
        "status",
        PROJECT,
        "--format=json",
      ),
    ).toEqual(expected);
    const old = { COORDINATION_KIT_ROOT: "/nonexistent" };
    expect(
      await invokeWith({ cwd: workspace, env: old }, "status", PROJECT, "--format=json"),
    ).toEqual(expected);
    expect(await invoke("status", `--root=${workspace}`)).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("unknown option --root"),
    });
    expect(await run(workspace, "status", PROJECT, "--workspace=unused")).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("--workspace is given more than once"),
    });
    expect(await run(workspace, "status", PROJECT, "--", "--workspace=unused")).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("PROJECT must be a project ID"),
    });
  });

  it("validates --notify addresses on the runner commands only", async () => {
    const { workspace } = makeFixture();
    for (const address of ["Games", "a/b/c", "a.b"]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await run(workspace, "runner", "run", "--notify", address)).toMatchObject({
        code: EXIT_USAGE,
        err: expect.stringContaining("delivery-kit: --notify must be PROJECT or PROJECT/ROLE\n"),
      });
    }
    expect(await run(workspace, "status", PROJECT, "--notify", "games-workspace")).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("delivery-kit: unknown option --notify\n"),
    });
  });
});

describe("dispatcher", () => {
  it("shows syntax help for invalid runner arguments and exits 1 with only the cause for a runtime error", async () => {
    const { workspace } = makeFixture();
    const syntax = await run(workspace, "runner", "run", "--unknown");
    expect(syntax.code).toBe(EXIT_USAGE);
    expect(syntax.err).toMatch(
      /^delivery-kit: [^\n]*\nHint: run delivery-kit runner run --help\n$/u,
    );

    mkdirSync(join(workspace, ".delivery-kit", "runner.lock"), { recursive: true });
    const failure = await run(workspace, "runner", "run");
    expect(failure).toMatchObject({ code: EXIT_INVALID, out: "" });
    expect(failure.err).toContain("runner.lock");
    expect(failure.err).not.toContain("--help");
    expect(failure.err).not.toContain("usage:");
    for (const verb of ["start", "stop", "run"]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await run(workspace, verb), verb).toEqual({
        code: EXIT_USAGE,
        err: `delivery-kit: unknown command "${verb}"\n${COMMANDS_HINT}`,
        out: "",
      });
    }
    for (const [argv, problem] of [
      [["runner"], "runner requires a verb: start, stop, run or service"],
      [["runner", "--notify", "a"], "runner requires a verb: start, stop, run or service"],
      [["runner", "status"], 'unknown command "runner status"'],
      [["delivery"], "delivery requires a verb: ship, show, pause, resume or recheck"],
      [["delivery", PROJECT], 'unknown command "delivery archies-dog-walks"'],
      [["delivery", "request", PROJECT], 'unknown command "delivery request"'],
      [["delivery", "check", PROJECT], 'unknown command "delivery check"'],
    ] as const) {
      // eslint-disable-next-line no-await-in-loop
      expect(await run(workspace, ...argv), argv.join(" ")).toEqual({
        code: EXIT_USAGE,
        err: `delivery-kit: ${problem}\nHint: run delivery-kit ${argv[0]} --help\n`,
        out: "",
      });
    }
    for (const command of ["deliver", "pause", "resume", "recheck", "ci", "request"]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await run(workspace, command, PROJECT), command).toEqual({
        code: EXIT_USAGE,
        err: `delivery-kit: unknown command "${command}"\n${COMMANDS_HINT}`,
        out: "",
      });
    }
  });

  it("never prints an option's value in a usage error", async () => {
    for (const [problem, ...argv] of [
      ["unknown option --bogus", "status", PROJECT, "--bogus=SECRET"],
      ["unknown option --bogus", "--bogus=SECRET", "status"],
      ["unknown option -x", "status", "-xSECRET"],
      ["unknown option --json", "--version", "--json=SECRET"],
      ["--reason needs a value", "delivery", "pause", PROJECT, "--reason", "-SECRET"],
      ["unexpected argument", "delivery", "pause", PROJECT, "--reason", "hold", "SECRET"],
      ["--timeout must be a positive whole number", "runner", "stop", "--timeout=SECRET"],
      ["--notify must be PROJECT or PROJECT/ROLE", "runner", "start", "--notify=SECRET"],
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
      out: expect.stringContaining(
        "validate each delivery-kit.json and the pins of the hosted workflow",
      ),
    });
    expect(await invoke("runner", "stop", "--help")).toEqual({
      code: EXIT_OK,
      err: "",
      out: [
        "usage: delivery-kit runner stop [--timeout DURATION]",
        "",
        "wait until every project is idle, then stop the runner",
        "",
        "Waits 15m by default. If a project is still busy, the runner keeps running.",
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
      "  runner run [--notify ADDRESS]... [--notify-file FILE]",
      "  runner service",
    ]);
    expect(await invoke("runner", "-h")).toEqual(runner);
    const delivery = await invoke("help", "delivery");
    expect(delivery).toMatchObject({ code: EXIT_OK, err: "" });
    expect(delivery.out.split("\n").filter((line) => line.startsWith("  delivery "))).toEqual([
      "  delivery ship PROJECT",
      "  delivery show PROJECT [REV]",
      "  delivery pause PROJECT --reason TEXT",
      "  delivery resume PROJECT [--reason TEXT]",
      "  delivery recheck PROJECT",
    ]);
    expect(await invoke("delivery", "--help")).toEqual(delivery);
    expect(await invoke("help", "bogus")).toEqual({
      code: EXIT_USAGE,
      err: `delivery-kit: unknown command "bogus"\n${COMMANDS_HINT}`,
      out: "",
    });
    // After the terminator, --help is the PROJECT positional, not a help request.
    expect(await invoke("status", "--", "--help")).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("PROJECT must be a project ID"),
      out: "",
    });
  });

  it("lists every command once in the general help", () => {
    const listed = USAGE.split("\n").filter((line) =>
      COMMANDS.some((command) => line === `  ${synopsis(command)}`),
    );
    expect(listed).toHaveLength(COMMANDS.length);
    expect(new Set(listed).size).toBe(COMMANDS.length);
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
      ["--workspace", "/nonexistent", "runner", "stop", "--bogus", "-h"],
      ["--format", "yaml", "runner", "stop", "-h"],
      ["help", "runner", "stop", "--help"],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await invoke(...argv), argv.join(" ")).toEqual(stop);
    }
    expect((await invoke("status", PROJECT, CHIBI, "-h")).out).toContain(commandUsage("status"));
    expect(await invoke("bogus", "-h")).toEqual({
      code: EXIT_USAGE,
      err: `delivery-kit: unknown command "bogus"\n${COMMANDS_HINT}`,
      out: "",
    });
  });

  it("reports a usage error on one line with a one-line hint and no usage", async () => {
    const { workspace } = makeFixture();
    for (const [argv, hint] of [
      [[], COMMANDS_HINT],
      [["--workspace"], COMMANDS_HINT],
      [
        ["status", "--workspace", "a", "--workspace", "b"],
        "Hint: run delivery-kit status --help\n",
      ],
      [["check", "--format", "yaml"], CHECK_HINT],
      [["check", PROJECT, "--unknown"], CHECK_HINT],
      [["delivery", "ship", PROJECT, "extra"], "Hint: run delivery-kit delivery ship --help\n"],
      [["runner", "stop", "--timeout", "0"], "Hint: run delivery-kit runner stop --help\n"],
    ] as const) {
      // eslint-disable-next-line no-await-in-loop
      const result = await run(workspace, ...argv);
      expect(result, argv.join(" ")).toMatchObject({ code: EXIT_USAGE, out: "" });
      const lines = result.err.split("\n");
      expect(lines, argv.join(" ")).toHaveLength(3);
      expect(lines[0], argv.join(" ")).toMatch(/^delivery-kit: \S/u);
      expect(`${lines[1]}\n`, argv.join(" ")).toBe(hint);
    }
    expect((await invoke("--format", "yaml", "check")).err).toBe(
      `delivery-kit: --format must be text or json\n${CHECK_HINT}`,
    );
    expect((await invoke("--format", "--workspace", workspace, "check")).err).toBe(
      `delivery-kit: --format needs a value\n${CHECK_HINT}`,
    );
    expect((await invoke("--format=text", "--format", "json", "check")).err).toBe(
      `delivery-kit: --format is given more than once\n${CHECK_HINT}`,
    );
  });

  it("advertises every command form in the help", async () => {
    const help = await invoke("--help");
    expect(help.code).toBe(EXIT_OK);
    expect(help.out).toContain("\nWorkspace:\n");
    expect(help.out).toContain("\nDelivery:\n");
    for (const form of [
      "status [PROJECT...]",
      "check [PROJECT...]",
      "delivery ship PROJECT",
      "delivery show PROJECT [REV]",
      "delivery pause PROJECT --reason TEXT",
      "delivery resume PROJECT [--reason TEXT]",
      "delivery recheck PROJECT",
      "runner start [--notify ADDRESS]...",
      "runner stop [--timeout DURATION]",
      "runner run [--notify ADDRESS]... [--notify-file FILE]",
      "runner service",
      "workspace move PATH [--dry-run]",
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
  it("prints the workspace runner and every delivery project with absolute paths and creates no state", async () => {
    const { repos, workspace } = makeFixture();
    const state = (project: string) => join(workspace, ".delivery-kit", "projects", project, "bus");
    const result = await run(workspace, "status");
    expect(result).toMatchObject({ code: EXIT_OK, err: "" });
    expect(result.out.trimEnd().split("\n")).toHaveLength(1);
    expect(result.out.startsWith('{"schema":1,')).toBe(true);
    const report = JSON.parse(result.out);
    expect(report.runner).toMatchObject({
      idle: true,
      identity: null,
      runnerLockHeld: false,
      state: join(workspace, ".delivery-kit"),
      status: "not running",
    });
    expect(report.projects).toMatchObject([
      {
        projectId: PROJECT,
        config: join(repos[PROJECT], "delivery-kit.json"),
        problems: [],
        repo: repos[PROJECT],
        state: state(PROJECT),
        status: "not running",
      },
      { projectId: CHIBI, state: state(CHIBI) },
    ]);
    expect(JSON.parse((await run(workspace, "status", CHIBI)).out).projects).toMatchObject([
      { projectId: CHIBI },
    ]);
    expect(existsSync(join(workspace, ".delivery-kit"))).toBe(false);
  });

  it("says why the local HEAD of a project will not be delivered", async () => {
    const { repos, workspace } = makeFixture();
    const paths = busPaths(join(workspace, ".delivery-kit", "projects", PROJECT, "bus"));
    const head = commitFile(repos[PROJECT], "a.txt", "1");
    const skipped = async () =>
      (
        JSON.parse((await run(workspace, "status", PROJECT)).out) as {
          projects: [{ headSkipped: string | null }];
        }
      ).projects[0].headSkipped;
    expect(await skipped()).toBeNull();
    mkdirSync(paths.gateFailedDir, { recursive: true });
    writeFileSync(join(paths.gateFailedDir, head), "gate\n");
    expect(await skipped()).toBe("gate-failed");
    writeFileSync(paths.lastPushSha, `${head}\n`);
    expect(await skipped()).toBe("pushed");
  });

  it("reports an invalid project configuration as a problem of that project", async () => {
    const { repos, workspace } = makeFixture();
    writeFixtureJson(join(repos[PROJECT], "delivery-kit.json"), { schema: 1 });
    const result = await run(workspace, "status");
    expect(result).toMatchObject({ code: EXIT_OK, err: "" });
    const [archie, chibi] = JSON.parse(result.out).projects;
    expect(archie.problems).toContainEqual({
      code: "config-invalid",
      message: "/gate: is required",
      path: join(repos[PROJECT], "delivery-kit.json"),
    });
    expect(chibi.problems).toEqual([]);
  });

  it("exits 1 after its report when a source could not be read or parsed", async () => {
    const { repos, workspace } = makeFixture();
    const bus = join(workspace, ".delivery-kit", "projects", PROJECT, "bus");
    const sources: [string, () => void][] = [
      ["error: ", () => writeFileSync(join(repos[PROJECT], "delivery-kit.json"), "{")],
      [
        "identity unreadable",
        () => writeFileSync(join(workspace, ".delivery-kit/runner.json"), "{"),
      ],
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
      writeFixtureJson(join(repos[PROJECT], "delivery-kit.json"), projectConfig(PROJECT));
      // eslint-disable-next-line no-await-in-loop
      expect((await run(workspace, "status")).code, named).toBe(EXIT_OK);
      damage();
      // eslint-disable-next-line no-await-in-loop
      const text = await run(workspace, "status", "--format=text");
      expect(text, named).toMatchObject({ code: EXIT_INVALID, err: "" });
      expect(text.out).toContain(named);
      // eslint-disable-next-line no-await-in-loop
      const json = await run(workspace, "status");
      expect(json, named).toMatchObject({ code: EXIT_INVALID, err: "" });
      expect(JSON.parse(json.out).projects, named).toHaveLength(2);
      rmSync(join(workspace, ".delivery-kit"), { recursive: true });
    }
    // Three commands for each source are slow on a hosted macOS runner.
  }, 20_000);
});

describe("several projects", () => {
  it("reports the named projects once each in project ID order", async () => {
    const { workspace } = makeFixture();
    const ids = async (...argv: string[]) => {
      const result = await run(workspace, ...argv);
      expect(result, argv.join(" ")).toMatchObject({ code: EXIT_OK, err: "" });
      return (JSON.parse(result.out) as { projects: { projectId: string }[] }).projects.map(
        ({ projectId }) => projectId,
      );
    };
    for (const command of ["status", "check"]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await ids(command, CHIBI, PROJECT, CHIBI), command).toEqual([PROJECT, CHIBI]);
      // eslint-disable-next-line no-await-in-loop
      expect(await ids(command, CHIBI, CHIBI), command).toEqual([CHIBI]);
      // eslint-disable-next-line no-await-in-loop
      expect(await ids(command), command).toEqual([PROJECT, CHIBI]);
    }
  });

  it("refuses the first named project that does not resolve", async () => {
    const { repos, workspace } = makeFixture();
    installFakeCoordinationKit(workspace, {
      [PROJECT]: repos[PROJECT],
      [CHIBI]: repos[CHIBI],
      pathless: null,
    });
    for (const command of ["status", "check"]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await run(workspace, command, PROJECT, "unknown", "pathless"), command).toEqual({
        code: EXIT_REFUSED,
        err:
          '{"error":"project-unknown","project":"unknown","reason":"Coordination Kit does not list ' +
          `unknown in workspace","workspace":"${workspace}"}\n`,
        out: "",
      });
      // eslint-disable-next-line no-await-in-loop
      expect(await run(workspace, command, "pathless", PROJECT), command).toEqual({
        code: EXIT_REFUSED,
        err:
          '{"error":"project-path-missing","project":"pathless","reason":"Coordination Kit lists ' +
          `pathless without a path in workspace","workspace":"${workspace}"}\n`,
        out: "",
      });
    }
    rmSync(join(repos[CHIBI], "delivery-kit.json"));
    const missing = await run(workspace, "check", PROJECT, CHIBI);
    expect(missing).toMatchObject({ code: EXIT_INVALID, out: "" });
    expect(missing.err).toContain(`${CHIBI} is not a delivery project`);
    rmSync(join(workspace, "coordination-kit.json"));
    // A workspace refusal names the project only when one is given.
    expect(await run(workspace, "status", PROJECT, CHIBI)).toEqual({
      code: EXIT_REFUSED,
      err: `{"error":"config-missing","reason":"no config","workspace":"${workspace}"}\n`,
      out: "",
    });
  });
});

describe("text format", () => {
  it("renders status, check and runner stop briefly, and a pause in one sentence", async () => {
    const { repos, workspace } = makeFixture();
    const text = (...argv: string[]) => run(workspace, "--format", "text", ...argv);
    expect(await text("status", CHIBI)).toEqual({
      code: EXIT_OK,
      err: "",
      out: [
        "Status of workspace",
        "runner: not running, idle",
        `${CHIBI}: idle, delivery unknown`,
        "  initial delivery enabled",
        "",
      ].join("\n"),
    });
    expect(await text("check")).toEqual({
      code: EXIT_OK,
      err: "",
      out: "No problems in 2 projects of workspace\n",
    });
    expect(await text("runner", "stop")).toEqual({
      code: EXIT_OK,
      err: "",
      out: "stopped the runner of workspace, method none, pid none\n",
    });
    const paused = await run(
      workspace,
      "delivery",
      "pause",
      PROJECT,
      "--reason",
      "hold",
      "--format=text",
    );
    expect(paused).toEqual({
      code: EXIT_OK,
      err: "",
      out: `paused delivery in ${PROJECT} of workspace, reason: hold\n`,
    });
    writeFixtureJson(join(repos[PROJECT], "delivery-kit.json"), {
      ...projectConfig(PROJECT),
      schema: 2,
    });
    const config = join(repos[PROJECT], "delivery-kit.json");
    expect(await text("check", PROJECT)).toEqual({
      code: EXIT_INVALID,
      err: "",
      out: `1 problem in ${PROJECT} of workspace\nerror: ${config}/schema: must be 1 (config-invalid)\n`,
    });
    expect(await run(workspace, "--format", "json", "check", CHIBI)).toEqual(
      await run(workspace, "check", CHIBI),
    );
  });
});
