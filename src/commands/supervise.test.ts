import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import { pinnedCliPath } from "../compatibility.ts";
import { EXIT_INVALID, EXIT_OK, EXIT_REFUSED } from "../lib/cli.ts";
import { sortedJson } from "../lib/json.ts";
import { holdLock } from "../lib/lock.ts";
import { busPaths, ciStatusFile } from "../state/paths.ts";
import { agentPlist } from "../supervision/launchd.ts";
import { unitText } from "../supervision/systemd.ts";
import { invokeWith, runAt } from "../testing/cli.ts";
import { makeFixture } from "../testing/fixtures.ts";
import { makeProject } from "../testing/project.ts";
import { parseCommandArgs } from "./project.ts";
import { fileAddresses } from "./run.ts";
import { durationSeconds } from "./spec.ts";
import { runArguments, stopFailureText } from "./supervise.ts";

describe("run refusal", () => {
  it("exits with the distinct refusal status while another runner holds the lock", async () => {
    const test = makeProject();
    const state = join(test.workspace, ".delivery-kit");
    mkdirSync(state, { recursive: true });
    const holder = holdLock(busPaths(state).runnerLock);
    try {
      const reason = "a runner is already active";
      expect(await runAt(test.workspace, "runner", "run")).toEqual({
        code: EXIT_REFUSED,
        err: `${sortedJson({ error: "runner-active", reason, workspace: test.workspace })}\n`,
        out: "",
      });
      expect(await runAt(test.workspace, "runner", "run", "--format=text")).toEqual({
        code: EXIT_REFUSED,
        err: `delivery-kit: workspace: ${reason} (runner-active)\n`,
        out: "",
      });
    } finally {
      holder.release();
    }
  });
});

describe("start checks", () => {
  it("prints every check problem on stderr in both formats and starts nothing", async () => {
    const test = makeProject();
    const config = join(test.repo, "delivery-kit.json");
    writeFileSync(config, '{"schema": 2, "gate": []}\n');
    for (const format of ["json", "text"]) {
      expect(
        // eslint-disable-next-line no-await-in-loop
        await invokeWith(
          { entry: process.execPath },
          ...["--workspace", test.workspace, "--format", format, "runner", "start"],
        ),
        format,
      ).toEqual({
        code: EXIT_INVALID,
        err:
          `error: ${config}/schema: must be 1 (config-invalid)\n` +
          `error: ${config}/gate: must not be empty (config-invalid)\n`,
        out: "",
      });
    }
    expect(existsSync(busPaths(join(test.workspace, ".delivery-kit")).runnerOut)).toBe(false);
  });
});

describe("runner stop --timeout", () => {
  it("takes a DURATION of 1 to 9999999 seconds, minutes or hours", () => {
    expect(["1s", "15m", "2h", "9999999s"].map(durationSeconds)).toEqual([1, 900, 7200, 9999999]);
    for (const value of ["15m", "9999999h"]) {
      expect(parseCommandArgs("runner stop", [`--timeout=${value}`]).values.timeout).toBe(value);
    }
    for (const value of ["15", "0s", "10000000s", "01m", "1.5h", "-1s", "", "1d", "ten"]) {
      expect(() => parseCommandArgs("runner stop", [`--timeout=${value}`]), value).toThrow(
        "--timeout must be a positive whole number followed by s, m or h, such as 15m",
      );
    }
  });
});

