import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { installFakeCoordinationKit } from "../testing/coordination.ts";
import {
  childEnv,
  COORDINATION_KIT_CLI,
  coordinationRoot,
  listApps,
  openCoordinationKit,
  unsupported,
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

describe("coordinationRoot", () => {
  it("takes --root, else a nonempty COORDINATION_KIT_ROOT, else the working directory", () => {
    const env = { COORDINATION_KIT_ROOT: "/env" };
    expect(coordinationRoot(env, "/cwd", "given")).toBe("/cwd/given");
    expect(coordinationRoot(env, "/cwd", undefined)).toBe("/env");
    expect(coordinationRoot({ COORDINATION_KIT_ROOT: "" }, "/cwd", undefined)).toBe("/cwd");
    expect(coordinationRoot({}, "/cwd", undefined)).toBe("/cwd");
  });
});

describe("openCoordinationKit", () => {
  it("strips session identity from the child environment only", () => {
    const session = {
      CLAUDE_CODE_SESSION_ID: "s",
      CODEX_THREAD_ID: "t",
      PI_ROAM_SESSION_ID: "r",
      PI_SESSION_ID: "p",
    };
    expect(childEnv({ ...session, HOME: "/h" })).toEqual({ HOME: "/h" });
  });

  it("accepts every release from the first major on with the supported interface", () => {
    for (const version of ["30.0.0", "30.10.1", "31.0.0", "128.0.0"]) {
      expect(unsupported(version, 3)).toBeUndefined();
    }
    for (const version of ["29.0.0", "30.0.0-rc.1", "30.0", "v30.0.0"]) {
      expect(unsupported(version, 3)).toBe(
        `Coordination Kit ${version} is not a release from 30.0.0 on`,
      );
    }
    for (const [reported, named] of [
      [2, "2"],
      ["3", '"3"'],
      [undefined, "none"],
    ] as const) {
      expect(unsupported("30.0.0", reported)).toBe(
        `Coordination Kit 30.0.0 has interface ${named}, not 3; ` +
          "install a Delivery Kit release that supports it",
      );
    }
  });

  it("requires the installed CLI with a supported version and interface", () => {
    const root = scratch();
    expect(() => openCoordinationKit({}, root)).toThrow("Coordination Kit is not installed");
    expect(refusal(() => openCoordinationKit({}, root))).toBe("kit-missing");
    installFakeCoordinationKit(root, {}, { version: "27.2.0" });
    expect(() => openCoordinationKit({}, root)).toThrow("27.2.0 is not a release from 30.0.0 on");
    expect(refusal(() => openCoordinationKit({}, root))).toBe("kit-unsupported");
    installFakeCoordinationKit(root, {}, { interface: null });
    expect(() => openCoordinationKit({}, root)).toThrow("has interface none, not 3");
    writeFileSync(join(root, COORDINATION_KIT_CLI), 'console.log("20.0.0");\n');
    expect(refusal(() => openCoordinationKit({}, root))).toBe("kit-unsupported");
    installFakeCoordinationKit(root, {});
    expect(openCoordinationKit({}, root)).toEqual({
      cli: join(root, COORDINATION_KIT_CLI),
      root,
      version: "30.0.0",
    });
  });
});

describe("listApps", () => {
  it("reads the root and each app's name and path, resolving relative paths against the root", () => {
    const root = scratch();
    installFakeCoordinationKit(
      root,
      { empty: "/e", "no-path": null, relative: "games/relative", solo: "/s" },
      { names: { empty: "", relative: null, solo: "Solo Game" } },
    );
    const kit = openCoordinationKit({}, root);
    expect(listApps({}, kit)).toEqual({
      apps: [
        { app: "empty", name: "empty", path: "/e" },
        { app: "no-path", name: "no-path", path: null },
        { app: "relative", name: "relative", path: join(root, "games", "relative") },
        { app: "solo", name: "Solo Game", path: "/s" },
      ],
      root,
    });
  });

  it("passes on Coordination Kit's refusal code", () => {
    const root = scratch();
    installFakeCoordinationKit(root, { solo: "/s" }, { bare: true });
    const kit = openCoordinationKit({}, root);
    expect(refusal(() => listApps({}, kit))).toBe("config-missing");
  });
});
