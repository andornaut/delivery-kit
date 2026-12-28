// The Coordination Kit that Delivery Kit requires: its CLI, the workspace that a command is about and the
// project checkouts that its `session list` reports. Coordination Kit decides which workspace that is.
// Delivery Kit addresses projects by ID and never by path.
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { join, resolve } from "node:path";

import { primaryPath } from "./checkout.ts";
import { isFile } from "./files.ts";
import { Refusal } from "./problems.ts";
import { errorMessage, isRecord } from "./values.ts";

export const COORDINATION_KIT_CLI = "node_modules/@andornaut/coordination-kit/dist/cli.js";
/**
 * The Coordination Kit interface Delivery Kit works with. Coordination Kit changes the number when
 * its interface changes incompatibly.
 */
const COORDINATION_INTERFACE = 6;
const TIMEOUT_MS = 30_000;
/** The Coordination Kit CLI exit for a refusal, with a JSON `{"error": CODE}` stderr line. */
export const EXIT_REFUSED = 3;
const ERROR_CODE = /^[a-z0-9][a-z0-9-]{0,63}$/u;
/** Agent session identity; a child never inherits it, so the store attributes it to the sender. */
const SESSION_ENV: ReadonlySet<string> = new Set([
  "CLAUDE_CODE_SESSION_ID",
  "CODEX_THREAD_ID",
  "COORDINATION_KIT_VIBE_ADDRESS",
  "PI_ROAM_SESSION_ID",
  "PI_SESSION_ID",
  "VIBE_SESSION",
]);

/** The environment of a Coordination Kit child: the caller's, without session identity. */
export function childEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !SESSION_ENV.has(name)));
}

/** Why an installed Coordination Kit is unsupported, or undefined when it is supported. */
export function unsupported(version: string, contract: unknown): string | undefined {
  return contract === COORDINATION_INTERFACE
    ? undefined
    : `Coordination Kit ${version} has interface ${JSON.stringify(contract) ?? "none"}, ` +
        `not ${String(COORDINATION_INTERFACE)}; install a Delivery Kit release that supports it`;
}

/** A usable Coordination Kit installation. */
export interface CoordinationKit {
  readonly workspace: string;
  readonly cli: string;
  readonly version: string;
}

/** The first line of trimmed `text`, bounded to 200 characters. */
export function firstLine(text: string): string {
  return text.trim().split("\n")[0]?.slice(0, 200) ?? "";
}

/** How a Coordination Kit is started: the first arguments of each call and its working directory. */
interface Caller {
  readonly command: readonly [string, ...string[]];
  readonly cwd: string;
  readonly timeout?: number;
}

/** The calls of the CLI at `cli` that name `workspace`. */
const callerOf = ({ cli, workspace }: Pick<CoordinationKit, "cli" | "workspace">): Caller => ({
  command: [process.execPath, cli, "--workspace", workspace],
  cwd: workspace,
});

function runCli(
  env: NodeJS.ProcessEnv,
  { command: [file, ...first], cwd, timeout = TIMEOUT_MS }: Caller,
  args: readonly string[],
): SpawnSyncReturns<string> {
  return spawnSync(file, [...first, ...args], {
    cwd,
    encoding: "utf8",
    env: childEnv(env),
    stdio: ["ignore", "pipe", "pipe"],
    timeout,
  });
}

function failure(command: string, result: SpawnSyncReturns<string>): Error {
  const cause = result.error?.message ?? firstLine(result.stderr);
  return new Error(`Coordination Kit ${command} exited ${String(result.status)}: ${cause}`);
}

/**
 * The version in the `result` of `--version --format json`. An unsupported interface throws a Refusal
 * (`kit-unsupported`); a CLI that does not run throws an Error.
 */
function supportedVersion(name: string, result: SpawnSyncReturns<string>): string {
  if (result.status !== 0) {
    throw failure("version check", result);
  }
  let report: { interface?: unknown; version?: unknown } | null;
  try {
    report = JSON.parse(result.stdout) as typeof report;
  } catch {
    report = null;
  }
  const version = report?.version;
  if (typeof version !== "string") {
    throw new Refusal("kit-unsupported", `Coordination Kit at ${name} reports no version as JSON`);
  }
  const reason = unsupported(version, report?.interface);
  if (reason !== undefined) {
    throw new Refusal("kit-unsupported", reason);
  }
  return version;
}

const VERSION_ARGS = ["--version", "--format", "json"];

/**
 * The CLI installed in `workspace`, checked with `--version --format json`. A missing CLI
 * (`kit-missing`) and an unsupported interface (`kit-unsupported`) throw a Refusal; a
 * CLI that does not run throws an Error.
 */
export function openCoordinationKit(env: NodeJS.ProcessEnv, workspace: string): CoordinationKit {
  const cli = join(workspace, COORDINATION_KIT_CLI);
  if (!isFile(cli)) {
    throw new Refusal("kit-missing", `Coordination Kit is not installed: ${cli} is missing`);
  }
  const version = supportedVersion(cli, runCli(env, callerOf({ cli, workspace }), VERSION_ARGS));
  return { cli, version, workspace };
}

