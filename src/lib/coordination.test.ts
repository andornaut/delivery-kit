import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { installFakeCoordinationKit, installKitOnPath, kitCalls } from "../testing/coordination.ts";
import {
  childEnv,
  COORDINATION_KIT_CLI,
  isSeveral,
  listProjects,
  openCoordinationKit,
  refusalOf,
  unsupported,
  WorkspaceSearch,
} from "./coordination.ts";
import { Refusal } from "./problems.ts";

function scratch(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), "delivery-kit-ck-")));
}

function refusal(action: () => unknown): string | undefined {
  try {
    action();
  } catch (error) {
    return error instanceof Refusal ? error.code : `not a refusal: ${String(error)}`;
  }
  return undefined;
}

/** The folder of the workspace that `find` gives, or those of every workspace. */
function foldersOf(search: WorkspaceSearch, project?: string): string | readonly string[] {
  const found = search.find(project);
  return isSeveral(found) ? found.map(({ workspace }) => workspace) : found.workspace;
}

describe("WorkspaceSearch", () => {
  it("takes the option, else a nonempty COORDINATION_KIT_WORKSPACE, else the working directory", () => {
    const named = (env: NodeJS.ProcessEnv, option?: string) => {
      const { folder, named: name, workspace } = new WorkspaceSearch(env, "/cwd", option);
      return [folder, name, workspace];
    };
    const env = { COORDINATION_KIT_WORKSPACE: "/env" };
    expect(named(env, "given")).toEqual(["/cwd/given", "/cwd/given", "/cwd/given"]);
    expect(named(env)).toEqual(["/env", "/env", "/env"]);
    expect(named({ COORDINATION_KIT_WORKSPACE: "" })).toEqual(["/cwd", undefined, undefined]);
  });

  /** Two workspaces, each with a project outside it, that a kit on PATH knows. */
  function two() {
    const base = scratch();
    const folder = (name: string) => {
      mkdirSync(join(base, name, "sub"), { recursive: true });
      return join(base, name);
    };
    const [one, other, a, b, outside] = ["one", "other", "a", "b", "outside"].map(folder) as [
      string,
      string,
      string,
      string,
      string,
    ];
    installFakeCoordinationKit(one, { a }, { others: [other] });
    installFakeCoordinationKit(other, { b });
    const bin = join(base, "bin");
    return { a, b, bin, env: installKitOnPath(bin, [one, other]), one, other, outside };
  }

  it("finds the current workspace, else that of the project, else every one, asking once", () => {
    const { a, b, bin, env, one, other, outside } = two();
    const from = (cwd: string, project?: string) =>
      foldersOf(new WorkspaceSearch(env, cwd, undefined), project);
    expect(from(join(one, "sub"))).toBe(one);
    expect(from(join(a, "sub"))).toBe(one);
    expect(from(b)).toBe(other);
    expect(from(a, "a")).toBe(one);
    expect(from(a, "b")).toBe(other);
    expect(from(outside, "b")).toBe(other);
    expect(from(outside)).toEqual([one, other]);
    const search = new WorkspaceSearch(env, outside, undefined);
    const before = kitCalls(bin).length;
    expect(refusal(() => search.find("nobody"))).toBe("project-unknown");
    expect(() => search.find("nobody")).toThrow("no workspace has nobody");
    expect(kitCalls(bin).slice(before)).toEqual([
      "--version --format json",
      "session list nobody --format json",
    ]);
    expect(search.workspace).toBeUndefined();
  });

  it("lists every project of the workspace that has the named one", () => {
    const { a, bin, env, one, outside } = two();
    installFakeCoordinationKit(one, { a, more: null });
    const search = new WorkspaceSearch(env, outside, undefined);
    expect(search.find("a")).toEqual({
      roles: [],
      projects: [
        { path: a, project: "a" },
        { path: null, project: "more" },
      ],
      workspace: one,
    });
    expect(kitCalls(bin)).toEqual([
      "--version --format json",
      "session list a --format json",
      `--workspace ${one} session list --format json`,
    ]);
  });

  it("asks the kit of the working directory before the one on PATH", () => {
    const { bin, env, one, other } = two();
    const search = new WorkspaceSearch(env, one, undefined);
    expect(foldersOf(search)).toBe(one);
    expect(search.workspace).toBe(one);
    expect(foldersOf(search, "b")).toBe(other);
    expect(kitCalls(bin)).toEqual([]);
  });

  it("does not search with a named workspace", () => {
    const { env, one, other } = two();
    const search = new WorkspaceSearch(
      { ...env, COORDINATION_KIT_WORKSPACE: one },
      other,
      undefined,
    );
    expect(foldersOf(search, "b")).toBe(one);
  });

  it("refuses a folder without a kit when PATH has none of its interface", () => {
    const { a, env, one } = two();
    const none = { PATH: "/nonexistent" };
    expect(foldersOf(new WorkspaceSearch(none, one, undefined))).toBe(one);
    const missing = new WorkspaceSearch(none, a, undefined);
    expect(refusal(() => missing.find())).toBe("kit-missing");
    expect(() => missing.find()).toThrow(/^Coordination Kit is not installed: .* on PATH$/u);
    const old = installKitOnPath(join(a, "bin"), [one], 5);
    const unsupportedKit = new WorkspaceSearch({ ...env, ...old }, a, undefined);
    expect(refusal(() => unsupportedKit.find())).toBe("kit-unsupported");
    expect(() => unsupportedKit.find()).toThrow("has interface 5, not 6; ");
  });
});

