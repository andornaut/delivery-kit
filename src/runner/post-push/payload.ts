import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmdirSync,
  type Stats,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { fsyncDirectory, SHA_PATTERN } from "@andornaut/coordination-kit/build/shared";

import { WRANGLER_ENTRY } from "../../lib/exec.ts";
import { isRecord } from "../../lib/values.ts";

const DIGEST = /^[a-f0-9]{64}$/u;
const PACKAGE_NAME = /^(?:@[a-z0-9_~-][a-z0-9._~-]*\/)?[a-z0-9_~-][a-z0-9._~-]*$/iu;
const PRIVATE_ENTRY = /^(?:\.git|\.npmrc|\.env(?:\..*)?|\.dev\.vars(?:\..*)?|\.wrangler)$/u;
const CONFIG = "wrangler.jsonc";
const MARKER = ".bus-built.sha";
const MODE = 0o777;
const SETUID_OR_STICKY = 0o5000;

function directory(path: string, create = false): boolean {
  const parent = dirname(path);
  if (parent !== path && !directory(parent, create)) {
    return false;
  }
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined) {
    if (!create) {
      return false;
    }
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
    }
    fsyncDirectory(parent);
  }
  if (!(stat ?? lstatSync(path)).isDirectory()) {
    throw new Error(`Unsafe payload directory: ${path}`);
  }
  return true;
}

function entries(path: string): string[] {
  return readdirSync(path, { encoding: "buffer" })
    .map((bytes) => {
      const name = bytes.toString("utf8");
      if (!bytes.equals(Buffer.from(name)) || name.includes("\\") || PRIVATE_ENTRY.test(name)) {
        throw new Error(`Unsafe entry in payload directory: ${path}`);
      }
      return name;
    })
    .sort();
}

function regular(path: string, stat: Stats, linked?: Stats): void {
  const safeLinks =
    linked === undefined
      ? stat.nlink === 1
      : stat.dev === linked.dev && stat.ino === linked.ino && stat.nlink === linked.nlink;
  if (!stat.isFile() || !safeLinks || (stat.mode & 0o7000) !== 0) {
    throw new Error(`Unsafe payload file: ${path}`);
  }
}

function withFile<T>(path: string, action: (fd: number, stat: Stats) => T, linked?: Stats): T {
  const before = lstatSync(path);
  regular(path, before, linked);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    regular(path, stat, linked);
    if (stat.dev !== before.dev || stat.ino !== before.ino) {
      throw new Error(`Payload file was replaced: ${path}`);
    }
    const result = action(fd, stat);
    const after = fstatSync(fd);
    if (
      stat.nlink !== after.nlink ||
      stat.size !== after.size ||
      stat.mode !== after.mode ||
      stat.mtimeMs !== after.mtimeMs ||
      stat.ctimeMs !== after.ctimeMs
    ) {
      throw new Error(`Payload file changed during read: ${path}`);
    }
    return result;
  } finally {
    closeSync(fd);
  }
}

function readChunks(fd: number, buffer: Buffer, consume: (chunk: Buffer) => void): void {
  for (let length = readSync(fd, buffer); length > 0; length = readSync(fd, buffer)) {
    consume(buffer.subarray(0, length));
  }
}

function copyFile(source: string, target: string, buffer: Buffer, linked?: Stats): void {
  withFile(
    source,
    (input, stat) => {
      const output = openSync(target, "wx", 0o600);
      try {
        readChunks(input, buffer, (bytes) => writeFileSync(output, bytes));
        fchmodSync(output, stat.mode & MODE);
        fsyncSync(output);
      } finally {
        closeSync(output);
      }
    },
    linked,
  );
}

interface LinkedInput {
  readonly source: string;
  readonly stat: Stats;
  readonly target: string;
}

class Materializer {
  readonly directoryModes = new Map<string, number>();
  private readonly buffer = Buffer.allocUnsafe(128 * 1024);
  private readonly links = new Map<string, LinkedInput[]>();

