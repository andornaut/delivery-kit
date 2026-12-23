// A fake Coordination Kit installation for unit tests: `--version --format json` and `crew list`
// answer from fake-coordination-kit.json at the root, as Coordination Kit prints them.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { COORDINATION_KIT_CLI } from "../lib/coordination.ts";

const FAKE_CLI = [
  'import { existsSync, readFileSync } from "node:fs";',
  'const root = new URL("../../../../", import.meta.url);',
  'const fake = JSON.parse(readFileSync(new URL("fake-coordination-kit.json", root), "utf8"));',
  "const args = process.argv.slice(4);",
  'if (args.join(" ") === "--version --format json") {',
  '  console.log(JSON.stringify({ schema: 1, version: fake.version, interface: fake.interface, distSha256: "0" }));',
  '} else if (args[0] === "crew" && args[1] === "list") {',
  '  if (!existsSync(new URL("coordination-kit.json", root))) {',
  '    process.stderr.write(JSON.stringify({ error: "config-missing", reason: "no config" }) + "\\n");',
  "    process.exit(3);",
  "  }",
  "  const rootPath = process.argv[3];",
  "  console.log(JSON.stringify({ schema: 1, revision: 1, root: rootPath, stateDir: rootPath,",
  "    codexControlSocket: null, apps: fake.apps, crews: [] }));",
  "} else {",
  '  process.stderr.write("coordination-kit: unknown command\\nHint: run coordination-kit --help\\n");',
  "  process.exit(2);",
  "}",
  "",
].join("\n");

export const TEST_KIT_VERSION = "30.0.0";

/**
 * Install a fake Coordination Kit at `root` that reports `version` and lists `apps` (app ID to
 * absolute checkout path, or null), with coordination-kit.json unless `bare` is true. Each app
 * reports its `names` entry as its display name, the app ID by default; null omits the name.
 */
export function installFakeCoordinationKit(
  root: string,
  apps: Readonly<Record<string, string | null>>,
  options: {
    readonly version?: string;
    /** The reported interface; 3 by default, null for none. */
    readonly interface?: number | null;
    /** Leave out coordination-kit.json. */
    readonly bare?: boolean;
    readonly names?: Readonly<Record<string, string | null>>;
  } = {},
): void {
  const cli = join(root, COORDINATION_KIT_CLI);
  mkdirSync(dirname(cli), { recursive: true });
  writeFileSync(cli, FAKE_CLI);
  if (options.bare !== true) {
    writeFileSync(join(root, "coordination-kit.json"), '{"schema": 3}\n');
  }
  writeFileSync(
    join(root, "fake-coordination-kit.json"),
    JSON.stringify({
      apps: Object.entries(apps).map(([app, path]) => {
        const name = options.names?.[app] === undefined ? app : options.names[app];
        return name === null ? { app, path } : { app, name, path };
      }),
      interface: options.interface === null ? undefined : (options.interface ?? 3),
      version: options.version ?? TEST_KIT_VERSION,
    }),
  );
}
