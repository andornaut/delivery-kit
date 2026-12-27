import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { ESLint } from "eslint";
import { expect, it } from "vitest";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pinned = readFileSync(join(root, ".nvmrc"), "utf8").trim().replace(/^v/u, "");

it("supports the pinned Node version", () => {
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    engines: { node: string };
  };
  const floor = /^>=(\d+\.\d+\.\d+)$/u.exec(manifest.engines.node)?.[1] ?? "";
  expect(floor).not.toBe("");
  expect(floor.localeCompare(pinned, "en", { numeric: true })).toBeLessThanOrEqual(0);
});

it("runs the hosted delivery tools on the pinned Node version", () => {
  const workflow = readFileSync(join(root, ".github/workflows/cloudflare-delivery.yml"), "utf8");
  const versions = [...workflow.matchAll(/^\s*node-version:\s*(\S+)\s*$/gmu)].map(
    (match) => match[1],
  );
  expect(versions).toEqual([pinned]);
});

it("does not lint other worktrees", async () => {
  const eslint = new ESLint({ cwd: root });
  expect(await eslint.isPathIgnored(join(root, ".worktrees", "other", "src", "cli.ts"))).toBe(true);
  expect(await eslint.isPathIgnored(join(root, "src", "cli.ts"))).toBe(false);
});
