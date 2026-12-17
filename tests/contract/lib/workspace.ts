import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const KIT_ROOT = join(HERE, "..", "..", "..");
const FAKE_TOOLS = ["claude", "docker", "gh", "git"] as const;
export type FakeTool = (typeof FAKE_TOOLS)[number];

function objectId(type: string, body: Buffer | string): string {
  const bytes = Buffer.from(body);
  return createHash("sha1").update(`${type} ${bytes.length}\0`).update(bytes).digest("hex");
}

const FIXTURE_IGNORE = "dist/\n";
const FIXTURE_TREE = objectId(
  "tree",
  Buffer.concat([
    Buffer.from("100644 .gitignore\0"),
    Buffer.from(objectId("blob", FIXTURE_IGNORE), "hex"),
  ]),
);
export const SHA = objectId(
  "commit",
  `tree ${FIXTURE_TREE}\nauthor Fixture <fixture@example.invalid> 1700000000 +0000\ncommitter Fixture <fixture@example.invalid> 1700000000 +0000\n\nfixture\n`,
);
const BASE = "b".repeat(40);

/** The committed app `delivery-kit.json` (plan schema 1). Values are passed through as given. */
export interface AppConfig {
  schema?: unknown;
  /** The app ID; the harness fills in the fixture's app when it is absent. */
  app?: unknown;
  /** Removed in Delivery Kit 17: the display name comes from Coordination Kit. */
  name?: unknown;
  /** Removed in Delivery Kit 17: the Git settings come from the checkout. */
  git?: unknown;
  /** `minutes` and the older `departures` are keys Delivery Kit 17 replaced with `cron`. */
  schedule?: { cron?: unknown; departures?: unknown; minutes?: unknown; timezone?: unknown };
  gate?: { image?: unknown; install?: unknown; steps?: unknown };
  /** `maxWorkers` is a removed key that check rejects as unknown. */
  resources?: { cpus?: unknown; maxWorkers?: unknown; loadLimit?: unknown; memoryMiB?: unknown };
  ci?: { requiredNames?: unknown; pollSeconds?: unknown; timeoutSeconds?: unknown };
  deploy?: { mode?: unknown; skipPattern?: unknown };
  /** Removed in Delivery Kit 17 with scheduled ticks. */
  reports?: unknown;
}

export type HostLoad = "ignore" | "real";

export interface AppOptions {
  app?: string;
  config?: AppConfig;
  /** Use native Git for remote/history operations too, instead of scripting those operations. */
  realGit?: boolean;
  /** Harness-only; see Workspace.hostLoad. */
  hostLoad?: HostLoad;
  /** Explicit fixture adoption; null leaves the production control record absent. */
  deliveryState?: "enabled" | "paused" | null;
}

function defaultConfig(): AppConfig {
  return {
    schema: 1,
    schedule: { cron: "0,20,40 * * * *" },
    gate: {
      image: "unused",
      install: "npm ci",
      steps: [
        { name: "check", run: "check" },
        { name: "lint", run: "lint" },
        { name: "test", run: "test" },
        { name: "build", run: "build" },
      ],
    },
    resources: { cpus: 4, loadLimit: 24, memoryMiB: 4096 },
    ci: { requiredNames: ["Test"] },
    deploy: { mode: "cloudflare", skipPattern: "(\\.md$|^art/|^gameplay/)" },
  };
}

export interface Control {
  sha?: string;
  base?: string;
  maxRealSleep?: number;
  git?: {
    real?: boolean;
    /** Local main HEAD for `rev-parse main` (1.0 trunk-based departures). */
    localMain?: string;
    files?: string;
    status?: string;
  };
  docker?: {
    cpus?: number;
    gateFail?: boolean;
    installFail?: boolean;
  };
  gh?: { exitCode?: number; default?: unknown[]; checks?: Record<string, unknown[]> };
  claude?: { exitCode?: number; agents?: unknown };
}

