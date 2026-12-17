import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { installFakeCoordinationKit } from "../testing/coordination.ts";
import {
  appCheckout,
  childEnv,
  COORDINATION_KIT_CLI,
  CoordinationRefusal,
  coordinationRoot,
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
    const session = { CLAUDE_CODE_SESSION_ID: "s", CODEX_THREAD_ID: "t" };
    expect(childEnv({ ...session, HOME: "/h" })).toEqual({ HOME: "/h" });
  });

  it("accepts only 20.x releases", () => {
    for (const version of ["20.0.0", "20.3.11"]) {
      expect(supportedVersion(version)).toBe(true);
    }
    for (const version of ["19.0.0", "21.0.0", "20.0.0-rc.1", "20.0", "v20.0.0", "120.0.0"]) {
      expect(supportedVersion(version)).toBe(false);
    }
  });

  it("requires the installed CLI in the supported range", () => {
    const root = scratch();
    expect(() => openCoordinationKit({}, root)).toThrow("Coordination Kit is not installed");
    installFakeCoordinationKit(root, {}, { version: "19.0.0" });
    expect(() => openCoordinationKit({}, root)).toThrow(
      "Coordination Kit 19.0.0 is outside >=20.0.0 <21.0.0",
    );
    installFakeCoordinationKit(root, {});
    expect(openCoordinationKit({}, root)).toEqual({
      cli: join(root, COORDINATION_KIT_CLI),
      root,
      version: "20.0.0",
    });
  });
});

describe("appCheckout", () => {
  it("reads the app's path from role list and refuses an unknown or pathless app", () => {
    const root = scratch();
    installFakeCoordinationKit(root, { "no-path": null, relative: "games/relative", solo: "/s" });
    const kit = openCoordinationKit({}, root);
    expect(appCheckout({}, kit, "solo")).toBe("/s");
    expect(appCheckout({}, kit, "relative")).toBe(join(root, "games", "relative"));
    expect(refusal(() => appCheckout({}, kit, "missing"))).toBe("unknown-app");
    expect(refusal(() => appCheckout({}, kit, "no-path"))).toBe("app-path-missing");
  });

  it("passes on Coordination Kit's refusal code", () => {
    const root = scratch();
    installFakeCoordinationKit(root, { solo: "/s" }, { config: false });
    const kit = openCoordinationKit({}, root);
    expect(refusal(() => appCheckout({}, kit, "solo"))).toBe("config-missing");
  });
});
