import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { EXIT_OK, EXIT_REFUSED, EXIT_USAGE } from "../lib/cli.ts";
import { holdLock } from "../lib/lock.ts";
import { busPaths } from "../state/paths.ts";
import { invokeWith, runAt } from "../testing/cli.ts";
import { installFakeCoordinationKit, kitCalls } from "../testing/coordination.ts";
import { makeProject, PROJECT } from "../testing/project.ts";

const stateOf = (workspace: string) => join(workspace, ".delivery-kit");

/** A workspace with a paused project that Coordination Kit moved from `old` to `next`. */
async function moved(earlierRoots?: (old: string) => string[]) {
  const { base, repo } = makeProject();
  const [old, next] = [join(base, "old"), join(base, "next")];
  mkdirSync(old);
  mkdirSync(next);
  const projects = { [PROJECT]: repo };
  installFakeCoordinationKit(old, projects);
  const paused = await runAt(old, "delivery", "pause", PROJECT, "--reason", "hold");
  expect(paused.code).toBe(EXIT_OK);
  rmSync(join(old, "coordination-kit.json"));
  installFakeCoordinationKit(next, projects, {
    earlierRoots: (earlierRoots ?? ((one) => [one]))(old),
  });
  const run = (...args: string[]) => runAt(old, "workspace", "move", next, ...args);
  return { base, next, old, run };
}

const report = (from: string, workspace: string, rest: object = {}) => ({
  dryRun: false,
  from,
  moved: true,
  schema: 1,
  warnings: [],
  workspace,
  ...rest,
});

const refused = (error: string, workspace: string, reason: string) => ({
  code: EXIT_REFUSED,
  err: `${JSON.stringify({ error, reason, workspace })}\n`,
  out: "",
});

