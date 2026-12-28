// Static checks on the bundles built before the unit suite, and the packed file list.
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { beforeAll, describe, expect, it } from "vitest";

import { installFakeCoordinationKit, installKitOnPath } from "../src/testing/coordination.ts";
import { packagedDocs } from "./docs-check.ts";
import { BUNDLES, nodeImports } from "./package-check.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const METADATA = [
  "HOSTED_COMMITS",
  "LICENSE",
  "SOURCE_COMMIT",
  "package.json",
  ...packagedDocs(root),
];

beforeAll(() => {
  for (const bundle of BUNDLES) {
    if (!existsSync(join(root, bundle))) {
      throw new Error(`${bundle} is missing; run npm run build before running units`);
    }
  }
});

describe("bundles", () => {
  it("refuses a bundle that imports anything but node: builtins", () => {
    const fixture = mkdtempSync(join(tmpdir(), "bundle-imports-"));
    const good = join(fixture, "good.js");
    writeFileSync(
      good,
      'import { a } from "node:fs";\nimport "node:path";\nimport { b } from "node:fs";\n',
    );
    expect(nodeImports(good)).toEqual(["node:fs", "node:path"]);
    for (const text of [
      'import x from "vite";\n',
      'const m = await import("./x.js");\n',
      "plain\n",
    ]) {
      const bad = join(fixture, "bad.js");
      writeFileSync(bad, text);
      expect(() => nodeImports(bad), text).toThrow("must import only node: builtins");
    }
  });
});
describe("dist/cli.js", () => {
  it("hands over to the copy that the workspace pins, by --workspace, the variable, the folder or a search", () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "dk-pinned-")));
    try {
      const project = join(base, "project");
      const pinned = join(project, "node_modules/@andornaut/delivery-kit");
      const pinnedCli = join(pinned, "dist/cli.js");
      mkdirSync(join(pinned, "dist"), { recursive: true });
      writeFileSync(join(pinned, "package.json"), '{"type":"module"}');
      writeFileSync(
        pinnedCli,
        'console.log("pinned", ...process.argv.slice(1), process.cwd()); process.exitCode = 3;\n',
      );
      const run = (cli: string, cwd: string, args: string[], env: NodeJS.ProcessEnv = {}) => {
        const { status, stderr, stdout } = spawnSync(process.execPath, [cli, ...args], {
          cwd,
          encoding: "utf8",
          env: { PATH: process.env.PATH, ...env },
        });
        return [status, stdout, stderr];
      };
      const cli = join(root, "dist/cli.js");
      expect(run(cli, project, ["status"])).toEqual([
        3,
        `pinned ${pinnedCli} status ${project}\n`,
        "",
      ]);
      expect(run(cli, base, ["status", "--workspace", "project"])).toEqual([
        3,
        `pinned ${pinnedCli} status --workspace project ${base}\n`,
        "",
      ]);
      expect(run(cli, base, ["status"], { COORDINATION_KIT_WORKSPACE: project })).toEqual([
        3,
        `pinned ${pinnedCli} status ${base}\n`,
        "",
      ]);
      // A search finds the workspace, and every release takes its working directory as that.
      const checkout = join(base, "checkout");
      mkdirSync(checkout);
      installFakeCoordinationKit(project, { game: checkout });
      const env = installKitOnPath(join(base, "bin"), [project]);
      for (const [cwd, args] of [
        [checkout, ["status"]],
        [base, ["delivery", "ship", "game"]],
      ] as const) {
        const out = `pinned ${pinnedCli} ${args.join(" ")} ${project}\n`;
        expect(run(cli, cwd, [...args], env)).toEqual([3, out, ""]);
      }
      // The runner of a service depends on no search.
      expect(run(cli, checkout, ["runner", "run"], env)[2]).toContain("(kit-missing)");
      // Without a pinned copy, and as that copy itself, it runs.
      const version = run(cli, base, ["--version"]);
      expect(version).toEqual([0, expect.stringMatching(/^\d+\.\d+\.\d+\n$/u), ""]);
      copyFileSync(cli, pinnedCli);
      expect(run(pinnedCli, project, ["--version"])).toEqual(version);
    } finally {
      rmSync(base, { force: true, recursive: true });
    }
  });
});
describe("the output of dist/cli.js", () => {
  const shell = (script: string) => {
    const args = [
      "-c",
      `set -o pipefail; ${script}`,
      "bash",
      process.execPath,
      join(root, "dist/cli.js"),
    ];
    const { status, stderr } = spawnSync("bash", args, { encoding: "utf8" });
    return { status, stderr };
  };

  it("may be closed by its reader", () => {
    expect(shell('(sleep 0.5; "$1" "$2" help) | true')).toEqual({ status: 0, stderr: "" });
  });

  // macOS has no /dev/full.
  it.skipIf(!existsSync("/dev/full"))("reports in one line that it could not be written", () => {
    const stderr = "delivery-kit: the output could not be written (ENOSPC)\n";
    expect(shell('"$1" "$2" help >/dev/full')).toEqual({ status: 1, stderr });
  });
});
describe("packed package", () => {
  it("contains exactly the bundle and metadata", () => {
    const [pack] = JSON.parse(
      execFileSync("npm", ["pack", "--dry-run", "--json", "--offline", "--ignore-scripts"], {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }),
    ) as [{ files: { path: string }[] }];
    const files = pack.files.map((file) => file.path).sort();
    const dist = files.filter((path) => path.startsWith("dist/"));
    expect(files.filter((path) => !path.startsWith("dist/") && !METADATA.includes(path))).toEqual(
      [],
    );
    expect(METADATA.filter((path) => path.startsWith("docs/") && !files.includes(path))).toEqual(
      [],
    );
    expect(files.filter((path) => path.startsWith("docs/work/"))).toEqual([]);
    expect(dist).toEqual(["dist/cli.js"]);
    expect(readdirSync(join(root, "dist"))).toEqual(["cli.js"]);
  });
});
