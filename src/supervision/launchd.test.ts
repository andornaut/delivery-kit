import { mkdirSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { agentLabel, agentPlist, launchAgent } from "./launchd.ts";
import type { RunCommand } from "./service.ts";

const DOMAIN = `gui/${String(process.getuid?.())}`;

/** A workspace and a home folder whose LaunchAgents folder has the workspace's agent. */
function installed() {
  const workspace = mkdtempSync(join(tmpdir(), "workspace-"));
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const agents = join(home, "Library", "LaunchAgents");
  const label = agentLabel(workspace);
  mkdirSync(agents, { recursive: true });
  mkdirSync(join(workspace, ".delivery-kit"));
  writeFileSync(join(agents, `${label}.plist`), "");
  return { env: { HOME: home }, file: join(agents, `${label}.plist`), label, workspace };
}

/** `launchctl print` of an agent, whose parts have a state of their own. */
function printed(runs: number, pid?: number): string {
  return [
    `${DOMAIN}/delivery-kit.ck = {`,
    `\tstate = ${pid === undefined ? "spawn scheduled" : "running"}`,
    `\truns = ${String(runs)}`,
    ...(pid === undefined ? [] : [`\tpid = ${String(pid)}`]),
    "\tendpoints = {",
    "\t\tpid = 99",
    "\t}",
    "}",
    "",
  ].join("\n");
}

/** launchctl answering `print` with `shown.text`, or that it finds no such service; records calls. */
function launchctl(shown: { text: string | null }, status = 0, error?: Error) {
  const calls: string[] = [];
  const run: RunCommand = (command, args) => {
    calls.push([command, ...args].join(" "));
    if (args[0] !== "print") {
      return { error, status, stderr: "refused\n", stdout: "" };
    }
    return { status: shown.text === null ? 113 : 0, stderr: "", stdout: shown.text ?? "" };
  };
  return { calls, run };
}

describe("runner service on macOS", () => {
  it("runs the workspace's own Delivery Kit with the given Node and PATH", () => {
    const workspace = "/srv/my ws";
    const text = agentPlist({ node: "/opt/no de/node", path: "/a&b:/<c>", workspace });
    const cli = "/srv/my ws/node_modules/@andornaut/delivery-kit/dist/cli.js";
    expect(text.split("\n").map((line) => line.trim())).toEqual([
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0">',
      "<dict>",
      "<key>EnvironmentVariables</key>",
      "<dict>",
      ...["<key>PATH</key>", "<string>/a&amp;b:/&lt;c&gt;</string>"],
      ...["<key>SSH_AUTH_SOCK</key>", "<string></string>"],
      "</dict>",
      ...["<key>ExitTimeOut</key>", "<integer>180</integer>"],
      ...["<key>KeepAlive</key>", "<true/>"],
      ...["<key>Label</key>", `<string>${agentLabel(workspace)}</string>`],
      ...["<key>ProcessType</key>", "<string>Interactive</string>"],
      "<key>ProgramArguments</key>",
      "<array>",
      ...["/opt/no de/node", cli, "runner", "run", "--workspace", workspace, "--notify-file"].map(
        (word) => `<string>${word}</string>`,
      ),
      "<string>/srv/my ws/.delivery-kit/runner-notify</string>",
      "</array>",
      ...["<key>RunAtLoad</key>", "<true/>"],
      ...["<key>StandardErrorPath</key>", "<string>/srv/my ws/.delivery-kit/runner.out</string>"],
      ...["<key>StandardOutPath</key>", "<string>/srv/my ws/.delivery-kit/runner.out</string>"],
      ...["<key>ThrottleInterval</key>", "<integer>30</integer>"],
      ...["<key>WorkingDirectory</key>", "<string>/srv/my ws</string>"],
      "</dict>",
      "</plist>",
      "",
    ]);
  });

  it("refuses a value that XML cannot hold", () => {
    expect(() => agentPlist({ node: "/node", path: "/a\u0001", workspace: "/srv/ws" })).toThrow(
      'control character in "/a\\u0001"',
    );
  });

  it("labels workspaces with the same folder name differently", () => {
    expect(agentLabel("/a/ws")).toMatch(/^delivery-kit\.ws\.[0-9a-f]{12}$/u);
    expect(agentLabel("/a/ws")).not.toBe(agentLabel("/b/ws"));
    expect(agentLabel("/a/é x.y")).toMatch(/^delivery-kit\.-x-y\.[0-9a-f]{12}$/u);
  });
});

describe("the installed agent", () => {
  it("is absent without its file", () => {
    const { env } = installed();
    expect(launchAgent(env, "/srv/other", launchctl({ text: null }).run)).toBeNull();
  });

  it("is stopped, waiting or running", () => {
    const { env, label, workspace } = installed();
    const shown: { text: string | null } = { text: null };
    const agent = launchAgent(env, workspace, launchctl(shown).run)!;
    expect(agent.name).toBe(label);
    expect(agent.log).toBe(join(workspace, ".delivery-kit", "runner.out"));
    expect(agent.state()).toEqual({ activity: "stopped", pid: null });
    shown.text = printed(1);
    expect(agent.state()).toEqual({ activity: "waiting", pid: null });
    shown.text = printed(1, 7);
    expect(agent.state()).toEqual({ activity: "running", pid: 7 });
  });

  it("fails with the cause when launchd does not answer", () => {
    const { env, workspace } = installed();
    const silent: RunCommand = () => ({ status: 1, stderr: "no domain\n", stdout: "" });
    expect(() => launchAgent(env, workspace, silent)!.state()).toThrow("failed: no domain");
  });

  it("is loaded when stopped, and started at once when it waits", () => {
    const { env, file, label, workspace } = installed();
    const shown: { text: string | null } = { text: null };
    const { calls, run } = launchctl(shown);
    const agent = launchAgent(env, workspace, run)!;
    const actions = () => calls.filter((call) => !call.includes(" print "));
    const loaded = agent.start();
    expect(statSync(agent.log).mode & 0o777).toBe(0o600);
    // launchd has loaded it and starts the runner a moment later.
    shown.text = printed(0);
    expect(loaded()).toBe(false);
    shown.text = printed(1, 7);
    expect(loaded()).toBe(false);
    shown.text = printed(1);
    expect(loaded()).toBe(true);
    const kicked = agent.start();
    expect(kicked()).toBe(false);
    shown.text = printed(2);
    expect(kicked()).toBe(true);
    shown.text = printed(3, 8);
    const running = agent.start();
    expect(running()).toBe(false);
    shown.text = printed(3);
    expect(running()).toBe(true);
    expect(actions()).toEqual([
      `launchctl bootstrap ${DOMAIN} ${file}`,
      `launchctl kickstart ${DOMAIN}/${label}`,
    ]);
  });

  it("is unloaded by a stop, which may still be in progress or have nothing to do", () => {
    const { env, label, workspace } = installed();
    for (const status of [0, 3, 36, 113]) {
      const { calls, run } = launchctl({ text: null }, status);
      launchAgent(env, workspace, run)!.stop();
      expect(calls).toEqual([`launchctl bootout ${DOMAIN}/${label}`]);
    }
    const late = Object.assign(new Error("timed out"), { code: "ETIMEDOUT" });
    expect(() =>
      launchAgent(env, workspace, launchctl({ text: null }, 0, late).run)!.stop(),
    ).not.toThrow();
    expect(() => launchAgent(env, workspace, launchctl({ text: null }, 1).run)!.stop()).toThrow(
      "failed: refused",
    );
  });
});
