import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const COORDINATION_KIT = "@andornaut/coordination-kit";
const SKIP = new Set(["node_modules", "dist", ".git", ".worktrees", ".claude"]);

function sources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (SKIP.has(entry.name)) {
      return [];
    }
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      return sources(path);
    }
    return /\.(?:c|m)?[jt]s$/u.test(entry.name) ? [path] : [];
  });
}

describe("Coordination Kit independence", () => {
  it("no source, test or tooling file imports Coordination Kit", () => {
    // An import, re-export, dynamic import or require of the package or any of its paths.
    const importer = new RegExp(
      `(?:\\bfrom|\\bimport|\\brequire)\\s*\\(?\\s*["']${COORDINATION_KIT}(?:/[^"']*)?["']`,
      "u",
    );
    const offenders = sources(root)
      .filter((path) => path !== fileURLToPath(import.meta.url))
      .filter((path) => importer.test(readFileSync(path, "utf8")))
      .map((path) => relative(root, path));
    expect(offenders).toEqual([]);
  });

  it("the lint configuration refuses a Coordination Kit import anywhere", async () => {
    const eslint = new ESLint({ cwd: root });
    for (const filePath of [
      "src/runner/example.ts",
      "src/runner/example.test.ts",
      "scripts/example.ts",
      "tests/contract/cases/example.test.ts",
    ]) {
      for (const specifier of [COORDINATION_KIT, `${COORDINATION_KIT}/build/protocol`]) {
        // eslint-disable-next-line no-await-in-loop
        const [result] = await eslint.lintText(
          `import { ProtocolStore } from "${specifier}";\nexport const store = ProtocolStore;\n`,
          { filePath: join(root, filePath) },
        );
        const rules = (result?.messages ?? []).map((message) => message.ruleId);
        expect(rules, `${filePath}: ${specifier}`).toContain("no-restricted-imports");
      }
    }
  }, 60_000);
});

it("applies source layer boundaries to nested paths and type-only re-exports", async () => {
  const eslint = new ESLint({ cwd: root });
  const [result] = await eslint.lintText(
    [
      'export type { BusPaths } from "../../state/paths.ts";',
      'export type { StopResult } from "../../supervision/stop.ts";',
      'export { run } from "../../state/../commands/run.ts";',
      'export { projectFixture } from "../../testing/project.ts";',
    ].join("\n"),
    { filePath: join(root, "src/runner/nested/example.ts") },
  );
  expect(
    result?.messages
      .filter((message) => message.ruleId === "delivery-kit/source-layers")
      .map((message) => message.line),
  ).toEqual([2, 3, 4]);
}, 60_000);
