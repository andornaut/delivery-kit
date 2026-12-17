import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { gitSync } from "../testing/game.ts";
import { externalRoot, locateApp } from "./app.ts";

function scratch(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), "delivery-kit-app-")));
}

function checkout(): string {
  const repo = join(scratch(), "repo");
  mkdirSync(repo);
  gitSync(repo, "init", "-q", "-b", "main");
  return repo;
}

const key = (repo: string): string =>
  createHash("sha256")
    .update(realpathSync(join(repo, ".git")))
    .digest("hex");

describe("locateApp", () => {
  it("uses the checkout's delivery-kit.json and state beside it", () => {
    const repo = checkout();
    writeFileSync(join(repo, "delivery-kit.json"), "{}\n");
    // The checkout configuration wins even when an external one exists.
    const data = scratch();
    const external = join(data, "delivery-kit", "projects", key(repo));
    mkdirSync(external, { recursive: true });
    writeFileSync(join(external, "delivery-kit.json"), "{}\n");
    expect(locateApp({ XDG_DATA_HOME: data }, repo)).toEqual({
      config: join(repo, "delivery-kit.json"),
      repo,
      state: join(repo, ".delivery-kit", "bus"),
    });
  });

  it("falls back to the external root keyed by the Git common directory", () => {
    const repo = checkout();
    const data = scratch();
    const root = join(data, "delivery-kit", "projects", key(repo));
    expect(externalRoot({ XDG_DATA_HOME: data }, repo)).toBe(root);
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "delivery-kit.json"), "{}\n");
    expect(locateApp({ XDG_DATA_HOME: data }, repo)).toEqual({
      config: join(root, "delivery-kit.json"),
      repo,
      state: join(root, "bus"),
    });
    // A linked worktree shares the clone's Git common directory and so its external root.
    gitSync(repo, "-c", "core.hooksPath=/dev/null", "commit", "-q", "--allow-empty", "-m", "x");
    const linked = join(scratch(), "linked");
    gitSync(repo, "worktree", "add", "-q", "--detach", linked);
    expect(externalRoot({ XDG_DATA_HOME: data }, linked)).toBe(root);
    // A relative XDG_DATA_HOME is ignored in favour of HOME.
    const home = scratch();
    expect(externalRoot({ HOME: home, XDG_DATA_HOME: "relative" }, repo)).toBe(
      join(home, ".local", "share", "delivery-kit", "projects", key(repo)),
    );
  });

  it("names both locations when no configuration exists", () => {
    const repo = checkout();
    const data = scratch();
    const external = join(data, "delivery-kit", "projects", key(repo), "delivery-kit.json");
    expect(() => locateApp({ XDG_DATA_HOME: data }, repo)).toThrow(
      `no delivery configuration: create ${join(repo, "delivery-kit.json")}, or ${external}`,
    );
    const plain = scratch();
    expect(() => locateApp({ XDG_DATA_HOME: data }, plain)).toThrow("is not a Git checkout");
  });
});
