import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { FIXTURE_CPUS, initCheckout, projectConfig } from "../testing/fixtures.ts";
import { deliveryApps, kitStateDir, loadApp, namedApp } from "./app.ts";
import { CoordinationRefusal } from "./coordination.ts";

function scratch(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), "delivery-kit-app-")));
}

function listing() {
  const root = scratch();
  const app = (name: string, config: boolean): string => {
    const path = join(root, name);
    mkdirSync(path);
    initCheckout(path);
    if (config) {
      writeFileSync(join(path, "delivery-kit.json"), `${JSON.stringify(projectConfig())}\n`);
    }
    return path;
  };
  return {
    apps: [
      { app: "zeta", name: "zeta", path: app("zeta", true) },
      { app: "archies-dog-walks", name: "Archie Listed", path: app("archie", true) },
      { app: "plain", name: "plain", path: app("plain", false) },
      { app: "no-path", name: "no-path", path: null },
      { app: "Bad_ID", name: "Bad_ID", path: app("bad", true) },
    ],
    root,
  };
}

describe("delivery apps", () => {
  it("keep state in <root>/.delivery-kit and list only checkouts with delivery-kit.json", () => {
    const listed = listing();
    const state = (id: string) => join(listed.root, ".delivery-kit", "apps", id, "bus");
    expect(kitStateDir(listed)).toBe(join(listed.root, ".delivery-kit"));
    expect(deliveryApps(listed)).toEqual([
      {
        config: join(listed.root, "archie", "delivery-kit.json"),
        id: "archies-dog-walks",
        name: "Archie Listed",
        repo: join(listed.root, "archie"),
        state: state("archies-dog-walks"),
      },
      {
        config: join(listed.root, "zeta", "delivery-kit.json"),
        id: "zeta",
        name: "zeta",
        repo: join(listed.root, "zeta"),
        state: state("zeta"),
      },
    ]);
  });

  it("refuse an unknown or pathless named app and reject one without delivery-kit.json", () => {
    const listed = listing();
    const code = (app: string) => {
      try {
        namedApp(listed, app);
        return undefined;
      } catch (error) {
        return error instanceof CoordinationRefusal ? error.code : String(error);
      }
    };
    expect(code("unknown")).toBe("unknown-app");
    expect(code("no-path")).toBe("app-path-missing");
    expect(code("plain")).toContain("plain is not a delivery app");
    expect(namedApp(listed, "zeta").id).toBe("zeta");
  });

  it("load only a delivery-kit.json whose app is the listed app, named as listed", () => {
    const listed = listing();
    expect(loadApp(FIXTURE_CPUS, namedApp(listed, "archies-dog-walks"))).toMatchObject({
      app: { id: "archies-dog-walks", name: "Archie Listed" },
      config: { git: { github: "owner/game", main: "main", remote: "origin" } },
    });
    expect(() => loadApp(FIXTURE_CPUS, namedApp(listed, "zeta"))).toThrow(
      "/app: is archies-dog-walks, not the listed app zeta",
    );
  });
});
