import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { WRANGLER_ENTRY } from "../../lib/exec.ts";
import { removePayload, sealPayload, verifyPayload } from "./payload.ts";

const SHA = "a".repeat(40);
const rootDirectories: string[] = [];

function write(path: string, contents: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
}

function install(work: string, name: string, path: string, extra?: object): void {
  const dir = join(work, "node_modules", path);
  write(join(dir, "package.json"), JSON.stringify({ name, version: "1.0.0", ...extra }));
  write(join(dir, "index.js"), "module.exports = __filename;\n");
}

function fixture(root = mkdtempSync(join(tmpdir(), "delivery-payload-"))): string {
  rootDirectories.push(root);
  const work = join(root, "work");
  write(join(work, ".bus-built.sha"), `${SHA}\n`);
  write(
    join(work, "wrangler.jsonc"),
    '{\n// Gated config\n"main": "./dist/index.js", "vars": {"url": "https://example.test/a//b"},' +
      '\n"assets": {"directory": "./dist",},\n}\n',
  );
  write(join(work, "dist/index.js"), Buffer.from([0, 255, 10]));
  chmodSync(join(work, "dist/index.js"), 0o755);
  install(work, "wrangler", "wrangler");
  write(join(work, WRANGLER_ENTRY), "// fixture Wrangler\n");
  return root;
}