/** A Coordination Kit refusal; `workspaces` are those to choose from, when it lists them. */
interface KitRefusal {
  readonly code: string;
  readonly reason: string | undefined;
  readonly workspaces: readonly string[];
}

/** The last line of `stderr` that is `{"error": CODE}` with a well-formed code, or undefined. */
export function refusalOf(stderr: string): KitRefusal | undefined {
  for (const line of stderr.trim().split("\n").reverse()) {
    try {
      const { error, reason, workspaces } =
        (JSON.parse(line) as Partial<Record<string, unknown>> | null) ?? {};
      if (typeof error === "string" && ERROR_CODE.test(error)) {
        return {
          code: error,
          reason: typeof reason === "string" ? reason : undefined,
          workspaces: (Array.isArray(workspaces) ? workspaces : []).filter(
            (one) => typeof one === "string",
          ),
        };
      }
    } catch {
      // Not the JSON refusal line.
    }
  }
  return undefined;
}

/** One project `session list` reports: its ID and checkout, or null without one. */
export interface ListedProject {
  readonly project: string;
  readonly path: string | null;
}

/** What Delivery Kit reads from `session list`: the real workspace folder, its projects and role addresses. */
export interface ProjectListing {
  readonly workspace: string;
  readonly projects: readonly ListedProject[];
  /** The address of each role. */
  readonly roles: readonly string[];
}

/** One workspace's report, with each project path resolved against its folder when relative. */
function listingOf(report: unknown): ProjectListing {
  if (
    !isRecord(report) ||
    typeof report.workspace !== "string" ||
    report.workspace === "" ||
    !Array.isArray(report.projects)
  ) {
    throw new Error("Coordination Kit session list reported no workspace and projects");
  }
  const workspace = resolve(report.workspace);
  const projects = report.projects.filter(isRecord).flatMap((entry): ListedProject[] => {
    if (typeof entry.project !== "string") {
      return [];
    }
    const path = typeof entry.path === "string" && entry.path !== "" ? entry.path : null;
    return [{ path: path === null ? null : resolve(workspace, path), project: entry.project }];
  });
  const roles = (Array.isArray(report.roles) ? report.roles : [])
    .filter(isRecord)
    .flatMap(({ address }) => (typeof address === "string" ? [address] : []));
  return { projects, roles, workspace };
}

/**
 * The JSON of `session list`. A Coordination Kit refusal such as `config-missing` throws a Refusal with
 * its code and reason; any other failure throws an Error.
 */
function sessionList(env: NodeJS.ProcessEnv, caller: Caller, project?: string): unknown {
  const named = project === undefined ? [] : [project];
  const result = runCli(env, caller, ["session", "list", ...named, "--format", "json"]);
  if (result.status === EXIT_REFUSED) {
    const refused = refusalOf(result.stderr);
    if (refused === undefined) {
      throw new Refusal("kit-refused", "Coordination Kit session list refused without a code");
    }
    const { code, reason, workspaces } = refused;
    if (workspaces.length === 0) {
      throw new Refusal(code, reason);
    }
    throw new Refusal(code, `${reason ?? code}: ${workspaces.join(", ")}`, { workspaces });
  }
  // It exits 1 after a report on several workspaces of which it cannot read each.
  if (result.status !== 0 && (result.status !== 1 || result.stdout.trim() === "")) {
    throw failure("session list", result);
  }
  try {
    return JSON.parse(result.stdout);
  } catch (error) {
    throw new Error(`Coordination Kit session list printed no JSON: ${errorMessage(error)}`, {
      cause: error,
    });
  }
}

/** The projects of the kit's own workspace. */
export const listProjects = (env: NodeJS.ProcessEnv, kit: CoordinationKit): ProjectListing =>
  listingOf(sessionList(env, callerOf(kit)));

/** A workspace that Coordination Kit cannot read: its folder, and the code and reason of the refusal. */
export interface UnreadWorkspace {
  readonly workspace: string;
  readonly error: string;
  readonly reason: string;
}

type Several = readonly (ProjectListing | UnreadWorkspace)[];

/** The one workspace that a command is about, or every workspace when it is about none. */
export type Found = ProjectListing | Several;

export const isSeveral = (found: Found): found is Several => Array.isArray(found);

/** One of several workspaces, of which Coordination Kit reports each on its own. */
function oneOf(report: unknown): ProjectListing | UnreadWorkspace {
  if (
    isRecord(report) &&
    typeof report.workspace === "string" &&
    typeof report.error === "string"
  ) {
    const { error, reason, workspace } = report;
    return { error, reason: typeof reason === "string" ? reason : error, workspace };
  }
  return listingOf(report);
}

