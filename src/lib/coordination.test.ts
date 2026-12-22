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
  supportedVersion,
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

  it("accepts only releases of the supported major", () => {
    for (const version of ["26.0.0", "26.0.11", "26.10.0"]) {
      expect(supportedVersion(version)).toBe(true);
    }
    for (const version of ["25.1.0", "27.0.0", "26.0.0-rc.1", "26.0", "v26.0.0", "126.0.0"]) {
      expect(supportedVersion(version)).toBe(false);
    }
  });

  it("requires the installed CLI in the supported range", () => {
    const root = scratch();
    expect(() => openCoordinationKit({}, root)).toThrow("Coordination Kit is not installed");
    installFakeCoordinationKit(root, {}, { version: "25.1.0" });
    expect(() => openCoordinationKit({}, root)).toThrow(
      "Coordination Kit 25.1.0 is outside >=26.0.0 <27.0.0",
    );
    installFakeCoordinationKit(root, {});
    expect(openCoordinationKit({}, root)).toEqual({
      cli: join(root, COORDINATION_KIT_CLI),
      root,
      version: "26.0.0",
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
