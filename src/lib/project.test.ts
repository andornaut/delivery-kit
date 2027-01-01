import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { initCheckout, projectConfig } from "../testing/fixtures.ts";
import { Refusal } from "./problems.ts";
import {
  deliveryProjects,
  kitStateDir,
  loadProject,
  namedProject,
  projectProblems,
} from "./project.ts";

function scratch(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), "delivery-kit-project-")));
}

function listing() {
  const workspace = scratch();
  const project = (name: string, config: boolean): string => {
    const path = join(workspace, name);
    mkdirSync(path);
    initCheckout(path);
    if (config) {
      writeFileSync(join(path, "delivery-kit.json"), `${JSON.stringify(projectConfig())}\n`);
    }
    return path;
  };
  return {
    projects: [
      { project: "zeta_2", path: project("zeta_2", true) },
      { project: "archies-dog-walks", path: project("archie", true) },
      { project: "plain", path: project("plain", false) },
      { project: "no-path", path: null },
      { project: "Bad_ID", path: project("bad", true) },
    ],
    roles: [],
    workspace,
  };
}

/** A workspace whose two listed projects share one checkout, which the second names by a link. */
function sharedListing() {
  const workspace = scratch();
  const path = join(workspace, "shared");
  mkdirSync(path);
  initCheckout(path);
  writeFileSync(join(path, "delivery-kit.json"), `${JSON.stringify(projectConfig())}\n`);
  const link = join(workspace, "link");
  symlinkSync(path, link);
  return {
    projects: [
      { project: "one", path },
      { project: "two", path: link },
    ],
    roles: [],
    workspace,
  };
}

describe("delivery projects", () => {
  it("keep state in <workspace>/.delivery-kit and list only checkouts with delivery-kit.json", () => {
    const listed = listing();
    const state = (id: string) => join(listed.workspace, ".delivery-kit", "projects", id, "bus");
    expect(kitStateDir(listed)).toBe(join(listed.workspace, ".delivery-kit"));
    expect(deliveryProjects(listed)).toEqual([
      {
        config: join(listed.workspace, "archie", "delivery-kit.json"),
        id: "archies-dog-walks",
        repo: join(listed.workspace, "archie"),
        sharedWith: [],
        state: state("archies-dog-walks"),
      },
      {
        config: join(listed.workspace, "zeta_2", "delivery-kit.json"),
        id: "zeta_2",
        repo: join(listed.workspace, "zeta_2"),
        sharedWith: [],
        state: state("zeta_2"),
      },
    ]);
  });

  it("refuse an unknown or pathless named project and reject one without delivery-kit.json", () => {
    const listed = listing();
    const code = (project: string) => {
      try {
        namedProject(listed, project);
        return undefined;
      } catch (error) {
        return error instanceof Refusal ? error.code : String(error);
      }
    };
    expect(code("unknown")).toBe("project-unknown");
    expect(code("no-path")).toBe("project-path-missing");
    expect(code("plain")).toContain("plain is not a delivery project");
    expect(namedProject(listed, "zeta_2").id).toBe("zeta_2");
  });

  it("take the project of a delivery-kit.json from the listed project whose path holds it", () => {
    const listed = listing();
    expect(loadProject(namedProject(listed, "archies-dog-walks"))).toMatchObject({
      project: { id: "archies-dog-walks", repo: join(listed.workspace, "archie") },
      config: { git: { github: "owner/game", main: "main", remote: "origin" } },
    });
    // The same file content belongs to whichever listed project holds it.
    expect(loadProject(namedProject(listed, "zeta_2")).project).toMatchObject({
      id: "zeta_2",
      repo: join(listed.workspace, "zeta_2"),
    });
  });

  it("name the path of an unparsable delivery-kit.json once", () => {
    const listed = listing();
    const location = namedProject(listed, "zeta_2");
    writeFileSync(location.config, "{");
    expect(projectProblems(location).problems).toEqual([
      { code: "config-unreadable", message: "invalid JSON", path: location.config },
    ]);
  });

  it("report a Git problem and keep the valid file settings, without a runnable configuration", () => {
    const location = namedProject(listing(), "zeta_2");
    execFileSync("git", ["-C", location.repo, "remote", "remove", "origin"]);
    const { config, problems, settings } = projectProblems(location);
    expect(problems.map(({ code }) => code)).toEqual(["git-remote-count"]);
    expect(config).toBeUndefined();
    expect(settings?.cron).toBe("0 * * * *");
  });

  it("ignore a delivery-kit.json outside every listed project path", () => {
    const listed = listing();
    writeFileSync(
      join(listed.workspace, "delivery-kit.json"),
      `${JSON.stringify(projectConfig())}\n`,
    );
    expect(deliveryProjects(listed).map((location) => location.id)).toEqual([
      "archies-dog-walks",
      "zeta_2",
    ]);
  });

  it("refuse to load a project whose checkout another listed project shares, by a link too", () => {
    const listed = sharedListing();
    const path = join(listed.workspace, "shared");
    expect(deliveryProjects(listed).map(({ id, sharedWith }) => [id, sharedWith])).toEqual([
      ["one", ["two"]],
      ["two", ["one"]],
    ]);
    expect(() => loadProject(namedProject(listed, "two"))).toThrow(
      `${path}: is the path of Coordination Kit projects one, two; each project path holds at most one project`,
    );
  });
});