export interface CoordinationKitControl {
  version?: string;
  /** Sends left to fail with exit 1. */
  fail?: number;
  /** Recipient address to the error code its sends are refused with (exit 3). */
  refuse?: Record<string, string>;
  /** Seconds each send waits before storing its message. */
  hang?: number;
}

export interface CoordinationKitCall {
  args: string[];
  body: string | null;
  pid: number;
  /** The agent session variables the call saw. */
  session: string[];
}

export interface Call {
  tool: FakeTool;
  args: string[];
  cwd: string;
}

export class Workspace {
  readonly root: string;
  readonly home: string;
  readonly xdgState: string;
  /** The Coordination Kit root: every command runs here, with the fake Coordination Kit installed. */
  readonly coordinationRoot: string;
  readonly fakeDir: string;
  readonly fakeBin: string;
  readonly app: string;
  readonly repo: string;
  readonly configFile: string;
  /** The root runner's state: `.delivery-kit` in the Coordination Kit root. */
  readonly rootState: string;
  /** The app's bus: `apps/<id>/bus` in the root runner's state. */
  readonly state: string;
  config: AppConfig;
  /** The GitHub repository the checkout's one remote, origin, names. */
  github = "fixture/game";
  /** The bare repository Git reaches for origin, once a case attaches one. */
  private bare: string | undefined;
  /** Options every `run` and `start` gets: --notify. */
  runnerOptions: string[] = [];
  readonly realGit: boolean;
  /**
   * Harness-only fixture flag, never written to delivery-kit.json. "ignore" (the default)
   * keeps the host's real load from blocking departures; "real" applies resources.loadLimit
   * against the actual load, which cases use with loadLimit 0 to force a load block.
   */
  hostLoad: HostLoad;
  /** Extra environment for every CLI invocation (test overrides and adapter variables). */
  env: Record<string, string> = {};

  constructor(options: AppOptions = {}) {
    // Short paths keep Unix socket names under the 108-byte limit.
    this.root = realpathSync(mkdtempSync(join(tmpdir(), "dk-")));
    this.home = join(this.root, "home");
    this.xdgState = join(this.home, ".local", "state");
    this.coordinationRoot = join(this.root, "workspace");
    this.fakeDir = join(this.root, "fakes");
    this.fakeBin = join(this.fakeDir, "bin");
    this.app = options.app ?? "fixture-game";
    this.repo = join(this.root, this.app);
    this.configFile = join(this.repo, "delivery-kit.json");
    this.rootState = join(this.coordinationRoot, ".delivery-kit");
    this.state = join(this.rootState, "apps", this.app, "bus");
    this.config = options.config ?? defaultConfig();
    this.realGit = options.realGit ?? false;
    this.hostLoad = options.hostLoad ?? "ignore";
    for (const path of [this.xdgState, this.fakeBin, this.repo, this.state])
      mkdirSync(path, { recursive: true });
    // Docker would create a missing bind source as root; consumers keep this cache in state.
    mkdirSync(join(this.state, "npm-cache"));
    this.installFakes();
    this.installCoordinationKit();
    this.listApps({ [this.app]: this.repo });
    // CI reports the default required check green unless a case scripts gh: every delivery
    // watches CI before deploying.
    const gh = { default: [{ conclusion: "success", id: 1, name: "Test", status: "completed" }] };
    this.setControl(this.realGit ? { gh, git: { real: true } } : { gh });
    if (options.deliveryState !== null)
      this.adoptDeliveryControl(options.deliveryState ?? "enabled");
    this.initRealGit();
    writeJson(join(this.fakeDir, "identity.json"), { sha: SHA, tree: FIXTURE_TREE });
  }

  private installFakes(): void {
    const script = join(HERE, "fake-tool.mjs");
    for (const tool of FAKE_TOOLS) {
      if (tool === "git" && this.realGit) continue;
      const path = join(this.fakeBin, tool);
      writeFileSync(path, `#!/bin/sh\nexec '${process.execPath}' '${script}' ${tool} "$@"\n`);
      chmodSync(path, 0o755);
    }
  }