  copy(source: string, target: string, packageRoot = false): void {
    const stat = lstatSync(source);
    if (stat.isDirectory()) {
      if ((stat.mode & SETUID_OR_STICKY) !== 0) {
        throw new Error(`Unsafe mode on payload directory: ${source}`);
      }
      mkdirSync(target, { mode: 0o700 });
      this.directoryModes.set(target, stat.mode & MODE);
      for (const name of entries(source)) {
        // Nested installations are copied only if a dependency resolves to them.
        if (!packageRoot || name !== "node_modules") {
          this.copy(join(source, name), join(target, name));
        }
      }
    } else if (stat.isFile() && stat.nlink > 1) {
      const inode = JSON.stringify([stat.dev, stat.ino]);
      const group = this.links.get(inode) ?? [];
      group.push({ source, stat, target });
      this.links.set(inode, group);
    } else {
      copyFile(source, target, this.buffer);
    }
  }

  finishLinks(): void {
    // npm's esbuild installer hard-links the native executable. Only read linked
    // bytes once every link is accounted for inside the selected inputs.
    for (const group of this.links.values()) {
      for (const { source, stat, target } of group) {
        if (group.length !== stat.nlink) {
          throw new Error(`Unsafe hard link in payload: ${source}`);
        }
        copyFile(source, target, this.buffer, stat);
      }
    }
  }
}

function digestTree(path: string, directoryModes?: ReadonlyMap<string, number>): string {
  const tree = createHash("sha256").update("delivery-kit payload v1\n");
  const buffer = Buffer.allocUnsafe(128 * 1024);
  // Sealing clears inherited SGID when it applies the final rwx modes to staging.
  const unsafeDirectoryMode = directoryModes === undefined ? 0o7000 : SETUID_OR_STICKY;
  function visit(pathname: string, name: string): void {
    const stat = lstatSync(pathname);
    if (stat.isDirectory()) {
      const mode = directoryModes?.get(pathname) ?? stat.mode & MODE;
      if ((stat.mode & unsafeDirectoryMode) !== 0) {
        throw new Error(`Unsafe mode on payload directory: ${pathname}`);
      }
      tree.update(`${JSON.stringify([name, "directory", mode])}\n`);
      for (const child of entries(pathname)) {
        visit(join(pathname, child), name === "" ? child : `${name}/${child}`);
      }
      if (directoryModes !== undefined) {
        const fd = openSync(
          pathname,
          constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
        );
        try {
          fchmodSync(fd, mode);
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
      }
      return;
    }
    withFile(pathname, (fd, file) => {
      const bytes = createHash("sha256");
      readChunks(fd, buffer, (chunk) => bytes.update(chunk));
      tree.update(`${JSON.stringify([name, "file", file.mode & MODE, bytes.digest("hex")])}\n`);
    });
  }
  visit(path, "");
  return tree.digest("hex");
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error(`Expected an object in ${label}`);
  }
  return value;
}

function readObject(path: string, jsonc = false): Record<string, unknown> {
  const text = withFile(path, (fd) => readFileSync(fd, "utf8")).replace(/^\uFEFF/u, "");
  const withoutComments = jsonc
    ? text.replace(/"(?:[^"\\]|\\[\s\S])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//gu, (token) =>
        token.startsWith("/") ? " " : token,
      )
    : text;
  // Only strip trailing commas outside strings and after a value.
  const input = jsonc
    ? withoutComments.replace(/"(?:[^"\\]|\\[\s\S])*"|,(?=\s*[}\]])/gu, (token, index: number) =>
        token === "," && /[^\s{[,]\s*$/u.test(withoutComments.slice(0, index)) ? "" : token,
      )
    : withoutComments;
  let parsed: unknown;
  try {
    parsed = JSON.parse(input);
  } catch {
    throw new Error(`Invalid JSON in ${path}`);
  }
  return object(parsed, path);
}