afterEach(() => {
  for (const root of rootDirectories.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
});

describe("sealed deployment payload", () => {
  it("preserves gated bytes and modes after the original tree is gone", () => {
    const root = fixture();
    const work = join(root, "work");
    const deploy = join(root, "deploy");
    write(join(work, "unrelated.ts"), "// source\n");
    write(join(work, ".env"), "fixture omitted");
    const dist = readFileSync(join(work, "dist/index.js"));
    const config = readFileSync(join(work, "wrangler.jsonc"));
    const digest = sealPayload(deploy, work, SHA);
    expect(digest).toMatch(/^[a-f0-9]{64}$/u);
    expect(readdirSync(join(deploy, "payloads"))).toEqual([digest]);
    rmSync(work, { recursive: true });
    const cwd = verifyPayload(deploy, digest);
    expect(cwd).toBe(join(deploy, "payloads", digest));
    expect(readdirSync(cwd).sort()).toEqual(["dist", "node_modules", "wrangler.jsonc"]);
    expect(readFileSync(join(cwd, "dist/index.js"))).toEqual(dist);
    expect(readFileSync(join(cwd, "wrangler.jsonc"))).toEqual(config);
    expect(statSync(join(cwd, "dist/index.js")).mode & 0o777).toBe(0o755);
  });

  it.each([false, true])("seals below an SGID deploy root with SGID source: %s", (sgidSource) => {
    const root = fixture();
    const work = join(root, "work");
    const deploy = join(root, "deploy");
    const mode = (path: string): number => statSync(path).mode & 0o7777;
    mkdirSync(deploy);
    chmodSync(deploy, 0o2770);
    const dist = join(work, "dist");
    const worker = join(dist, ".worker");
    const sourceMode = sgidSource ? 0o2770 : 0o770;
    chmodSync(dist, sourceMode);
    mkdirSync(worker);
    chmodSync(worker, 0o755);
    expect(mode(dist)).toBe(sourceMode);
    expect(mode(deploy)).toBe(0o2770);

    const digest = sealPayload(deploy, work, SHA);
    const cwd = verifyPayload(deploy, digest);
    expect(mode(cwd)).toBe(0o700);
    expect(mode(join(cwd, "dist"))).toBe(0o770);
    expect(mode(join(cwd, "dist/.worker"))).toBe(0o755);
    expect(mode(join(cwd, "node_modules"))).toBe(0o700);
    expect(mode(dist)).toBe(sourceMode);
    expect(mode(worker)).toBe(0o755);
    expect(mode(deploy)).toBe(0o2770);

    chmodSync(join(cwd, "dist"), 0o2770);
    expect(() => verifyPayload(deploy, digest)).toThrow(/Unsafe mode on payload directory/u);
  });

  it.each([0o4770, 0o1770])("rejects unsafe source directory mode %i", (mode) => {
    const root = fixture();
    const work = join(root, "work");
    const dist = join(work, "dist");
    chmodSync(dist, mode);
    expect(statSync(dist).mode & 0o7777).toBe(mode);
    expect(() => sealPayload(join(root, "deploy"), work, SHA)).toThrow(
      /Unsafe mode on payload directory/u,
    );
  });

  it("changes the digest with input bytes and detects changed bytes, modes and added entries", () => {
    const root = fixture();
    const deploy = join(root, "deploy");
    const work = join(root, "work");
    const digest = sealPayload(deploy, work, SHA);
    const cwd = verifyPayload(deploy, digest);
    const source = join(work, "dist/index.js");
    const published = join(cwd, "dist/index.js");
    const original = readFileSync(source);
    writeFileSync(source, Buffer.from([1, 255, 10]));
    expect(sealPayload(deploy, work, SHA)).not.toBe(digest);
    writeFileSync(published, Buffer.from([1, 255, 10]));
    expect(() => verifyPayload(deploy, digest)).toThrow(/changed/u);
    expect(() => {
      writeFileSync(source, original);
      sealPayload(deploy, work, SHA);
    }).toThrow(/changed/u);
    writeFileSync(published, original);
    chmodSync(published, 0o644);
    expect(() => verifyPayload(deploy, digest)).toThrow(/changed/u);
    chmodSync(published, 0o755);
    mkdirSync(join(cwd, "extra"));
    expect(() => verifyPayload(deploy, digest)).toThrow(/changed/u);
  });

  it("reuses identical payloads across separate worktrees and commits", () => {
    const root = fixture();
    const work = join(root, "work");
    const other = join(fixture(), "work");
    const deploy = join(root, "deploy");
    const secondSha = "b".repeat(40);
    write(join(other, ".bus-built.sha"), `${secondSha}\n`);
    const digest = sealPayload(deploy, work, SHA);
    expect(sealPayload(deploy, other, secondSha)).toBe(digest);
    expect(readdirSync(join(deploy, "payloads"))).toEqual([digest]);
    removePayload(deploy, digest);
    removePayload(deploy, digest);
    expect(() => verifyPayload(deploy, digest)).toThrow(/missing/iu);
  });

  it("rejects an unexpected marker, unmaterialized Wrangler paths and a bare bin fixture", () => {
    const root = fixture();
    const work = join(root, "work");
    const deploy = join(root, "deploy");
    expect(() => sealPayload(deploy, work, "b".repeat(40))).toThrow(/marker/u);
    write(join(work, "wrangler.jsonc"), '{"assets":{"directory":"."}}');
    expect(() => sealPayload(deploy, work, SHA)).toThrow(/outside dist/u);
    write(
      join(work, "wrangler.jsonc"),
      '{"main":"dist/index.js","env":{"prod":{"main":"src.js"}}}',
    );
    expect(() => sealPayload(deploy, work, SHA)).toThrow(/outside dist/u);
    write(join(work, "wrangler.jsonc"), '{"assets":{"directory":"./dist"}}');
    rmSync(join(work, "node_modules/wrangler/package.json"));
    expect(() => sealPayload(deploy, work, SHA)).toThrow(/package\.json/u);
    expect(existsSync(join(work, WRANGLER_ENTRY))).toBe(true);
    expect(existsSync(join(work, "dist/index.js"))).toBe(true);
    expect(readdirSync(join(deploy, "payloads"))).toEqual([]);
  });

  it("rejects linked assets and ancestor directories without reading outside the selected tree", () => {
    const root = fixture();
    const work = join(root, "work");
    const deploy = join(root, "deploy");
    const outside = join(root, "outside");
    write(outside, "outside");
    const link = join(work, "dist/link");
    symlinkSync(outside, link);
    expect(() => sealPayload(deploy, work, SHA)).toThrow(/unsafe/iu);
    rmSync(link);
    linkSync(outside, link);
    expect(() => sealPayload(deploy, work, SHA)).toThrow(/unsafe/iu);
    rmSync(link);
    const digest = sealPayload(deploy, work, SHA);
    const cwd = verifyPayload(deploy, digest);
    symlinkSync(outside, join(cwd, "dist/link"));
    expect(() => verifyPayload(deploy, digest)).toThrow(/unsafe/iu);

    const alias = join(root, "alias");
    symlinkSync(deploy, alias);
    expect(() => verifyPayload(alias, digest)).toThrow(/unsafe/iu);
    expect(() => removePayload(alias, digest)).toThrow(/unsafe/iu);
    expect(() => removePayload(deploy, "../work")).toThrow(/digest/u);
    removePayload(deploy, digest);
    expect(readFileSync(outside, "utf8")).toBe("outside");
  });

  it("copies the runtime dependency closure with Node's local shadows and installed peers", () => {
    const root = fixture();
    const work = join(root, "work");
    const deploy = join(root, "deploy");
    install(work, "wrangler", "wrangler", {
      dependencies: { "@fixture/runtime": "1", shared: "1" },
      devDependencies: { dev: "1" },
      optionalDependencies: { absent: "1", native: "1" },
      peerDependencies: { "missing-peer": "1", peer: "1" },
    });
    const runtime = "@fixture/runtime";
    install(work, runtime, runtime, {
      dependencies: { shared: "2", wrangler: "1" },
      exports: { ".": "./index.js" },
    });
    install(work, "shared", `${runtime}/node_modules/shared`);
    install(work, "shared", "shared");
    install(work, "native", "native", { optionalDependencies: { "native-linux": "1" } });
    install(work, "native-linux", "native-linux");
    const binary = join(work, "node_modules/native-linux/binary");
    write(binary, "native binary fixture");
    linkSync(binary, join(work, "node_modules/native/binary"));
    install(work, "peer", "peer");
    install(work, "dev", "dev");
    install(work, "unselected", `${runtime}/node_modules/unselected`);
    install(root, "missing-peer", "missing-peer");
    symlinkSync("../wrangler/bin/wrangler.js", join(work, "node_modules", ".bin"), "file");
    const cwd = verifyPayload(deploy, sealPayload(deploy, work, SHA));
    const wrangler = createRequire(join(cwd, WRANGLER_ENTRY));
    expect(wrangler.resolve("shared")).toBe(join(cwd, "node_modules/shared/index.js"));
    const fromRuntime = createRequire(wrangler.resolve(runtime));
    expect(fromRuntime.resolve("shared")).toBe(
      join(cwd, "node_modules", runtime, "node_modules/shared/index.js"),
    );
    expect(basename(wrangler.resolve("peer"))).toBe("index.js");
    expect(existsSync(join(cwd, "node_modules/native-linux/index.js"))).toBe(true);
    expect(readFileSync(join(cwd, "node_modules/native/binary"), "utf8")).toBe(
      "native binary fixture",
    );
    expect(statSync(join(cwd, "node_modules/native/binary")).nlink).toBe(1);
    for (const path of [".bin", "dev", "missing-peer", `${runtime}/node_modules/unselected`]) {
      expect(existsSync(join(cwd, "node_modules", path))).toBe(false);
    }

    rmSync(join(work, "node_modules", "shared"), { recursive: true });
    install(root, "shared", "shared");
    expect(() => sealPayload(deploy, work, SHA)).toThrow(/Missing Wrangler dependency: shared/u);
  });
});