describe("runner stop failure", () => {
  it("names the cause of each failure and nothing for a stop that succeeded", () => {
    const outcome = { failure: null, pid: 42 } as const;
    expect(stopFailureText(outcome, 900, [])).toBeUndefined();
    expect(
      stopFailureText({ ...outcome, failure: "not-idle" }, 900, ["a: ci_watch:abc", "b: x"]),
    ).toBe("not idle within 900 s (a: ci_watch:abc, b: x); the runner was left running");
    const long = stopFailureText({ ...outcome, failure: "not-idle" }, 60, ["a".repeat(400)]);
    expect(long).toBe(
      `not idle within 60 s (${"a".repeat(300)} [truncated]); the runner was left running`,
    );
    expect(stopFailureText({ failure: "identity", pid: null }, 900, [])).toBe(
      "the runner lock is held, but runner.json does not identify its holder; nothing was signalled",
    );
    expect(stopFailureText({ ...outcome, failure: "service" }, 900, [])).toBe(
      "the service manager did not stop the runner within 150 s",
    );
    expect(stopFailureText({ ...outcome, failure: "lock" }, 900, [])).toBe(
      "PID 42 got SIGTERM but did not release the runner lock within 150 s",
    );
    expect(stopFailureText({ ...outcome, failure: "lock", pid: null }, 900, [])).toBe(
      "a runner started during the stop and held the runner lock after 150 s",
    );
  });

  it("prints problems once: in the JSON result, or as text on stderr with nothing done", async () => {
    const test = makeProject();
    const file = busPaths(test.project.busDir).deployPending;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "{}\n");
    const message = "the pending deployment receipt is invalid";
    const reason = "(expected a supported deployment receipt)";
    const json = await runAt(test.workspace, "runner", "stop");
    expect(json).toMatchObject({ code: EXIT_INVALID, err: "" });
    expect(JSON.parse(json.out)).toMatchObject({
      problems: [
        {
          code: "deploy-receipt-invalid",
          message: `${message} ${reason}`,
          path: file,
          subject: test.project.id,
        },
      ],
      stopped: false,
    });
    expect(await runAt(test.workspace, "runner", "stop", "--format=text")).toEqual({
      code: EXIT_INVALID,
      err: `error: ${file}: ${message} ${reason} (deploy-receipt-invalid)\n`,
      out: "",
    });
  });

  it("names in JSON only the idle blockers of each project after a timeout", async () => {
    const test = makeProject();
    const state = join(test.workspace, ".delivery-kit");
    const other = busPaths(join(state, "projects", "chibis-way-home", "bus"));
    const sha = "a".repeat(40);
    writeFileSync(busPaths(test.project.busDir).activeDelivery, "1\n");
    mkdirSync(other.ciDir, { recursive: true });
    writeFileSync(ciStatusFile(other, sha), "running\n");
    const holder = holdLock(busPaths(state).runnerLock);
    try {
      const stopped = await runAt(test.workspace, "runner", "stop", "--timeout", "1s");
      expect(stopped).toMatchObject({
        code: EXIT_INVALID,
        err:
          "delivery-kit: runner stop of workspace: not idle within 1 s (archies-dog-walks: active_delivery, " +
          `chibis-way-home: ci_watch:${sha}); the runner was left running\n`,
      });
      expect(JSON.parse(stopped.out)).toMatchObject({ pid: null, stopped: false });
    } finally {
      holder.release();
    }
  });

  it("says once in text what the wait for an idle runner is for", async () => {
    const test = makeProject();
    const holder = holdLock(busPaths(join(test.workspace, ".delivery-kit")).runnerLock);
    writeFileSync(busPaths(test.project.busDir).activeDelivery, "1\n");
    const blockers = "(archies-dog-walks: active_delivery)";
    const cause = `not idle within 1 s ${blockers}; the runner was left running`;
    const failed = `delivery-kit: runner stop of workspace: ${cause}\n`;
    const argv = ["runner", "stop", "--timeout=1s", "--format=text"];
    try {
      expect(await runAt(test.workspace, ...argv)).toEqual({
        code: EXIT_INVALID,
        err: `delivery-kit: runner stop of workspace: waiting up to 1 s until idle ${blockers}\n${failed}`,
        out: "",
      });
    } finally {
      holder.release();
    }
  });

  it("keeps a cause no result holds on stderr in both formats", async () => {
    const test = makeProject();
    const state = join(test.workspace, ".delivery-kit");
    mkdirSync(state, { recursive: true });
    const holder = holdLock(busPaths(state).runnerLock);
    const err =
      "delivery-kit: runner stop of workspace: the runner lock is held, but runner.json does not " +
      "identify its holder; nothing was signalled\n";
    try {
      const json = await runAt(test.workspace, "runner", "stop");
      expect(json).toMatchObject({ code: EXIT_INVALID, err });
      expect(JSON.parse(json.out)).toMatchObject({ problems: [], stopped: false });
      expect(await runAt(test.workspace, "runner", "stop", "--format=text")).toEqual({
        code: EXIT_INVALID,
        err,
        out: "",
      });
    } finally {
      holder.release();
    }
  });
});