function checkDistPath(root: string, value: unknown, label: string, file = false): void {
  const dist = join(root, "dist");
  if (
    typeof value !== "string" ||
    isAbsolute(value) ||
    value.includes("\\") ||
    value.split("/").includes("..")
  ) {
    throw new Error(`Unsafe Wrangler path: ${label}`);
  }
  const path = resolve(root, value);
  if (path !== dist && !path.startsWith(dist + sep)) {
    throw new Error(`Wrangler path is outside dist: ${label}`);
  }
  // This path is in the private staging tree, where the copier disallows symlinks.
  const stat = lstatSync(path);
  if (file) {
    regular(path, stat);
  } else if (!stat.isDirectory()) {
    throw new Error(`Wrangler path must be a directory: ${label}`);
  }
}

function checkEnvironment(root: string, config: Record<string, unknown>): void {
  const assets = config.assets === undefined ? undefined : object(config.assets, "assets");
  for (const [label, value] of [
    ["main", config.main],
    ["base_dir", config.base_dir],
    ["assets.directory", assets?.directory],
  ] as const) {
    if (value !== undefined || (label === "assets.directory" && assets !== undefined)) {
      checkDistPath(root, value, label, label === "main");
    }
  }
  // These can run builds or introduce file trees and secondary path resolution.
  for (const key of ["tsconfig", "site", "python_modules", "alias", "pages_build_output_dir"]) {
    if (config[key] !== undefined) {
      throw new Error(`Unsupported Wrangler payload setting: ${key}`);
    }
  }
  if (config.containers !== undefined && JSON.stringify(config.containers) !== "[]") {
    throw new Error("Unsupported Wrangler payload setting: containers");
  }
  if (config.build !== undefined) {
    const build = object(config.build, "build");
    if (build.command !== undefined || build.upload !== undefined) {
      throw new Error("Unsupported Wrangler payload setting: build.command or build.upload");
    }
  }
  for (const kind of ["wasm_modules", "text_blobs", "data_blobs"]) {
    if (config[kind] !== undefined) {
      for (const value of Object.values(object(config[kind], kind))) {
        checkDistPath(root, value, kind, true);
      }
    }
  }
}

function checkConfig(root: string): void {
  const config = readObject(join(root, CONFIG), true);
  if (config.main === undefined && config.assets === undefined) {
    throw new Error("Wrangler payload needs main or assets.directory");
  }
  checkEnvironment(root, config);
  if (config.env !== undefined) {
    for (const env of Object.values(object(config.env, "env"))) {
      checkEnvironment(root, object(env, "env entry"));
    }
  }
}

function dependencies(manifest: Record<string, unknown>, key: string): string[] {
  const field = manifest[key];
  if (field === undefined) {
    return [];
  }
  return Object.entries(object(field, key)).map(([name, range]) => {
    if (!PACKAGE_NAME.test(name) || typeof range !== "string") {
      throw new Error(`Invalid package dependency in ${key}`);
    }
    return name;
  });
}

