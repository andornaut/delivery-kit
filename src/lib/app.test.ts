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

/** A root whose two listed apps share one checkout path. */
function sharedListing() {
  const root = scratch();
  const path = join(root, "shared");
  mkdirSync(path);
  initCheckout(path);
  writeFileSync(join(path, "delivery-kit.json"), `${JSON.stringify(projectConfig())}\n`);
  return {
    apps: [
      { app: "one", name: "one", path },
      { app: "two", name: "two", path: join(root, ".", "shared") },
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
        sharedWith: [],
        state: state("archies-dog-walks"),
      },
      {
        config: join(listed.root, "zeta", "delivery-kit.json"),
        id: "zeta",
        name: "zeta",
        repo: join(listed.root, "zeta"),
        sharedWith: [],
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
    expect(code("unknown")).toBe("app-unknown");
    expect(code("no-path")).toBe("app-path-missing");
    expect(code("plain")).toContain("plain is not a delivery app");
    expect(namedApp(listed, "zeta").id).toBe("zeta");
  });

  it("take the app of a delivery-kit.json from the listed app whose path holds it", () => {
    const listed = listing();
    expect(loadApp(FIXTURE_CPUS, namedApp(listed, "archies-dog-walks"))).toMatchObject({
      app: { id: "archies-dog-walks", name: "Archie Listed" },
      config: { git: { github: "owner/game", main: "main", remote: "origin" } },
    });
    // The same file content belongs to whichever listed app holds it.
    expect(loadApp(FIXTURE_CPUS, namedApp(listed, "zeta")).app).toMatchObject({
      id: "zeta",
      repo: join(listed.root, "zeta"),
    });
  });

  it("ignore a delivery-kit.json outside every listed app path", () => {
    const listed = listing();
    writeFileSync(join(listed.root, "delivery-kit.json"), `${JSON.stringify(projectConfig())}\n`);
    expect(deliveryApps(listed).map((location) => location.id)).toEqual([
      "archies-dog-walks",
      "zeta",
    ]);
  });

  it("refuse to load an app whose path another listed app shares", () => {
    const listed = sharedListing();
    const path = join(listed.root, "shared");
    expect(deliveryApps(listed).map(({ id, sharedWith }) => [id, sharedWith])).toEqual([
      ["one", ["two"]],
      ["two", ["one"]],
    ]);
    expect(() => loadApp(FIXTURE_CPUS, namedApp(listed, "two"))).toThrow(
      `${path}: is the path of Coordination Kit apps one, two; each app path holds at most one app`,
    );
  });
});