describe("a named workspace without a Coordination Kit of its own", () => {
  it("takes the one on PATH, except for the runner", () => {
    const base = scratch();
    const one = join(base, "one");
    installFakeCoordinationKit(one, { a: null });
    const env = installKitOnPath(join(base, "bin"), [one]);
    rmSync(join(one, COORDINATION_KIT_CLI));
    const search = new WorkspaceSearch(env, base, "one");
    expect(foldersOf(search)).toBe(one);
    expect(refusal(() => search.own())).toBe("kit-missing");
    const missing = new WorkspaceSearch({ PATH: "/nonexistent" }, base, "one");
    expect(() => missing.find()).toThrow(/ is missing, and so is coordination-kit on PATH$/u);
  });
});

describe("refusalOf", () => {
  it("reads the last refusal line and the workspaces to choose from", () => {
    const line = (value: unknown) => `${JSON.stringify(value)}\n`;
    const refused = { error: "workspace-required", reason: "in none", workspaces: ["/a", 1] };
    const earlier = line({ error: "earlier" });
    expect(refusalOf(`${earlier}${line(refused)}warning\nnull\n`)).toEqual({
      code: "workspace-required",
      reason: "in none",
      workspaces: ["/a"],
    });
    expect(refusalOf(line({ error: "config-missing" }))).toEqual({
      code: "config-missing",
      reason: undefined,
      workspaces: [],
    });
    expect(refusalOf(line({ error: "Not a code" }))).toBeUndefined();
  });
});

describe("openCoordinationKit", () => {
  it("strips session identity from the child environment only", () => {
    const session = {
      CLAUDE_CODE_SESSION_ID: "s",
      CODEX_THREAD_ID: "t",
      COORDINATION_KIT_GROK_SESSION_ID: "g",
      COORDINATION_KIT_PI_SESSION_ID: "q",
      COORDINATION_KIT_VIBE_SESSION_ID: "a",
      GROK_SESSION_ID: "k",
      PI_ROAM_SESSION_ID: "r",
      PI_SESSION_FILE: "/f",
      PI_SESSION_ID: "p",
      VIBE_SESSION: "1",
    };
    expect(childEnv({ ...session, HOME: "/h" })).toEqual({ HOME: "/h" });
  });

  it("accepts any version with the supported interface", () => {
    for (const version of ["0.37.0", "36.0.0"]) {
      expect(unsupported(version, 6)).toBeUndefined();
    }
    for (const [reported, named] of [
      [5, "5"],
      [7, "7"],
      ["6", '"6"'],
      [undefined, "none"],
    ] as const) {
      expect(unsupported("0.37.0", reported)).toBe(
        `Coordination Kit 0.37.0 has interface ${named}, not 6; ` +
          "install a Delivery Kit release that supports it",
      );
    }
  });

  it("requires the installed CLI with a supported interface", () => {
    const workspace = scratch();
    expect(() => openCoordinationKit({}, workspace)).toThrow("Coordination Kit is not installed");
    expect(refusal(() => openCoordinationKit({}, workspace))).toBe("kit-missing");
    installFakeCoordinationKit(workspace, {}, { interface: 5, version: "27.2.0" });
    expect(() => openCoordinationKit({}, workspace)).toThrow("27.2.0 has interface 5, not 6");
    expect(refusal(() => openCoordinationKit({}, workspace))).toBe("kit-unsupported");
    installFakeCoordinationKit(workspace, {}, { interface: null });
    expect(() => openCoordinationKit({}, workspace)).toThrow("has interface none, not 6");
    writeFileSync(join(workspace, COORDINATION_KIT_CLI), 'console.log("20.0.0");\n');
    expect(refusal(() => openCoordinationKit({}, workspace))).toBe("kit-unsupported");
    installFakeCoordinationKit(workspace, {});
    expect(openCoordinationKit({}, workspace)).toEqual({
      cli: join(workspace, COORDINATION_KIT_CLI),
      workspace,
      version: "0.38.0",
    });
  });
});

describe("listProjects", () => {
  it("reads the workspace and each project's ID and path, and accepts no relative path", () => {
    const workspace = scratch();
    installFakeCoordinationKit(workspace, {
      "no-path": null,
      solo: "/s",
    });
    const kit = openCoordinationKit({}, workspace);
    expect(listProjects({}, kit)).toEqual({
      roles: [],
      projects: [
        { project: "no-path", path: null },
        { project: "solo", path: "/s" },
      ],
      workspace,
    });
    installFakeCoordinationKit(workspace, { relative: "games/relative" });
    expect(() => listProjects({}, kit)).toThrow("reported no absolute path of relative");
  });

  it("passes on Coordination Kit's refusal code", () => {
    const workspace = scratch();
    installFakeCoordinationKit(workspace, { solo: "/s" }, { bare: true });
    const kit = openCoordinationKit({}, workspace);
    expect(refusal(() => listProjects({}, kit))).toBe("config-missing");
  });
});
