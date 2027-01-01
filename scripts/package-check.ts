// Inspect a built package without claiming that its source snapshot is an immutable commit.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { packagedDocs } from "./docs-check.ts";
import { isMain, run } from "./run.ts";

/** The bundles the package ships; each must import only node: builtins. */
export const BUNDLES = ["dist/cli.js"];

/** The module specifiers a bundle imports or re-exports, statically or dynamically. */
function bundleSpecifiers(text: string): string[] {
  return [
    ...text.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s*["']([^"']+)["']/gmu),
    ...text.matchAll(/^\s*import\s*["']([^"']+)["']/gmu),
    ...text.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/gu),
  ].map((match) => match[1] ?? "");
}

/** The sorted distinct node: builtins a bundle imports; anything else fails the check. */
export function nodeImports(path: string): string[] {
  const specifiers = bundleSpecifiers(readFileSync(path, "utf8"));
  const outside = specifiers.filter((specifier) => !specifier.startsWith("node:"));
  if (specifiers.length === 0 || outside.length > 0)
    throw new Error(
      `${path} must import only node: builtins: ${outside.join(", ") || "none found"}`,
    );
  return [...new Set(specifiers)].sort();
}

function inspectPackage(env: Readonly<Record<string, string | undefined>>, root: string): void {
  const proof = mkdtempSync(join(tmpdir(), "delivery-kit-package-check-"));
  const packed = spawnSync(
    "npm",
    ["pack", "--offline", "--ignore-scripts", "--json", "--pack-destination", proof],
    { cwd: root, encoding: "utf8" },
  );
  if (packed.status !== 0) throw new Error("package inspection failed: " + packed.stderr);
  const [metadata] = JSON.parse(packed.stdout) as [{ filename: string }];
  const archive = join(proof, metadata.filename),
    extracted = join(proof, "unpacked");
  mkdirSync(extracted);
  run(root, "tar", ["-xzf", archive, "-C", extracted]);
  const pkg = join(extracted, "package");
  if (existsSync(join(pkg, "adapters"))) {
    throw new Error("package must not ship a Coordination Kit adapter");
  }
  const manifest = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")) as {
    version: string;
    exports: unknown;
    dependencies?: unknown;
  };
  if (manifest.version !== readFileSync(join(root, "VERSION"), "utf8").trim())
    throw new Error("package version differs from VERSION");
  const guide = "docs/guides/getting-started.md";
  const pins = [
    ...readFileSync(join(pkg, guide), "utf8").matchAll(
      /(?:delivery-kit\/releases\/(?:tag|download)\/v|delivery-kit-|dk_version=)(\d+\.\d+\.\d+)/gu,
    ),
  ].map((match) => match[1]);
  if (pins.length === 0 || pins.some((pin) => pin !== manifest.version))
    throw new Error(`${guide} must pin version ${manifest.version}`);
  for (const doc of packagedDocs(root))
    if (!existsSync(join(pkg, doc))) throw new Error(`package ${doc} is missing`);
  if (existsSync(join(pkg, "docs", "work"))) throw new Error("package must not contain docs/work");
  if (!readFileSync(join(pkg, "dist/cli.js"), "utf8").startsWith("#!/usr/bin/env node\n"))
    throw new Error("package CLI must start with a Node shebang");
  const version = spawnSync(process.execPath, [join(pkg, "dist/cli.js"), "--version"], {
    encoding: "utf8",
  });
  if (version.status !== 0 || version.stdout.trim() !== manifest.version)
    throw new Error("package CLI version differs from package.json");
  if (JSON.stringify(manifest.exports) !== JSON.stringify({ "./package.json": "./package.json" }))
    throw new Error("package must export only its metadata");
  const lockfile = "package-lock.json";
  const lock = JSON.parse(readFileSync(join(root, lockfile), "utf8")) as {
    version: string;
    packages: Record<string, unknown>;
  };
  if (lock.version !== manifest.version) throw new Error(`${lockfile} has another version`);
  if (Object.keys(lock.packages).some((path) => path.endsWith("/@andornaut/coordination-kit"))) {
    throw new Error(`${lockfile}: Delivery Kit must not depend on Coordination Kit`);
  }
  const imports = Object.fromEntries(
    BUNDLES.map((bundle) => [bundle, nodeImports(join(pkg, bundle))]),
  );
  if (manifest.dependencies !== undefined)
    throw new Error("package must not declare runtime dependencies");
  const result = {
    version: 1,
    kind: "snapshot-package-inspection",
    immutableCommitClaim: false,
    packageVersion: manifest.version,
    archive: metadata.filename,
    archiveSha256: createHash("sha256").update(readFileSync(archive)).digest("hex"),
    cliVersion: version.stdout.trim(),
    bundleImports: imports,
    SOURCE_DATE_EPOCH: env.SOURCE_DATE_EPOCH ?? null,
  };
  writeFileSync(join(proof, "CHECK_CONTEXT.json"), JSON.stringify(result, null, 2) + "\n");
  console.log(JSON.stringify({ ...result, inspectionDirectory: proof }));
}

if (isMain(import.meta.url)) {
  try {
    inspectPackage(process.env, resolve(dirname(fileURLToPath(import.meta.url)), ".."));
  } catch (error) {
    console.error("package-check: " + (error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  }
}
