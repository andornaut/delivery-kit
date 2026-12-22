import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { installFakeCoordinationKit } from "../testing/coordination.ts";
import {
  childEnv,
  COORDINATION_KIT_CLI,
  CoordinationRefusal,
  coordinationRoot,
  listApps,
  openCoordinationKit,
  unsupported,
} from "./coordination.ts";

function scratch(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), "delivery-kit-ck-")));
}

function refusal(action: () => unknown): string | undefined {
  try {
    action();
  } catch (error) {
    return error instanceof CoordinationRefusal ? error.code : `not a refusal: ${String(error)}`;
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
    for (const version of ["29.0.0", "29.10.1", "31.0.0", "128.0.0"]) {
      expect(unsupported(version, 2)).toBeUndefined();
    }
    for (const version of ["28.1.0", "29.0.0-rc.1", "29.0", "v29.0.0"]) {
      expect(unsupported(version, 2)).toBe(
        `Coordination Kit ${version} is not a release from 29.0.0 on`,
      );
    }
    for (const [reported, named] of [
      [1, "1"],
      ["2", '"2"'],
      [undefined, "none"],
    ] as const) {
      expect(unsupported("29.0.0", reported)).toBe(
        `Coordination Kit 29.0.0 has interface ${named}, not 2; ` +
          "install a Delivery Kit release that supports it",
      );
    }
  });

  it("requires the installed CLI with a supported version and interface", () => {
    const root = scratch();
    expect(() => openCoordinationKit({}, root)).toThrow("Coordination Kit is not installed");
    installFakeCoordinationKit(root, {}, { version: "27.2.0" });
    expect(() => openCoordinationKit({}, root)).toThrow("27.2.0 is not a release from 29.0.0 on");
    installFakeCoordinationKit(root, {}, { interface: null });
    expect(() => openCoordinationKit({}, root)).toThrow("has interface none, not 2");
    installFakeCoordinationKit(root, {});
    expect(openCoordinationKit({}, root)).toEqual({
      cli: join(root, COORDINATION_KIT_CLI),
      root,
      version: "29.0.0",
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
