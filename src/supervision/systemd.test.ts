import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { EXIT_WAIT_SECONDS } from "./lifecycle.ts";
import { KILL_SECONDS, type RunCommand } from "./service.ts";
import { systemdUnit, unitInCgroup, unitText } from "./systemd.ts";

const NAME = "delivery-kit@srv-a\\x2db.service";

function withManager(): NodeJS.ProcessEnv {
  const dir = mkdtempSync(join(tmpdir(), "runtime-"));
  mkdirSync(join(dir, "systemd"));
  return { XDG_RUNTIME_DIR: dir };
}

/** systemd's tools with one unit whose properties are `shown`; `calls` records what they ran. */
function tools(shown: string, calls: string[] = [], showStatus = 0): () => RunCommand {
  return () => (command, args) => {
    calls.push([command, ...args].join(" "));
    const out = (stdout: string, status = 0) => ({ status, stderr: "no bus\n", stdout });
    if (command === "systemd-escape") {
      return out(`${NAME}\n`);
    }
    return args.includes("show") ? out(shown, showStatus) : out("");
  };
}

describe("runner service", () => {
  it("runs the instance's own Delivery Kit with the given Node and PATH", () => {
    const text = unitText({ node: "/opt/no de$/node", path: '/a%b:/c"d:/$e' });
    expect(text.split("\n")).toEqual([
      "[Unit]",
      "Description=Delivery Kit runner of %f",
      "",
      "[Service]",
      'ExecStart="/opt/no de$$/node" "%f/node_modules/@andornaut/delivery-kit/dist/cli.js" runner run ' +
        '--workspace "%f" --notify-file "%f/.delivery-kit/runner-notify"',
      "WorkingDirectory=%f",
      'Environment="PATH=/a%%b:/c\\"d:/$e"',
      "UnsetEnvironment=SSH_AUTH_SOCK",
      "SyslogIdentifier=delivery-kit",
      "SyslogLevel=warning",
      "Restart=always",
      "RestartSec=30",
      "SuccessExitStatus=143",
      "KillMode=mixed",
      "TimeoutStopSec=180",
      "OOMPolicy=continue",
      "",
      "[Install]",
      "WantedBy=default.target",
      "",
    ]);
    expect(KILL_SECONDS).toBeGreaterThan(EXIT_WAIT_SECONDS);
  });
});

describe("the installed unit", () => {
  it("is absent without a user service manager, without systemctl, uninstalled or masked", () => {
    const loaded = tools("LoadState=loaded\nActiveState=active\nMainPID=7\n");
    expect(systemdUnit({ XDG_RUNTIME_DIR: "/nonexistent" }, "/srv/a-b", loaded)).toBeNull();
    const missing = () => () => ({
      error: Object.assign(new Error("spawn"), { code: "ENOENT" }),
      status: null,
      stderr: "",
      stdout: "",
    });
    expect(systemdUnit(withManager(), "/srv/a-b", missing)).toBeNull();
    for (const state of ["not-found", "masked"]) {
      expect(systemdUnit(withManager(), "/srv/a-b", tools(`LoadState=${state}\n`))).toBeNull();
    }
  });

  it("fails with the cause when systemd does not answer or cannot load it", () => {
    const silent = tools("", [], 1);
    expect(() => systemdUnit(withManager(), "/srv/a-b", silent)).toThrow("failed: no bus");
    const broken = tools("LoadState=bad-setting\n");
    expect(() => systemdUnit(withManager(), "/srv/a-b", broken)).toThrow(
      `cannot load ${NAME}: LoadState is bad-setting`,
    );
    const late = Object.assign(new Error("timed out"), { code: "ETIMEDOUT" });
    const loaded = tools("LoadState=loaded\n")();
    const stuck = () => (command: string, args: readonly string[]) =>
      args.includes("stop")
        ? { error: late, status: null, stderr: "", stdout: "" }
        : loaded(command, args);
    const unit = systemdUnit(withManager(), "/srv/a-b", stuck)!;
    expect(() => unit.stop()).toThrow("failed: timed out");
    expect(() => unit.state()).toThrow(`shows no ActiveState for ${NAME}`);
  });

  it("names the workspace's instance and acts on it", () => {
    const calls: string[] = [];
    const shown = "LoadState=loaded\nActiveState=active\nMainPID=7\n";
    const unit = systemdUnit(withManager(), "/srv/a-b", tools(shown, calls))!;
    expect(calls).toContain("systemd-escape --path --template=delivery-kit@.service /srv/a-b");
    expect(unit.name).toBe(NAME);
    expect(unit.state()).toEqual({ activity: "running", pid: 7 });
    expect(unit.log).toBe(`journalctl --user -u '${NAME}'`);
    calls.length = 0;
    const warnings: string[] = [];
    unit.start((text) => warnings.push(text));
    // What systemctl says although it succeeded, such as that the file changed without a daemon-reload.
    expect(warnings).toEqual(["no bus"]);
    unit.stop();
    expect(calls).toEqual([
      `systemctl --user restart -- ${NAME}`,
      `systemctl --user stop --no-block -- ${NAME}`,
    ]);
  });

  it.each([
    ["active", "running"],
    ["activating", "waiting"],
    ["deactivating", "waiting"],
    ["inactive", "stopped"],
    ["failed", "stopped"],
  ])("that is %s counts as %s", (active, activity) => {
    const shown = tools(`LoadState=loaded\nActiveState=${active}\nMainPID=0\n`);
    const unit = systemdUnit(withManager(), "/srv/a-b", shown)!;
    expect(unit.state()).toEqual({ activity, pid: null });
    expect(unit.start()()).toBe(activity !== "running");
  });

  it("is found in the cgroup of its process", () => {
    const slice = "0::/user.slice/user-1000.slice/user@1000.service/app.slice";
    expect(unitInCgroup(`${slice}/app-delivery\\x2dkit.slice/${NAME}\n`)).toBe(NAME);
    expect(unitInCgroup(`${slice}/tmux-spawn-1.scope\n`)).toBeNull();
    expect(unitInCgroup("0::/\n")).toBeNull();
  });
});