  /** Seed this fixture's approved control state without changing production defaults. */
  adoptDeliveryControl(state: "enabled" | "paused"): void {
    const updatedAt = "2026-11-09T20:00:00.000Z";
    this.write(
      "delivery-control.json",
      JSON.stringify({
        schema: 1,
        revision: 1,
        desired: {
          state,
          reason: "fixture adoption",
          requester: null,
          updatedAt,
          revision: 1,
        },
        observed: null,
        activities: {},
      }),
    );
  }

  setControl(control: Control): void {
    writeJson(join(this.fakeDir, "control.json"), control);
  }

  updateControl(change: (control: Control) => void): void {
    const control = this.control();
    change(control);
    this.setControl(control);
    // Keep an existing clock's sleep cap in step with the control value.
    if (existsSync(this.clockFile)) {
      const clock = JSON.parse(readFileSync(this.clockFile, "utf8")) as Record<string, unknown>;
      delete clock.maxRealSleep;
      writeJson(this.clockFile, { ...clock, ...this.realSleepCap() });
    }
  }

  control(): Control {
    return JSON.parse(readFileSync(join(this.fakeDir, "control.json"), "utf8"));
  }

  /** The fake remote's main head; pushes write it. */
  get remoteHead(): string {
    const path = join(this.fakeDir, "remote-head");
    return existsSync(path) ? readFileSync(path, "utf8").trim() : (this.control().base ?? BASE);
  }

  set remoteHead(value: string) {
    writeFileSync(join(this.fakeDir, "remote-head"), value);
  }

  calls(tool?: FakeTool): Call[] {
    const path = join(this.fakeDir, "calls.jsonl");
    if (!existsSync(path)) return [];
    const rows = readFileSync(path, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Call);
    return tool ? rows.filter((row) => row.tool === tool) : rows;
  }

  /** Every call except the read-only lookups of the checkout's Git settings. */
  effects(): Call[] {
    return this.calls().filter((call) => {
      if (call.tool !== "git") return true;
      const at = call.args[0] === "-C" ? 2 : 0;
      const [verb, ...rest] = call.args.slice(at);
      const lookup =
        (verb === "remote" && rest.length === 0) ||
        verb === "symbolic-ref" ||
        (verb === "config" && rest[0] === "--get");
      return !lookup;
    });
  }

  /**
   * Virtual clock for `run`: virtual = epoch + offsets + wall elapsed * speed.
   * The runner reads the file through DELIVERY_KIT_TEST_CLOCK.
   */
  setClock(epoch: number, speed = 60): void {
    rmSync(join(this.fakeDir, "clock-offsets"), { force: true });
    writeJson(join(this.fakeDir, "clock.json"), {
      epoch,
      realStartMs: Date.now(),
      speed,
      ...this.realSleepCap(),
    });
  }

  /**
   * Hold the virtual clock at `epoch` until the next setClock: speed 0.001 keeps the whole second
   * unchanged for over 16 real minutes, and real sleeps of at most 50 ms let the runner see the
   * release promptly.
   */
  holdClock(epoch: number): void {
    rmSync(join(this.fakeDir, "clock-offsets"), { force: true });
    writeJson(join(this.fakeDir, "clock.json"), {
      epoch,
      realStartMs: Date.now(),
      speed: 0.001,
      maxRealSleep: 0.05,
    });
  }

  /**
   * The real-time cap on one runner sleep: control.maxRealSleep (seconds), written into
   * clock.json's optional maxRealSleep.
   */
  private realSleepCap(): { maxRealSleep?: number } {
    const cap = this.control().maxRealSleep;
    return cap !== undefined && cap > 0 ? { maxRealSleep: cap } : {};
  }

  get clockFile(): string {
    return join(this.fakeDir, "clock.json");
  }

