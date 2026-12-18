import { describe, expect, it } from "vitest";

import { forbiddenName, forbiddenPath } from "./tracked-paths.ts";

describe("forbiddenPath", () => {
  it.each([
    ".gitmodules",
    "vendor/.gitmodules",
    ".claude/skills/deploy/SKILL.md",
    ".claude/skills/deploy/scripts/run.sh",
    ".codex/skills/deploy",
    ".codex/skills",
    "src/secret-room.ts",
    ".env.example",
  ])("admits %s", (path) => {
    expect(forbiddenPath(["README.md", path])).toBeUndefined();
  });

  it.each([
    ".claude/settings.json",
    ".claude/settings.local.json",
    ".codex/config.toml",
    ".claude/skillset/x.md",
    "tools/.claude/skills/deploy/SKILL.md",
    ".claude/skills/deploy/AGENTS.md",
    ".claude/skills/deploy/claude.md",
    ".codex/skills/deploy/GEMINI.md",
    ".claude/skills/deploy/.env",
    ".codex/skills/deploy/secrets.json",
    ".claude/skills/deploy/.codex/x",
    "AGENTS.md",
    "docs/CLAUDE.local.md",
    ".git/config",
    "keys/id_ed25519",
  ])("refuses %s", (path) => {
    expect(forbiddenPath(["README.md", path, "z.md"])).toBe(path);
  });
});

describe("forbiddenName", () => {
  it("keeps refusing submodule metadata and agent directories for the source identity library", () => {
    for (const name of [".gitmodules", ".claude", ".codex", "agents.md"]) {
      expect(forbiddenName(name), name).toBe(true);
    }
  });
});
