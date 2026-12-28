// Fake Coordination Kits for unit tests, in a workspace and on PATH: `--version --format json` and
// `session list [PROJECT]` and its completion answer from the fake-coordination-kit.json of each workspace,
// as Coordination Kit prints them. Each call appends its arguments to coordination-kit-calls beside the script.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { COORDINATION_KIT_CLI } from "../lib/coordination.ts";

/** The CLI of a kit that knows `workspaces`, of which the first is its own. */
const fakeCli = (workspaces: readonly string[], contract: number | null | undefined): string =>
  `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";

const args = process.argv.slice(2);
appendFileSync(join(import.meta.dirname, "coordination-kit-calls"), args.join(" ") + "\\n");
const named = args[0] === "--workspace" ? args.splice(0, 2)[1] : undefined;
const known = named === undefined ? ${JSON.stringify(workspaces)} : [named];
const refuse = (error, reason) => {
  console.error(JSON.stringify({ error, reason }));
  process.exit(3);
};
const fakeOf = (folder) =>
  JSON.parse(readFileSync(join(folder, "fake-coordination-kit.json"), "utf8"));
const report = (folder, project) => {
  if (!existsSync(join(folder, "coordination-kit.json"))) {
    return { schema: 3, error: "config-missing", reason: "no config", workspace: folder };
  }
  const { projects: every, roles } = fakeOf(folder);
  const projects = every.filter((entry) => project === undefined || entry.project === project);
  return { schema: 3, revision: 1, workspace: folder, stateDir: folder, projects, roles };
};
const has = (folder, project) => fakeOf(folder).projects.some((entry) => entry.project === project);
const inside = (folder) => (process.cwd() + sep).startsWith(folder + sep);
const suggest = (folders, word) => {
  const listed = folders.map(fakeOf);
  const names = listed.flatMap(({ projects, roles = [] }) => [
    ...projects.map(({ project }) => project),
    ...roles.map(({ address }) => address),
  ]);
  for (const name of new Set(names)) {
    if (name.startsWith(word)) console.log(name);
  }
};
const print = (value) => console.log(JSON.stringify(value));
if (args.join(" ") === "--version --format json") {
  const { version, interface: own } = known.length === 0 ? {} : fakeOf(known[0]);
  const contract = ${JSON.stringify(contract) ?? "own"};
  print({ schema: 1, version: version ?? "${TEST_KIT_VERSION}", interface: contract, distSha256: "0" });
} else if (args[0] === "session" && args[1] === "list") {
  const project = args[2] === "--format" ? undefined : args[2];
  const current =
    named ??
    known.find(inside) ??
    known.find((folder) => fakeOf(folder).projects.some(({ path }) => path && inside(path)));
  const found =
    project === undefined || (current !== undefined && has(current, project))
      ? current
      : known.find((folder) => has(folder, project));
  if (found !== undefined) {
    const { error, reason, ...rest } = report(found, project);
    if (error !== undefined) refuse(error, reason);
    print(rest);
  } else if (project === undefined) {
    print({ schema: 3, workspaces: known.map((folder) => report(folder)) });
  } else {
    refuse("address-unknown", "no workspace has " + project);
  }
} else if (args.slice(0, 5).join(" ") === "completion suggest -- session list") {
  suggest(known, args[5]);
} else if (args[3] === "--workspace" && args.slice(5, 7).join(" ") === "session list") {
  suggest([args[4]], args[7]);
} else {
  console.error("coordination-kit: unknown command\\nHint: run coordination-kit --help");
  process.exit(2);
}
`;

export const TEST_KIT_VERSION = "0.38.0";
const TEST_KIT_INTERFACE = 6;

/**
 * Install a fake Coordination Kit in `workspace` that reports `version` and lists `projects` (project ID to
 * absolute checkout path, or null), with coordination-kit.json unless `bare` is true.
 */
export function installFakeCoordinationKit(
  workspace: string,
  projects: Readonly<Record<string, string | null>>,
  options: {
    readonly version?: string;
    /** The reported interface; the supported one by default, null for none. */
    readonly interface?: number | null;
    /** Leave out coordination-kit.json. */
    readonly bare?: boolean;
    /** The role addresses to list; without it, the list has no `roles`. */
    readonly roles?: readonly string[];
    /** The other workspaces that the kit knows. */
    readonly others?: readonly string[];
  } = {},
): void {
  const cli = join(workspace, COORDINATION_KIT_CLI);
  mkdirSync(dirname(cli), { recursive: true });
  writeFileSync(cli, fakeCli([workspace, ...(options.others ?? [])], undefined));
  writeFileSync(join(dirname(cli), "package.json"), '{"type":"module"}');
  if (options.bare !== true) {
    writeFileSync(join(workspace, "coordination-kit.json"), '{"schema": 3}\n');
  }
  writeFileSync(
    join(workspace, "fake-coordination-kit.json"),
    JSON.stringify({
      interface: options.interface === null ? undefined : (options.interface ?? TEST_KIT_INTERFACE),
      projects: Object.entries(projects).map(([project, path]) => ({
        name: project,
        path,
        project,
      })),
      roles: options.roles?.map((address) => ({ address })),
      version: options.version ?? TEST_KIT_VERSION,
    }),
  );
}

/** A kit on PATH, in the new folder `bin`, that knows `workspaces`; returns the environment that finds it. */
export function installKitOnPath(
  bin: string,
  workspaces: readonly string[],
  contract = TEST_KIT_INTERFACE,
): { readonly PATH: string } {
  mkdirSync(bin);
  writeFileSync(join(bin, "package.json"), '{"type":"module"}');
  const file = join(bin, "coordination-kit");
  writeFileSync(file, fakeCli(workspaces, contract));
  chmodSync(file, 0o755);
  return { PATH: bin };
}

/** The calls of the kit in the folder of its script, oldest first. */
export function kitCalls(folder: string): string[] {
  const file = join(folder, "coordination-kit-calls");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").slice(0, -1) : [];
}