  /** Current virtual time, as fake `date +%s` reports it. */
  virtualNow(): number {
    const clock = JSON.parse(readFileSync(this.clockFile, "utf8")) as {
      epoch: number;
      realStartMs: number;
      speed: number;
    };
    const offsetsPath = join(this.fakeDir, "clock-offsets");
    const offsets = existsSync(offsetsPath)
      ? readFileSync(offsetsPath, "utf8")
          .split("\n")
          .filter(Boolean)
          .reduce((sum, line) => sum + Number(line), 0)
      : 0;
    return Math.floor(
      clock.epoch + offsets + ((Date.now() - clock.realStartMs) * clock.speed) / 1000,
    );
  }

  advanceClock(seconds: number): void {
    appendFileSync(join(this.fakeDir, "clock-offsets"), `${seconds}\n`);
  }

  /** Base environment: scratch HOME and XDG state, fakes first on PATH. */
  baseEnv(): Record<string, string> {
    const env: Record<string, string> = {
      PATH: `${this.fakeBin}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
      HOME: this.home,
      XDG_STATE_HOME: this.xdgState,
      DK_FAKE_DIR: this.fakeDir,
      LANG: "C.UTF-8",
      GIT_AUTHOR_NAME: "Fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      GIT_CONFIG_NOSYSTEM: "1",
      TZ: "America/Toronto",
    };
    if (process.env.NODE_OPTIONS === "--no-experimental-sqlite") {
      env.NODE_OPTIONS = process.env.NODE_OPTIONS;
    }
    if (existsSync(this.clockFile)) env.DELIVERY_KIT_TEST_CLOCK = this.clockFile;
    return { ...env, ...this.env };
  }

  // Real Git helpers for cases that integrate actual history.
  private initRealGit(): void {
    this.git("init", "-q", "-b", "main");
    // Apps ignore build output, so the gate's dist/ does not change the Git fingerprint.
    writeFileSync(join(this.repo, ".gitignore"), FIXTURE_IGNORE);
    this.git("add", "--", ".gitignore");
    execFileSync("/usr/bin/git", ["-C", this.repo, "commit", "--no-verify", "-qm", "fixture"], {
      env: {
        ...this.baseEnv(),
        GIT_AUTHOR_DATE: "1700000000 +0000",
        GIT_COMMITTER_DATE: "1700000000 +0000",
      },
    });
    if (this.git("rev-parse", "HEAD") !== SHA) throw new Error("fixture commit identity differs");
    // Delivery Kit derives the remote, branch and GitHub repository from the checkout.
    this.git("remote", "add", "origin", this.githubUrl);
    this.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  }

  private get githubUrl(): string {
    return `https://github.com/${this.github}.git`;
  }

  /** Point origin at another GitHub repository. */
  setGithub(slug: string): void {
    this.github = slug;
    this.git("remote", "set-url", "origin", this.githubUrl);
    if (this.bare !== undefined) this.git("config", `url.${this.bare}.insteadOf`, this.githubUrl);
  }

  /**
   * Make Git reach origin at the bare repository `bare`, while origin keeps naming its GitHub
   * repository.
   */
  reachOriginAt(bare: string): void {
    this.bare = bare;
    this.git("config", `url.${bare}.insteadOf`, this.githubUrl);
  }

  git(...args: string[]): string {
    return execFileSync("/usr/bin/git", ["-C", this.repo, ...args], {
      env: this.baseEnv(),
      encoding: "utf8",
    }).trim();
  }

  commit(message: string, files: Record<string, string> = {}): string {
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(dirname(join(this.repo, name)), { recursive: true });
      writeFileSync(join(this.repo, name), content);
      this.git("add", "--", name);
    }
    this.git(
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "--no-verify",
      "--allow-empty",
      "-qm",
      message,
    );
    return this.git("rev-parse", "HEAD");
  }

  // State helpers. Paths are relative to the app's bus state directory.
  path(...parts: string[]): string {
    return join(this.state, ...parts);
  }

  read(...parts: string[]): string {
    return readFileSync(this.path(...parts), "utf8");
  }