/**
 * Every workspace that the Coordination Kit on PATH knows and can read. Asked outside a workspace, it answers
 * itself and runs no code of any folder.
 */
export function everyWorkspace(env: NodeJS.ProcessEnv, timeout: number): readonly ProjectListing[] {
  const unnamed = { ...env, COORDINATION_KIT_WORKSPACE: undefined };
  const report = sessionList(unnamed, { command: ["coordination-kit"], cwd: "/", timeout });
  const reports = isRecord(report) && Array.isArray(report.workspaces) ? report.workspaces : [];
  return reports.map(oneOf).flatMap((one) => ("error" in one ? [] : [one]));
}

/** What a refusal adds when no Coordination Kit can search. */
const UNSEARCHED =
  "without it, only --workspace, COORDINATION_KIT_WORKSPACE and the working directory itself name a workspace";

/**
 * The search for the workspace of one command line. `--workspace`, else a nonempty
 * COORDINATION_KIT_WORKSPACE, wins; without them, Coordination Kit searches from the working directory. A
 * directory in a linked worktree means the same directory of the primary checkout.
 */
export class WorkspaceSearch {
  readonly #cwd: string;
  readonly #env: NodeJS.ProcessEnv;
  readonly #outcomes = new Map<string, () => Found>();
  #found: string | undefined;
  /** The folder that the option or the variable names. */
  readonly named: string | undefined;
  /** The named folder, else the working directory itself. */
  readonly folder: string;

  constructor(env: NodeJS.ProcessEnv, cwd: string, option: string | undefined) {
    const named = option ?? (env.COORDINATION_KIT_WORKSPACE || undefined);
    this.#cwd = cwd;
    this.#env = env;
    this.folder = primaryPath(resolve(cwd, named ?? "."));
    this.named = named === undefined ? undefined : this.folder;
  }

  /** The workspace that the command is about, once it is named or found. */
  get workspace(): string | undefined {
    return this.#found ?? this.named;
  }

  /** The kit of the named folder or of the working directory, else the one on PATH. */
  #searcher(): Caller {
    const cli = join(this.folder, COORDINATION_KIT_CLI);
    if (isFile(cli)) {
      const caller: Caller = { command: [process.execPath, cli], cwd: this.named ?? this.#cwd };
      supportedVersion(cli, runCli(this.#env, caller, VERSION_ARGS));
      return caller;
    }
    const caller: Caller = { command: ["coordination-kit"], cwd: this.#cwd };
    const without = this.named === undefined ? `; ${UNSEARCHED}` : "";
    const result = runCli(this.#env, caller, VERSION_ARGS);
    if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      throw new Refusal(
        "kit-missing",
        `Coordination Kit is not installed: ${cli} is missing, and so is coordination-kit on PATH${without}`,
      );
    }
    try {
      supportedVersion("coordination-kit on PATH", result);
    } catch (error) {
      throw error instanceof Refusal
        ? new Refusal(error.code, `${error.message}${without}`)
        : error;
    }
    return caller;
  }

  /** Coordination Kit has a code of its own for an unknown project in a workspace. */
  #searchFor(searcher: Caller, project: string | undefined): unknown {
    try {
      return sessionList(this.#env, searcher, project);
    } catch (error) {
      throw error instanceof Refusal && error.code === "address-unknown"
        ? new Refusal("project-unknown", error.reason)
        : error;
    }
  }

  #search(project: string | undefined): Found {
    const searcher = this.#searcher();
    const every = (workspace: string): ProjectListing => {
      const command = [...searcher.command, "--workspace", workspace] as const;
      const listing = listingOf(sessionList(this.#env, { ...searcher, command }));
      this.#found = listing.workspace;
      return listing;
    };
    if (this.named !== undefined) {
      return every(this.named);
    }
    const report = this.#searchFor(searcher, project);
    if (project === undefined && isRecord(report) && Array.isArray(report.workspaces)) {
      return report.workspaces.map(oneOf);
    }
    const listing = listingOf(report);
    this.#found = listing.workspace;
    // The report about a project has that project alone.
    return project === undefined ? listing : every(listing.workspace);
  }

  /**
   * The named workspace, else the current one, else the one that has `project`. Without a project and
   * outside a workspace, every workspace. Each project is searched once.
   */
  find(project?: string): Found {
    const key = project ?? "";
    let outcome = this.#outcomes.get(key);
    if (outcome === undefined) {
      try {
        const found = this.#search(project);
        outcome = () => found;
      } catch (error) {
        outcome = () => {
          throw error;
        };
      }
      this.#outcomes.set(key, outcome);
    }
    return outcome();
  }

  /** The named workspace, else the working directory itself, with its own Coordination Kit. */
  own(): { readonly kit: CoordinationKit; readonly listing: ProjectListing } {
    const kit = openCoordinationKit(this.#env, this.folder);
    const listing = listProjects(this.#env, kit);
    this.#found = listing.workspace;
    return { kit, listing };
  }
}
