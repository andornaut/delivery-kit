// The packaged docs against package.json `files`: every listed doc exists, every topic doc and
// design summary is listed or excluded with a `!` entry, no packaged doc links by relative path to a
// file the package leaves out, and every heading that a packaged doc or a summary links to exists.
// Runs in lint, so docs-only changes are covered.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { isMain } from "./run.ts";

/** The directories whose Markdown files must each be packaged or deliberately excluded. */
const DOC_DIRS = ["docs", "docs/guides", "docs/reference", "docs/design"];

/** The docs in the repository alone whose links to headings are checked too. */
const SUMMARY_DIR = "docs/summaries";

interface DocsFinding {
  readonly path: string;
  readonly line?: number;
  readonly message: string;
}

function manifest(root: string) {
  const { files } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    files?: unknown;
  };
  if (!Array.isArray(files) || !files.every((entry) => typeof entry === "string"))
    throw new Error("package.json files must be a list of paths");
  const shipped = files.filter((entry) => !entry.startsWith("!"));
  const excluded = files
    .filter((entry) => entry.startsWith("!"))
    .map((entry) => entry.slice(1))
    .filter(isDoc);
  return { excluded: new Set(excluded), packaged: shipped.filter(isDoc), shipped };
}

function isDoc(entry: string): boolean {
  return entry === "README.md" || entry.startsWith("docs/");
}

/** The docs package.json `files` lists, the README first: each one an exact file path. */
export function packagedDocs(root: string): string[] {
  return manifest(root).packaged;
}

/** Markdown lines with fenced blocks blanked. */
function unfenced(text: string): string[] {
  let fenced = false;
  return text.split("\n").map((line) => {
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced;
      return "";
    }
    return fenced ? "" : line;
  });
}

/** Markdown with fenced blocks and code spans blanked, so their text is never read as a link. */
function prose(text: string): string[] {
  return unfenced(text).map((line) => line.replace(/`[^`]*`/g, ""));
}

/** The anchors GitHub gives the headings of a Markdown file; a repeated heading gets a number. */
function anchors(text: string): Set<string> {
  const found = new Set<string>();
  for (const line of unfenced(text)) {
    const heading = /^#{1,6}\s+(.+?)\s*#*$/.exec(line)?.[1];
    if (heading === undefined) continue;
    const slug = heading
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\p{M}_\- ]/gu, "")
      .replaceAll(" ", "-");
    let anchor = slug;
    for (let count = 1; found.has(anchor); count += 1) anchor = `${slug}-${String(count)}`;
    found.add(anchor);
  }
  return found;
}

const INLINE_LINK = /\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g;
const REFERENCE_LINK = /^\s{0,3}\[[^\]]+\]:\s*<?([^\s>]+)>?/;
const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;

function linkTargets(text: string): { line: number; target: string }[] {
  const targets: { line: number; target: string }[] = [];
  prose(text).forEach((line, index) => {
    for (const match of line.matchAll(INLINE_LINK))
      targets.push({ line: index + 1, target: match[1] ?? "" });
    const reference = REFERENCE_LINK.exec(line);
    if (reference !== null) targets.push({ line: index + 1, target: reference[1] ?? "" });
  });
  return targets;
}

/** The links of `docs` to a heading that its Markdown file, theirs or another, does not have. */
function anchorFindings(root: string, docs: readonly string[]): DocsFinding[] {
  const known = new Map<string, Set<string>>();
  const anchorsOf = (path: string) => {
    const found = known.get(path) ?? anchors(readFileSync(path, "utf8"));
    known.set(path, found);
    return found;
  };
  return docs.flatMap((doc) => {
    const source = join(root, doc);
    return linkTargets(readFileSync(source, "utf8")).flatMap(({ line, target }) => {
      const [location = "", anchor = ""] = target.split("#");
      if (anchor === "" || SCHEME.test(location) || location.startsWith("//")) return [];
      const path = location === "" ? source : resolve(dirname(source), decodeURI(location));
      if (!path.endsWith(".md") || !isFile(path) || anchorsOf(path).has(decodeURI(anchor)))
        return [];
      return [{ line, message: `links to a missing heading: ${target}`, path: doc }];
    });
  });
}

function isFile(path: string): boolean {
  return existsSync(path) && statSync(path).isFile();
}

function summaries(root: string): string[] {
  const directory = join(root, SUMMARY_DIR);
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .filter((name) => name.endsWith(".md"))
    .sort()
    .map((name) => `${SUMMARY_DIR}/${name}`);
}

export function docsFindings(root: string): DocsFinding[] {
  const findings: DocsFinding[] = [];
  const { excluded, packaged, shipped } = manifest(root);
  const listed = new Set(packaged);
  for (const doc of packaged) {
    const path = join(root, doc);
    if (!isFile(path))
      findings.push({ message: "is listed in package.json files but is not a file", path: doc });
    if (excluded.has(doc))
      findings.push({ message: "is both listed and excluded in package.json files", path: doc });
  }
  for (const directory of DOC_DIRS) {
    for (const name of readdirSync(join(root, directory)).sort()) {
      const doc = `${directory}/${name}`;
      if (!name.endsWith(".md") || !statSync(join(root, doc)).isFile()) continue;
      if (!listed.has(doc) && !excluded.has(doc))
        findings.push({
          message: "is neither listed nor excluded in package.json files",
          path: doc,
        });
    }
  }
  // A packaged directory is one that holds a packaged file, such as docs/reference/ for commands.md.
  const ships = (target: string) =>
    shipped.some((entry) => entry === target || entry.startsWith(`${target}/`));
  for (const doc of packaged) {
    const path = join(root, doc);
    if (!isFile(path)) continue;
    for (const { line, target } of linkTargets(readFileSync(path, "utf8"))) {
      const [location = ""] = target.split("#");
      if (location === "" || SCHEME.test(location) || location.startsWith("//")) continue;
      const resolved = relative(root, resolve(root, dirname(doc), decodeURI(location)));
      if (resolved === "") continue;
      if (resolved === ".." || resolved.startsWith("../") || isAbsolute(resolved))
        findings.push({ line, message: `links outside the package: ${target}`, path: doc });
      else if (!existsSync(join(root, resolved)))
        findings.push({ line, message: `links to a missing file: ${target}`, path: doc });
      else if (!ships(resolved))
        findings.push({
          line,
          message: `links by relative path to ${resolved}, which is not packaged; use the repository URL`,
          path: doc,
        });
    }
  }
  const present = packaged.filter((doc) => isFile(join(root, doc)));
  return [...findings, ...anchorFindings(root, [...present, ...summaries(root)])];
}

if (isMain(import.meta.url)) {
  try {
    const findings = docsFindings(resolve(dirname(fileURLToPath(import.meta.url)), ".."));
    for (const { line, message, path } of findings)
      console.error(`docs-check: ${path}${line === undefined ? "" : `:${line}`}: ${message}`);
    if (findings.length > 0) process.exitCode = 1;
  } catch (error) {
    console.error("docs-check: " + (error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  }
}
