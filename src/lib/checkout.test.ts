import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { initCheckout } from "../testing/fixtures.ts";
import { checkoutGit, githubRepository, primaryPath } from "./checkout.ts";

function scratch(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), "delivery-kit-checkout-")));
}

function git(repo: string, ...args: string[]): void {
  execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
}

const URL_PROBLEM =
  "URL is not a GitHub repository; use git@github.com:OWNER/NAME, " +
  "ssh://git@github.com/OWNER/NAME or https://github.com/OWNER/NAME";

describe("githubRepository", () => {
  it.each([
    ["git@github.com:owner/game.git", "owner/game"],
    ["git@github.com:owner/game", "owner/game"],
    ["ssh://git@github.com/owner/game.git", "owner/game"],
    ["ssh://git@github.com/owner/game", "owner/game"],
    ["https://github.com/owner/game.git", "owner/game"],
    ["https://github.com/Owner-1/my.game_2", "Owner-1/my.game_2"],
    ["https://github.com/owner/.github.git", "owner/.github"],
  ])("reads %s as %s", (url, repository) => {
    expect(githubRepository(url)).toBe(repository);
  });

  it.each([
    "https://gitlab.com/owner/game.git",
    "git@gitlab.com:owner/game.git",
    "http://github.com/owner/game.git",
    "https://user:secret@github.com/owner/game.git",
    "git@github.com:owner/game/extra.git",
    "github.com:owner/game",
    "/srv/git/game.git",
    "https://github.com/owner/.git",
    "https://github.com/owner/..",
    "https://github.com/owner/game.git/",
  ])("rejects %s", (url) => {
    expect(githubRepository(url)).toBeUndefined();
  });
});

describe("checkoutGit", () => {
  it("derives the only remote, its HEAD branch and its GitHub repository", () => {
    const repo = scratch();
    initCheckout(repo, "git@github.com:owner/game.git", "trunk");
    expect(checkoutGit(repo)).toEqual({
      git: { github: "owner/game", main: "trunk", remote: "origin" },
      problems: [],
    });
  });

  it("reads the configured URL before any insteadOf rewrite", () => {
    const repo = scratch();
    initCheckout(repo, "https://github.com/owner/game.git");
    git(repo, "config", "url./srv/mirror/game.git.insteadOf", "https://github.com/owner/game.git");
    expect(checkoutGit(repo).git?.github).toBe("owner/game");
  });

  it("names a checkout without a remote", () => {
    const repo = scratch();
    git(repo, "init", "-q");
    expect(checkoutGit(repo)).toEqual({
      git: undefined,
      problems: [
        {
          code: "git-remote-count",
          message: "has no Git remote; delivery needs exactly one remote",
          path: repo,
        },
      ],
    });
  });

  it("names every remote of a checkout with several", () => {
    const repo = scratch();
    initCheckout(repo);
    git(repo, "remote", "add", "upstream", "https://github.com/other/game.git");
    expect(checkoutGit(repo).problems).toEqual([
      {
        code: "git-remote-count",
        message: "has Git remotes origin, upstream; delivery needs exactly one remote",
        path: repo,
      },
    ]);
  });

  it("names the command that sets a missing remote HEAD", () => {
    const repo = scratch();
    git(repo, "init", "-q");
    git(repo, "remote", "add", "upstream", "https://github.com/owner/game.git");
    expect(checkoutGit(repo).problems).toEqual([
      {
        code: "git-remote-head-missing",
        message: "remote upstream has no HEAD; run git remote set-head upstream --auto",
        path: repo,
      },
    ]);
  });

  it("rejects a remote URL that is not GitHub without printing it", () => {
    const repo = scratch();
    initCheckout(repo, "https://token@gitlab.example/owner/game.git");
    const { git: settings, problems } = checkoutGit(repo);
    expect(settings).toBeUndefined();
    expect(problems).toEqual([
      { code: "git-remote-url", message: `remote origin ${URL_PROBLEM}`, path: repo },
    ]);
    expect(JSON.stringify(problems)).not.toContain("token");
  });

  it("reports a missing HEAD and a non-GitHub URL together", () => {
    const repo = scratch();
    git(repo, "init", "-q");
    git(repo, "remote", "add", "origin", "/srv/git/game.git");
    expect(checkoutGit(repo).problems.map(({ code }) => code)).toEqual([
      "git-remote-head-missing",
      "git-remote-url",
    ]);
  });

  it("reports a directory that is not a Git checkout", () => {
    const repo = scratch();
    const { problems } = checkoutGit(repo);
    expect(problems).toEqual([
      {
        code: "git-remote-unreadable",
        message: expect.stringMatching(/^Git remotes are unreadable: ./u),
        path: repo,
      },
    ]);
  });
});

describe("primaryPath", () => {
  it("maps a directory of a linked worktree to the same directory of the primary checkout", () => {
    const base = scratch();
    const [primary, linked] = [join(base, "primary"), join(base, "linked")];
    mkdirSync(primary);
    initCheckout(primary);
    const identity = ["-c", "user.name=T", "-c", "user.email=t@example.invalid"];
    git(primary, ...identity, "commit", "--allow-empty", "-qm", "first");
    git(primary, "worktree", "add", "-q", "-b", "work", linked);
    expect(primaryPath(linked)).toBe(primary);
    expect(primaryPath(join(linked, "a", "b"))).toBe(join(primary, "a", "b"));
  });

  it("leaves a directory outside Git, in a checkout, a submodule or a bare worktree", () => {
    const base = scratch();
    const checkout = join(base, "checkout");
    mkdirSync(checkout);
    initCheckout(checkout);
    const submodule = join(checkout, "module");
    mkdirSync(submodule);
    mkdirSync(join(checkout, ".git", "modules", "module"), { recursive: true });
    writeFileSync(join(submodule, ".git"), "gitdir: ../.git/modules/module\n");
    const bare = join(base, "bare");
    const admin = join(base, "bare.git", "worktrees", "bare");
    mkdirSync(bare);
    mkdirSync(admin, { recursive: true });
    writeFileSync(join(bare, ".git"), `gitdir: ${admin}\n`);
    writeFileSync(join(admin, "commondir"), "../..\n");
    for (const path of [base, join(base, "none"), checkout, join(checkout, "a"), submodule, bare]) {
      expect(primaryPath(path), path).toBe(path);
    }
  });
});