function findDependency(modules: string, from: string, name: string): string | undefined {
  // Use Node's lookup order, restricted to node_modules along the gated package's ancestry.
  // Probe the package directory, since exports may hide package.json or have no "." entry.
  const lookup =
    createRequire(join(from, "package.json")).resolve.paths(`${name}/package.json`) ?? [];
  for (const location of lookup) {
    if (
      (location !== modules && !location.startsWith(modules + sep)) ||
      basename(location) !== "node_modules" ||
      (dirname(location) !== from && !from.startsWith(dirname(location) + sep)) ||
      !directory(location)
    ) {
      continue;
    }
    const candidate = join(location, name);
    if (directory(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function copyWrangler(work: string, staging: string, materializer: Materializer): void {
  const modules = join(work, "node_modules");
  const wrangler = join(modules, "wrangler");
  const seen = new Set<string>();
  function copyPackage(source: string): void {
    if (seen.has(source)) {
      return;
    }
    seen.add(source);
    if (!directory(source)) {
      throw new Error(`Missing Wrangler tool package: ${relative(work, source)}`);
    }
    const target = join(staging, relative(work, source));
    directory(dirname(target), true);
    materializer.copy(source, target, true);
    const manifest = readObject(join(target, "package.json"));
    if (
      typeof manifest.name !== "string" ||
      !PACKAGE_NAME.test(manifest.name) ||
      typeof manifest.version !== "string" ||
      manifest.version === "" ||
      (source === wrangler && manifest.name !== "wrangler")
    ) {
      throw new Error(`Invalid package manifest: ${relative(staging, target)}`);
    }
    const required = dependencies(manifest, "dependencies");
    const optional = new Set(dependencies(manifest, "optionalDependencies"));
    const peers = dependencies(manifest, "peerDependencies");
    for (const name of new Set([...required, ...optional, ...peers])) {
      const dependency = findDependency(modules, source, name);
      if (dependency !== undefined) {
        copyPackage(dependency);
      } else if (required.includes(name) && !optional.has(name)) {
        throw new Error(`Missing Wrangler dependency: ${name}`);
      }
    }
  }
  copyPackage(wrangler);
}

function checkedDigest(digest: string): string {
  if (!DIGEST.test(digest) || digest.length !== 64) {
    throw new Error("Invalid payload digest");
  }
  return digest;
}

function checkMarker(work: string, sha: string): void {
  const marker = withFile(join(work, MARKER), (fd) => readFileSync(fd, "utf8"));
  if (!SHA_PATTERN.test(sha) || (marker !== `${sha}\n` && marker !== sha)) {
    throw new Error("Gated worktree has a mismatched build marker");
  }
}

/** Retain an independent snapshot of the deploy inputs. The source worktree is only read. */
export function sealPayload(deployDir: string, work: string, sha: string): string {
  const source = resolve(work);
  if (!directory(source)) {
    throw new Error("Missing gated worktree");
  }
  checkMarker(source, sha);
  const output = resolve(deployDir, "payloads");
  if (output === source || output.startsWith(source + sep)) {
    throw new Error("Payload storage must be outside the gated worktree");
  }
  directory(output, true);
  const staging = mkdtempSync(join(output, ".seal-"));
  try {
    const materializer = new Materializer();
    const dist = join(source, "dist");
    if (!directory(dist)) {
      throw new Error("Missing gated dist directory");
    }
    materializer.copy(dist, join(staging, "dist"));
    materializer.copy(join(source, CONFIG), join(staging, CONFIG));
    copyWrangler(source, staging, materializer);
    materializer.finishLinks();
    checkConfig(staging);
    const entry = join(staging, WRANGLER_ENTRY);
    regular(entry, lstatSync(entry));
    checkMarker(source, sha);

    const digest = digestTree(staging, materializer.directoryModes);
    const target = join(output, digest);
    if (lstatSync(target, { throwIfNoEntry: false }) === undefined) {
      try {
        renameSync(staging, target);
        fsyncDirectory(output);
        return digest;
      } catch (error) {
        const { code } = error as NodeJS.ErrnoException;
        if (code !== "EEXIST" && code !== "ENOTEMPTY") {
          throw error;
        }
      }
    }
    // A concurrent seal may have published the same contents. Reuse only a verified payload.
    verifyPayload(deployDir, digest);
    fsyncDirectory(output);
    return digest;
  } finally {
    removeTree(staging);
  }
}

export function verifyPayload(deployDir: string, digest: string): string {
  const path = resolve(deployDir, "payloads", checkedDigest(digest));
  if (!directory(path) || digestTree(path) !== digest) {
    throw new Error(`Missing or changed deployment payload: ${digest}`);
  }
  return path;
}

function removeTree(path: Buffer | string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined) {
    return;
  }
  if (!stat.isDirectory()) {
    unlinkSync(path);
    return;
  }
  // The isolated payload may preserve read-only directory modes from the gate.
  if ((stat.mode & 0o700) !== 0o700) {
    chmodSync(path, (stat.mode & MODE) | 0o700);
  }
  const prefix = Buffer.concat([Buffer.from(path), Buffer.from(sep)]);
  for (const child of readdirSync(path, { encoding: "buffer" })) {
    removeTree(Buffer.concat([prefix, child]));
  }
  rmdirSync(path);
}

/** The caller must first exclude all active references to the digest. */
export function removePayload(deployDir: string, digest: string): void {
  const output = resolve(deployDir, "payloads");
  const path = join(output, checkedDigest(digest));
  if (directory(path)) {
    removeTree(path);
    fsyncDirectory(output);
  }
}