  readJson<T = Record<string, unknown>>(...parts: string[]): T {
    return JSON.parse(this.read(...parts)) as T;
  }

  exists(...parts: string[]): boolean {
    return existsSync(this.path(...parts));
  }

  write(name: string, content: string): void {
    mkdirSync(dirname(this.path(name)), { recursive: true });
    writeFileSync(this.path(name), content);
  }

  list(...parts: string[]): string[] {
    const path = this.path(...parts);
    return existsSync(path) ? readdirSync(path).sort() : [];
  }

  inode(...parts: string[]): number {
    return statSync(this.path(...parts)).ino;
  }

  /** The events runner.log records, oldest first, whether or not they were sent. */
  events(): Array<Record<string, unknown>> {
    if (!this.exists("runner.log")) return [];
    return this.read("runner.log")
      .split("\n")
      .flatMap((line) => {
        const body = /^bus: event (?:not sent: )?(\{.*\})$/u.exec(line)?.[1];
        return body === undefined ? [] : [JSON.parse(body) as Record<string, unknown>];
      });
  }

  /**
   * Install the fake Coordination Kit CLI at the coordination root's node_modules path, with its
   * control (`version`, `fail`, `hang`, `refuse`) and, unless `config` is false,
   * `coordination-kit.json`. Every fixture starts with one installed.
   */
  installCoordinationKit(control: CoordinationKitControl = {}, config = true): void {
    const pkg = join(this.coordinationRoot, "node_modules", "@andornaut", "coordination-kit");
    writeJson(join(pkg, "package.json"), {
      name: "@andornaut/coordination-kit",
      type: "module",
      version: control.version ?? "20.3.0",
    });
    mkdirSync(join(pkg, "dist"), { recursive: true });
    writeFileSync(
      join(pkg, "dist", "cli.js"),
      `import ${JSON.stringify(join(HERE, "fake-coordination-kit.mjs"))};\n`,
    );
    rmSync(join(this.coordinationRoot, "coordination-kit.json"), { force: true });
    if (config) writeJson(join(this.coordinationRoot, "coordination-kit.json"), { schema: 2 });
    this.coordinationKit(control);
  }

  /**
   * The apps `role list` reports: app ID to checkout path, or null for an app without one, with
   * each app's display name from `names`, the app ID by default.
   */
  listApps(apps: Record<string, string | null>, names: Record<string, string> = {}): void {
    writeJson(join(this.fakeDir, "coordination-kit-apps.json"), apps);
    writeJson(join(this.fakeDir, "coordination-kit-names.json"), names);
  }

  /** Pass each address to every later `run` and `start` as `--notify`. */
  notify(addresses: string[]): void {
    for (const address of addresses) this.runnerOptions.push("--notify", address);
  }

  /** Replace the fake Coordination Kit's control. */
  coordinationKit(control: CoordinationKitControl): void {
    writeJson(join(this.fakeDir, "coordination-kit.json"), control);
  }

  /** Every fake Coordination Kit invocation, oldest first. */
  coordinationKitCalls(): CoordinationKitCall[] {
    const path = join(this.fakeDir, "coordination-kit-calls.jsonl");
    if (!existsSync(path)) return [];
    return readFileSync(path, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as CoordinationKitCall);
  }

  /** The messages the fake Coordination Kit stored, by key. */
  coordinationKitStore(): Record<string, { from: string; to: string }> {
    const path = join(this.fakeDir, "coordination-kit-store.json");
    return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  }

  cleanup(): void {
    rmSync(this.root, { recursive: true, force: true });
  }
}

/** Make `path` a Git checkout whose one remote, origin, names the GitHub repository `slug`. */
export function githubCheckout(path: string, slug: string): void {
  const git = (...args: string[]) => execFileSync("/usr/bin/git", ["-C", path, ...args]);
  mkdirSync(path, { recursive: true });
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", `https://github.com/${slug}.git`);
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
}

export function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
}
