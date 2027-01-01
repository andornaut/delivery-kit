// The packaged-docs check against fixture trees.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { docsFindings } from "./docs-check.ts";

const WORK_URL = "https://github.com/example/fixture-kit/blob/main/docs/work/dk-0001.md";

/** A tree with the given package.json files list and docs, each path mapped to its text. */
function tree(files: string[], docs: Record<string, string>): string {
  const directory = mkdtempSync(join(tmpdir(), "docs-check-"));
  mkdirSync(join(directory, "docs", "design"), { recursive: true });
  mkdirSync(join(directory, "docs", "guides"));
  mkdirSync(join(directory, "docs", "reference"));
  mkdirSync(join(directory, "docs", "summaries"));
  mkdirSync(join(directory, "docs", "work"));
  writeFileSync(join(directory, "package.json"), JSON.stringify({ files }));
  for (const [path, text] of Object.entries(docs)) {
    writeFileSync(join(directory, path), text);
  }
  return directory;
}

const FILES = [
  "dist",
  "README.md",
  "docs/reference/commands.md",
  "docs/design/README.md",
  "LICENSE",
];
const DOCS = {
  "README.md":
    "# Top\n\nSee [commands](docs/reference/commands.md#usage), [design](docs/design/) and [home](#top).\n",
  "docs/reference/commands.md": [
    "# Usage",
    "",
    `Back to [README](../../README.md); work items are [on GitHub](${WORK_URL}).`,
    "",
  ].join("\n"),
  "docs/design/README.md": "Topic docs are in [docs/](..).\n",
  "docs/work/dk-0001.md": "---\nid: dk-0001\n---\n\n## Scope\n",
};

describe("docsFindings", () => {
  it("passes a tree whose packaged docs link only to packaged files and URLs", () => {
    expect(docsFindings(tree(FILES, DOCS))).toEqual([]);
  });

  it("reports a listed doc that does not exist", () => {
    expect(docsFindings(tree([...FILES, "docs/gone.md"], DOCS))).toEqual([
      { message: "is listed in package.json files but is not a file", path: "docs/gone.md" },
    ]);
  });

  it("reports a doc that is neither listed nor excluded, and accepts an excluded one", () => {
    const docs = {
      ...DOCS,
      "docs/design/draft.md": "# Draft\n",
      "docs/guides/notes.md": "# Notes\n",
    };
    expect(docsFindings(tree([...FILES, "!docs/design/draft.md"], docs))).toEqual([
      {
        message: "is neither listed nor excluded in package.json files",
        path: "docs/guides/notes.md",
      },
    ]);
  });

  it("reports a relative link from a packaged doc to an unpackaged file", () => {
    const docs = {
      ...DOCS,
      "docs/design/README.md": [
        "Work items are in [docs/work/](../work/dk-0001.md#scope).",
        "",
        "Code like `[x](../work/dk-0001.md)` is not a link.",
        "",
        "```md",
        "[fenced](../work/dk-0001.md)",
        "```",
        "",
        "[missing]: ../absent.md",
        "",
      ].join("\n"),
    };
    expect(docsFindings(tree(FILES, docs))).toEqual([
      {
        line: 1,
        message:
          "links by relative path to docs/work/dk-0001.md, which is not packaged; use the repository URL",
        path: "docs/design/README.md",
      },
      { line: 9, message: "links to a missing file: ../absent.md", path: "docs/design/README.md" },
    ]);
  });

  it("reports a link to a heading that does not exist, from a packaged doc or a summary", () => {
    const docs = {
      ...DOCS,
      "README.md": [
        "# Top",
        "",
        "[a](#top) [b](#gone) [ok](docs/reference/commands.md#run-runner-stop-----now)",
        "[c](docs/reference/commands.md#run-runner-stop---now)",
        "[d](docs/reference/commands.md#usage-1) [e](docs/reference/commands.md#usage-2)",
        "[f](docs/reference/commands.md#fenced)",
        "",
      ].join("\n"),
      "docs/reference/commands.md":
        "## Usage\n\n## Usage\n\n### Run `runner stop` - `--now`!\n\n```sh\n# Fenced\n```\n",
      "docs/summaries/topic.md": "[g](../reference/commands.md#old)\n",
    };
    const missing = (line: number, target: string, path = "README.md") => ({
      line,
      message: `links to a missing heading: ${target}`,
      path,
    });
    expect(docsFindings(tree(FILES, docs))).toEqual([
      missing(3, "#gone"),
      missing(4, "docs/reference/commands.md#run-runner-stop---now"),
      missing(5, "docs/reference/commands.md#usage-2"),
      missing(6, "docs/reference/commands.md#fenced"),
      missing(1, "../reference/commands.md#old", "docs/summaries/topic.md"),
    ]);
  });
});