describe("an installed service", () => {
  /** A workspace whose systemd unit waits to restart, until `systemctl` stops it or its runner ends at once. */
  function waiting() {
    const test = makeProject();
    const [bin, runtime] = [join(test.base, "bin"), join(test.base, "run")];
    const state = join(test.base, "active-state");
    mkdirSync(bin);
    mkdirSync(join(runtime, "systemd"), { recursive: true });
    writeFileSync(state, "activating\n");
    const tools = {
      systemctl: `case "$*" in
  *" show "*) read -r active <"${state}"; printf 'LoadState=loaded\\nActiveState=%s\\n' "$active" ;;
  *" stop "* | *" restart "*) echo inactive >"${state}" ;;
esac`,
      "systemd-escape": "echo unit.service",
    };
    for (const [name, script] of Object.entries(tools)) {
      writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`);
      chmodSync(join(bin, name), 0o755);
    }
    const env = { HOME: test.base, PATH: bin, XDG_RUNTIME_DIR: runtime };
    const invoke = (entry: string, ...argv: string[]) =>
      invokeWith(
        { entry, env, platform: "linux" },
        ...["--workspace", test.workspace, "runner", ...argv],
      );
    return { activity: () => readFileSync(state, "utf8"), invoke, workspace: test.workspace };
  }

  it("is stopped with no runner running, so that it starts none later", async () => {
    const { activity, invoke } = waiting();
    expect(await invoke(process.execPath, "stop")).toMatchObject({ code: EXIT_OK, err: "" });
    expect(activity()).toBe("inactive\n");
  });

  it("starts the runner in place of a detached process", async () => {
    const { invoke, workspace } = waiting();
    const cli = pinnedCliPath(workspace);
    mkdirSync(dirname(cli), { recursive: true });
    writeFileSync(cli, "");
    expect(await invoke(cli, "start", "--notify", "ops")).toEqual({
      code: EXIT_INVALID,
      err:
        "delivery-kit: workspace: the runner exited during startup; " +
        "see journalctl --user -u 'unit.service'\n",
      out: "",
    });
    // The service passes this file to runner run.
    const { runnerNotify } = busPaths(join(workspace, ".delivery-kit"));
    expect(readFileSync(runnerNotify, "utf8")).toBe("ops\n");
  });
});

describe("runner service", () => {
  it("prints systemd's unit in both formats outside a workspace too, and needs PATH", async () => {
    const print = (env: NodeJS.ProcessEnv, format: string) =>
      invokeWith({ env, platform: "linux" }, "--format", format, "runner", "service");
    for (const format of ["text", "json"]) {
      // eslint-disable-next-line no-await-in-loop
      const { code, err, out } = await print({ PATH: "/opt/bin" }, format);
      expect({ code, err }).toEqual({ code: 0, err: "" });
      expect(out).toBe(unitText({ node: process.execPath, path: "/opt/bin" }));
    }
    expect(await print({}, "text")).toMatchObject({
      code: EXIT_INVALID,
      err: "delivery-kit: PATH is not set, and the runner needs it\n",
      out: "",
    });
  });

  it("prints launchd's agent of the workspace on macOS, and needs the workspace", async () => {
    const test = makeProject();
    const io = { env: { PATH: "/opt/bin" }, platform: "darwin" } as const;
    expect(await invokeWith(io, "--workspace", test.workspace, "runner", "service")).toEqual({
      code: 0,
      err: "",
      out: agentPlist({ node: process.execPath, path: "/opt/bin", workspace: test.workspace }),
    });
    expect(await invokeWith(io, "runner", "service")).toMatchObject({
      code: EXIT_REFUSED,
      out: "",
    });
  });
});

describe("status of an installed service file", () => {
  it("names a file that this release does not print, in text and as a field, and exits 0", async () => {
    const test = makeProject();
    const env = { HOME: test.base, XDG_RUNTIME_DIR: join(test.base, "run") };
    const io = { env, platform: "linux" } as const;
    const status = (format: string) =>
      invokeWith(io, "--workspace", test.workspace, "--format", format, "status");
    const field = async () => {
      const { code, out } = await status("json");
      const { runner } = JSON.parse(out);
      expect(runner).not.toHaveProperty("serviceFile");
      return [code, runner.serviceOutdated];
    };
    expect(await field()).toEqual([0, null]);
    const file = join(test.base, ".config/systemd/user/delivery-kit@.service");
    mkdirSync(join(test.base, "run", "systemd"), { recursive: true });
    mkdirSync(dirname(file), { recursive: true });
    const printed = unitText({ node: "/node", path: "/bin" });
    writeFileSync(file, printed);
    expect(await field()).toEqual([0, false]);
    expect((await status("text")).out).not.toContain(file);
    writeFileSync(file, printed.replace("SyslogLevel=warning\n", ""));
    expect(await field()).toEqual([0, true]);
    const { code, out } = await status("text");
    expect(code).toBe(0);
    expect(out.split("\n").filter((line) => line.includes(file))).toEqual([
      `  ${file} differs from what this release prints; write it again: ` +
        'see "Run under systemd" in the getting started guide',
    ]);
  });
});

describe("runner run --notify-file", () => {
  it("reads one address per line, none without the file, and refuses another line", async () => {
    const test = makeProject();
    const file = join(test.workspace, "notify");
    const warnings: string[] = [];
    const warn = (message: string) => warnings.push(message);
    expect(fileAddresses(warn, file)).toEqual([]);
    writeFileSync(file, "");
    expect(fileAddresses(warn, file)).toEqual([]);
    writeFileSync(file, "ops\nb/lead\n");
    expect(fileAddresses(warn, file)).toEqual(["ops", "b/lead"]);
    expect(warnings).toEqual([`${file} does not exist yet; failures go to each project alone`]);
    writeFileSync(file, "Not an address\n");
    expect(await runAt(test.workspace, "runner", "run", `--notify-file=${file}`)).toEqual({
      code: EXIT_INVALID,
      err: `delivery-kit: ${file}: each line must be PROJECT or PROJECT/ROLE\n`,
      out: "",
    });
  });
});

describe("the recipients of runner run", () => {
  it("are the --notify addresses and those of the --notify-file", async () => {
    const { repos, workspace } = makeFixture();
    const file = join(workspace, "notify");
    writeFileSync(file, "ops\n");
    // Without a project that can start, the runner records its identity and ends.
    for (const repo of Object.values(repos)) {
      writeFileSync(join(repo, "delivery-kit.json"), "{");
    }
    const argv = ["runner", "run", "--notify", "b/lead", `--notify-file=${file}`];
    expect(await runAt(workspace, ...argv)).toMatchObject({
      code: EXIT_INVALID,
      err: expect.stringContaining("no delivery project is running"),
    });
    const { runnerJson } = busPaths(join(workspace, ".delivery-kit"));
    expect(JSON.parse(readFileSync(runnerJson, "utf8")).notify).toEqual(["b/lead", "ops"]);
  });
});

describe("runner protocol", () => {
  it("refuses the commands that a runner of another protocol would misread", async () => {
    const test = makeProject();
    const paths = busPaths(join(test.workspace, ".delivery-kit"));
    const holder = holdLock(paths.runnerLock);
    const record = (fields: object) => {
      writeFileSync(
        paths.runnerJson,
        JSON.stringify({ pid: 42, token: "t", version: "9.9.9", ...fields }),
      );
      writeFileSync(paths.runnerLock, "t\n");
    };
    try {
      record({ protocol: 2 });
      for (const verb of ["ship", "resume", "recheck", "pause"]) {
        const reason = verb === "pause" ? ["--reason", "x"] : [];
        // eslint-disable-next-line no-await-in-loop
        const refused = await runAt(test.workspace, "delivery", verb, test.project.id, ...reason);
        expect(refused.code, verb).toBe(EXIT_REFUSED);
        expect(JSON.parse(refused.err), verb).toEqual({
          error: "runner-incompatible",
          project: test.project.id,
          workspace: test.workspace,
          reason: expect.stringMatching(
            /runner 9\.9\.9 uses runner protocol 2, .* uses 1; run runner stop/u,
          ),
        });
      }
      const report = async () => JSON.parse((await runAt(test.workspace, "status")).out).runner;
      expect(await report()).toMatchObject({
        problems: [{ code: "runner-incompatible" }],
        protocol: { installed: 1, resident: 2 },
      });
      // A release that recorded no protocol speaks protocol 1.
      record({});
      expect(await report()).toMatchObject({
        problems: [],
        protocol: { installed: 1, resident: 1 },
      });
      const resume = () => runAt(test.workspace, "delivery", "resume", test.project.id);
      expect((await resume()).code).toBe(0);
      // What a stopped runner spoke does not matter.
      record({ protocol: 2 });
      holder.release();
      expect((await resume()).code).toBe(0);
    } finally {
      holder.release();
    }
  });
});

describe("runArguments", () => {
  it("passes the absolute workspace and the --notify values to the detached runner", () => {
    expect(runArguments("/ck", [])).toEqual(["runner", "run", "--workspace", "/ck"]);
    expect(runArguments("/ck", ["games-workspace", "a/b"])).toEqual([
      "runner",
      "run",
      "--workspace",
      "/ck",
      "--notify",
      "games-workspace",
      "--notify",
      "a/b",
    ]);
  });
});