describe("workspace move", () => {
  it("takes the state along, so that a paused project stays paused, and can be repeated", async () => {
    const { next, old, run } = await moved();
    const first = await run();
    expect(first).toMatchObject({ code: EXIT_OK, err: "" });
    expect(JSON.parse(first.out)).toEqual(report(old, next));
    expect(existsSync(stateOf(old))).toBe(false);
    const { out } = await runAt(next, "status");
    expect(JSON.parse(out).projects).toMatchObject([
      { control: { desired: { reason: "hold", state: "paused" } }, projectId: PROJECT },
    ]);
    const again = await run();
    expect(again).toMatchObject({ code: EXIT_OK, err: "" });
    expect(JSON.parse(again.out)).toEqual(report(old, next, { moved: false }));
  });

  it("says in text what it moved, would move or did not find", async () => {
    const { next, old, run } = await moved();
    const state = `the Delivery Kit state of ${old} to ${next}\n`;
    expect((await run("--dry-run", "--format=text")).out).toBe(`would move ${state}`);
    expect((await run("--format=text")).out).toBe(`moved ${state}`);
    expect((await run("--format=text")).out).toBe(
      `no Delivery Kit state in ${old} to move to ${next}\n`,
    );
  });

  it("changes nothing in a dry run, also to a folder that does not exist", async () => {
    const { base, next, old } = await moved();
    const absent = join(base, "new", "ws");
    const dry = await invokeWith(
      { cwd: base },
      ...["workspace", "move", "new/ws", "--dry-run", "--workspace", old, "--format=json"],
    );
    expect(dry).toMatchObject({ code: EXIT_OK, err: "" });
    expect(JSON.parse(dry.out)).toEqual(report(old, absent, { dryRun: true }));
    expect(existsSync(join(base, "new"))).toBe(false);
    expect(existsSync(stateOf(old))).toBe(true);
    expect(kitCalls(join(next, "node_modules/@andornaut/coordination-kit/dist"))).toEqual([]);
  });

  it("refuses a workspace that did not come from the old folder", async () => {
    const { next, old, run } = await moved(() => ["/srv/other"]);
    expect(await run()).toEqual(
      refused(
        "workspace-unrelated",
        old,
        `the workspace in ${next} did not move there from ${old}; move it with coordination-kit workspace move`,
      ),
    );
    installFakeCoordinationKit(next, {});
    expect(await run()).toMatchObject({
      code: EXIT_REFUSED,
      err: expect.stringContaining("it needs a newer release"),
    });
    installFakeCoordinationKit(next, {}, { bare: true });
    rmSync(join(next, "coordination-kit.json"));
    expect((await run()).err).toContain('"error":"config-missing"');
    expect(existsSync(stateOf(old))).toBe(true);
    expect(existsSync(stateOf(next))).toBe(false);
  });

  it.each([[[]], [["--dry-run"]]])(
    "refuses state of its own in the new folder %j",
    async (args) => {
      const { next, old, run } = await moved();
      mkdirSync(stateOf(next));
      writeFileSync(join(stateOf(next), "runner.log"), "");
      const conflict = (reason: string) => refused("state-conflict", old, reason);
      expect(await run(...args)).toEqual(conflict(`${stateOf(next)} has state of its own`));
      rmSync(stateOf(next), { recursive: true });
      symlinkSync(old, stateOf(next));
      expect(await run(...args)).toEqual(conflict(`${stateOf(next)} is not a folder`));
      expect(existsSync(stateOf(old))).toBe(true);
    },
  );

  it.each(["old", "next"] as const)("refuses while a runner runs in the %s folder", async (at) => {
    const test = await moved();
    const { runnerLock } = busPaths(stateOf(test[at]));
    mkdirSync(stateOf(test[at]), { recursive: true });
    const holder = holdLock(runnerLock);
    try {
      const reason = `a runner is running in ${test[at]}; stop it first`;
      expect(await test.run("--dry-run")).toEqual(refused("runner-active", test.old, reason));
      expect(await test.run()).toEqual(refused("runner-active", test.old, reason));
    } finally {
      holder.release();
    }
  });

  it("refuses the old folder itself and its state folder", async () => {
    const { old } = await moved();
    const to = (path: string) => runAt(old, "workspace", "move", path, "--dry-run");
    expect(await to(old)).toEqual(refused("path-invalid", old, `the state is in ${old} already`));
    const inside = join(stateOf(old), "ws");
    expect(await to(inside)).toEqual(
      refused("path-invalid", old, `${inside} is in the state folder that moves`),
    );
  });

  it("needs PATH and the old folder", async () => {
    const usage = async (...args: string[]) => {
      const result = await invokeWith({}, "workspace", ...args);
      expect(result).toMatchObject({ code: EXIT_USAGE, out: "" });
      return result.err.split("\n")[0];
    };
    expect(await usage("move")).toBe("delivery-kit: PATH is required");
    expect(await usage("move", "/a", "/b")).toBe("delivery-kit: unexpected argument");
    expect(await usage("move", "/a", "--dry-run=yes")).toBe(
      "delivery-kit: --dry-run takes no value",
    );
    expect(await usage("move", "/a")).toBe(
      "delivery-kit: --workspace is required: the folder that the workspace left",
    );
    expect(await usage()).toBe("delivery-kit: workspace requires a verb: move");
  });

  it("names a service that still starts a runner in the old folder", async () => {
    const { base, next, old } = await moved();
    const wants = join(base, "config/systemd/user/default.target.wants");
    mkdirSync(wants, { recursive: true });
    const instance = `delivery-kit@${old.slice(1).replaceAll("-", "\\x2d").replaceAll("/", "-")}.service`;
    symlinkSync("/nonexistent", join(wants, instance));
    const io = { env: { XDG_CONFIG_HOME: join(base, "config") }, platform: "linux" } as const;
    const { out } = await invokeWith(
      io,
      ...["workspace", "move", next, "--workspace", old, "--format=json"],
    );
    const { moved: done, warnings } = JSON.parse(out);
    expect(done).toBe(true);
    expect(warnings).toEqual([
      { code: "service-old-path", message: expect.stringContaining(`disable '${instance}'`) },
    ]);
  });
});
