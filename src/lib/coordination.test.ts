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
  openCoordinationKit,
  roleList,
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
    const session = { CLAUDE_CODE_SESSION_ID: "s", CODEX_THREAD_ID: "t" };
    expect(childEnv({ ...session, HOME: "/h" })).toEqual({ HOME: "/h" });
  });

  it("accepts only 20.x releases from 20.3.0", () => {
    for (const version of ["20.3.0", "20.3.11", "20.10.0"]) {
      expect(supportedVersion(version)).toBe(true);
    }
    for (const version of [
      "19.0.0",
      "20.0.0",
      "20.2.9",
      "21.0.0",
      "20.3.0-rc.1",
      "20.3",
      "v20.3.0",
      "120.3.0",
    ]) {
      expect(supportedVersion(version)).toBe(false);
    }
  });

  it("requires the installed CLI in the supported range", () => {
    const root = scratch();
    expect(() => openCoordinationKit({}, root)).toThrow("Coordination Kit is not installed");
    installFakeCoordinationKit(root, {}, { version: "20.2.0" });
    expect(() => openCoordinationKit({}, root)).toThrow(
      "Coordination Kit 20.2.0 is outside >=20.3.0 <21.0.0",
    );
    installFakeCoordinationKit(root, {});
    expect(openCoordinationKit({}, root)).toEqual({
      cli: join(root, COORDINATION_KIT_CLI),
      root,
      version: "20.3.0",
    });
  });
});

describe("roleList", () => {
  it("reads the root and each app's name and path, resolving relative paths against the root", () => {
    const root = scratch();
    installFakeCoordinationKit(
      root,
      { empty: "/e", "no-path": null, relative: "games/relative", solo: "/s" },
      { names: { empty: "", relative: null, solo: "Solo Game" } },
    );
    const kit = openCoordinationKit({}, root);
    expect(roleList({}, kit)).toEqual({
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
    installFakeCoordinationKit(root, { solo: "/s" }, { config: false });
    const kit = openCoordinationKit({}, root);
    expect(refusal(() => roleList({}, kit))).toBe("config-missing");
  });
});
