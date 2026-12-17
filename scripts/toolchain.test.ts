import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { ESLint } from "eslint";
import { expect, it } from "vitest";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

it("requires at least the pinned Node version", () => {
  const pinned = readFileSync(join(root, ".nvmrc"), "utf8").trim().replace(/^v/u, "");
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    engines: { node: string };
  };
  expect(manifest.engines.node).toBe(`>=${pinned}`);
});

it("does not lint other worktrees", async () => {
  const eslint = new ESLint({ cwd: root });
  expect(await eslint.isPathIgnored(join(root, ".worktrees", "other", "src", "cli.ts"))).toBe(true);
  expect(await eslint.isPathIgnored(join(root, "src", "cli.ts"))).toBe(false);
});
