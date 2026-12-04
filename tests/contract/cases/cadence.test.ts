// Wall-clock review cadence, independent of release ticks. The seam is the fake coordination-kit CLI
// at the coordinator root: the runner spawns `review deliver` for due slots and retries exact
// slots deferred by compaction. Route resolution, briefs and native delivery are coordination-kit's
// contract.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { expect } from "vitest";

import { cli, execute, impl, type Runner, startRunner, startRunnerAt } from "../lib/adapter.ts";
import { CASE_TIMEOUT_MS, contract, suite, workspaces } from "../lib/cases.ts";
import { iso, occurrences, reviewCalls, tick, virtualNow } from "../lib/review.ts";
import { at } from "../lib/time.ts";
import { COORDINATOR_CLI, KIT_ROOT, type Workspace } from "../lib/workspace.ts";

const RECIPIENT = "00000000-0000-4000-8000-000000000002";
const RECIPIENT_ROLE = "game-coordinator";
const RANGE = ">=3.0.0 <11.0.0";
/** The released coordinator CLI installed from this checkout's locked bundle pin. */
const RELEASED_MAJOR = (() => {
  try {
    const manifest = join(
      KIT_ROOT,
      "node_modules",
      "@andornaut",
      "coordination-kit",
      "package.json",
    );
    const { version } = JSON.parse(readFileSync(manifest, "utf8")) as { version: string };
    const match = /^(0|[1-9]\d*)\.\d+\.\d+$/u.exec(version);
    return match === null ? undefined : Number(match[1]);
  } catch {
    return undefined;
  }
})();
const RELEASED_IN_RANGE =
  RELEASED_MAJOR !== undefined && RELEASED_MAJOR >= 3 && RELEASED_MAJOR < 11;

/** A game with the observer at minutes 20 and 50 and departures at 00 and 10. */
function cadenceGame(
  ws: Workspace,
  review: Record<string, unknown> = { status: "delivered" },
): void {
  ws.writeRegistry({
    schema: 1,
    revision: 1,
    harness: "claude",
    roles: { [RECIPIENT_ROLE]: { conversations: { claude: RECIPIENT } } },
  });
  ws.config.git = { main: "main", remote: "origin", github: "" };
  ws.config.schedule = { departures: ["00", "10"], timezone: "America/Toronto" };
  ws.config.deploy = { mode: "none", skipPattern: "" };
  ws.config.reports = { project: "Fixture", recipient: RECIPIENT_ROLE, scheduledTicks: true };
  ws.scriptCoordinator({ review });
}

function pushes(ws: Workspace): number {
  return ws.calls("git").filter((call) => call.args.includes("push")).length;
}

const RESERVED = { detail: "journal reserved", reason: "compaction-reserved", status: "deferred" };

function ingestCalls(ws: Workspace): number {
  return ws.coordinatorCalls().filter((call) => call.args[0] === "events").length;
}

/** Step the held clock and wait for the ingest request that follows the pass's reviews. */
async function reviewPass(ws: Workspace, runner: Runner, seconds = 60): Promise<string[]> {
  const beforeIngest = ingestCalls(ws);
  const beforeReview = reviewCalls(ws).length;
  ws.advanceClock(seconds);
  await runner.until(() => ingestCalls(ws) > beforeIngest);
  expect(ingestCalls(ws)).toBe(beforeIngest + 1);
  return reviewCalls(ws).slice(beforeReview);
}

suite("review cadence", () => {
  const workspace = workspaces();

  contract(
    "only current wall minutes dispatch, missed startup slots are skipped and releases report separately",
    async () => {
      const ws = workspace();
      cadenceGame(ws);
      // Started after :20 has begun: that slot is not replayed.
      const late = await tick(ws, at(20), { lead: -30, settle: 120 });
      expect(late.review).toEqual([]);
      expect(reviewCalls(ws)).toEqual([]);
      const slots: number[] = [];
      for (const slot of [at(20), at(50)]) {
        const result = await tick(ws, slot);
        slots.push(...result.review.map((row) => row.slot));
      }
      expect(slots).toEqual([at(20), at(50)]);
      expect(reviewCalls(ws)).toEqual([iso(at(20)), iso(at(50))]);
      // Release ticks at the departure minutes report through the event log.
      const runner = await startRunnerAt(ws, at(-1, 50));
      try {
        // Wait for both release reports, not a fixed span of virtual time: a slow host may
        // still be writing the second one when the clock passes the window.
        await runner.until(
          () =>
            virtualNow(ws) > at(11, 30) &&
            ws.events().filter((event) => event.type === "scheduled-status").length >= 2,
        );
      } finally {
        await runner.stop();
      }
      const reports = ws.events().filter((event) => event.type === "scheduled-status");
      expect(reports.map((event) => event.key)).toEqual([String(at(0)), String(at(10))]);
      expect(runner.output().stdout).toContain("bus: scheduled 00 10 (America/Toronto)");
    },
    CASE_TIMEOUT_MS,
  );

  contract("compaction retries exact slots on later passes after any fresh due slot", async () => {
    const ws = workspace();
    cadenceGame(ws);
    ws.updateCoordinatorConfig({ wakeMinutes: [19, 20, 21] });
    ws.scriptCoordinator({ review: RESERVED, ingest: { ...RESERVED, consume: false } });
    // Minute :19 is already underway at startup. Hold each subsequent minute until ingest.
    ws.holdClock(at(19, 30));
    const runner = startRunner(ws);
    try {
      await runner.armed();
      // The initial observer pass and runner.started append each request an ingest.
      await runner.until(() => ingestCalls(ws) >= 2);
      expect(reviewCalls(ws)).toEqual([]);
      expect(await reviewPass(ws, runner, 31)).toEqual([iso(at(20))]);
      expect(await reviewPass(ws, runner)).toEqual([iso(at(21)), iso(at(20))]);
      expect(ws.exists("events.cursor")).toBe(false);

      ws.scriptCoordinator({ review: { status: "delivered" } });
      // Both slots are pending. Each of the next two passes retries exactly one.
      const first = await reviewPass(ws, runner);
      const second = await reviewPass(ws, runner);
      expect(first).toHaveLength(1);
      expect(second).toHaveLength(1);
      expect([...first, ...second].sort()).toEqual([iso(at(20)), iso(at(21))]);
      expect(await reviewPass(ws, runner)).toEqual([]);
      await runner.until(
        () => ws.exists("events.cursor") && ws.readJson("events.cursor").lines === 1,
      );
      expect(ws.readJson("events.cursor").offset).toBe(Buffer.byteLength(ws.read("events.jsonl")));
      expect(ws.ingested().map((event) => event.type)).toEqual(["runner.started"]);
    } finally {
      await runner.stop();
    }
    const { stdout } = runner.output();
    for (const slot of [at(20), at(21)]) {
      expect(
        occurrences(stdout, `bus: scheduled review ${slot}: review ${iso(slot)} delivered`),
      ).toBe(1);
    }
  });

  contract.each([
    { label: "ambiguous", result: { status: "deferred", reason: "receipt-ambiguous" } },
    { label: "failed", result: { ...RESERVED, exit: 1 } },
    { label: "malformed", result: { ...RESERVED, override: { slot: "wrong slot" } } },
    { label: "non-deferred", result: { ...RESERVED, status: "skipped" } },
  ])(
    "a $label review result clears a retry and does not schedule a new one",
    async ({ result }) => {
      const ws = workspace();
      cadenceGame(ws, RESERVED);
      ws.updateCoordinatorConfig({ wakeMinutes: [20, 23] });
      ws.holdClock(at(19, 30));
      const runner = startRunner(ws);
      try {
        await runner.armed();
        await runner.until(() => ingestCalls(ws) >= 2);
        expect(await reviewPass(ws, runner, 31)).toEqual([iso(at(20))]);
        ws.scriptCoordinator({ review: result });
        expect(await reviewPass(ws, runner)).toEqual([iso(at(20))]);
        expect(await reviewPass(ws, runner)).toEqual([]);
        expect(await reviewPass(ws, runner)).toEqual([iso(at(23))]);
        expect(await reviewPass(ws, runner)).toEqual([]);
      } finally {
        await runner.stop();
      }
    },
  );

  contract.each([
    { selector: "--game", version: "3.0.0" },
    { selector: "--game", version: "7.7.9" },
    { gameAlias: true, selector: "--app", version: "7.8.0" },
    { selector: "--app", version: "9.0.0" },
    { selector: "--app", version: "10.0.0" },
  ])(
    "the legacy runner probes the coordinator root's $version CLI before using $selector",
    async ({ gameAlias, selector, version }) => {
      const ws = workspace();
      cadenceGame(ws);
      ws.scriptCoordinator({
        gameAlias,
        review: { detail: "brief r-1 sent", status: "delivered" },
        selector,
        version,
      });
      const result = await tick(ws, at(20));
      expect(result.review).toEqual([{ slot: at(20), text: "brief r-1 sent" }]);
      const calls = ws.coordinatorCalls();
      expect(calls[0]!.args).toEqual(["--version", "--json"]);
      const review = calls.find((call) => call.args[0] === "review")!;
      expect(review).toEqual({
        args: ["review", "deliver", selector, ws.game, "--slot", iso(at(20))],
        cwd: ws.coordinator,
        execPath: process.execPath,
        root: ws.coordinator,
      });
      expect(calls.map((call) => call.args)).toContainEqual([
        "events",
        "ingest",
        selector,
        ws.game,
      ]);
      const otherSelector = selector === "--app" ? "--game" : "--app";
      expect(calls.flatMap((call) => call.args)).not.toContain(otherSelector);
      const distSha256 = createHash("sha256")
        .update(readFileSync(join(ws.coordinator, COORDINATOR_CLI)))
        .digest("hex");
      expect(result.stdout).toContain(
        `bus: coordinator CLI ${version} (dist sha256 ${distSha256}), inside ${RANGE}`,
      );
      const status = await cli(ws, ["status"]);
      expect(status.code, status.stderr).toBe(0);
      const report = JSON.parse(status.stdout) as Record<string, Record<string, unknown>>;
      expect(report.coordinator_cli).toEqual({
        distSha256,
        seenAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/),
        supported: true,
        version,
      });
      // runner.json keeps recording the bundled coordination-kit.
      expect(ws.readJson("runner.json").coordinationKitVersion).toBe(
        report.coordination_kit!.bundled,
      );
    },
    CASE_TIMEOUT_MS,
  );

  contract.each(["review", "events"])(
    "the alias-free fake rejects --game for %s and responds to --app with appId",
    async (command) => {
      const ws = workspace();
      cadenceGame(ws);
      ws.scriptCoordinator({ selector: "--app", version: "9.0.0" });
      const verb = command === "review" ? "deliver" : "ingest";
      const tail = command === "review" ? ["--slot", iso(at(20))] : [];
      const run = (selector: string) =>
        execute({
          argv: [
            process.execPath,
            join(ws.coordinator, COORDINATOR_CLI),
            "--root",
            ws.coordinator,
            command,
            verb,
            selector,
            ws.game,
            ...tail,
          ],
          cwd: ws.coordinator,
          env: ws.baseEnv(),
        });
      const refused = await run("--game");
      expect(refused).toMatchObject({ code: 2, stdout: "" });
      expect(refused.stderr).toContain(`${command} ${verb} --app`);
      const accepted = await run("--app");
      expect(accepted.code, accepted.stderr).toBe(0);
      const result = JSON.parse(accepted.stdout) as Record<string, unknown>;
      expect(result).toMatchObject({ appId: ws.game, kind: `${command}-${verb}`, schema: 1 });
      expect(result).not.toHaveProperty("game");
    },
  );

  contract.each(["nonzero exit", "game-only identity"])(
    "the legacy runner gives up a modern seam invocation after %s without using --game",
    async (failure) => {
      const ws = workspace();
      cadenceGame(ws);
      const behaviour =
        failure === "nonzero exit"
          ? { exit: 2, stderr: "coordination-kit: fixture refusal\n" }
          : { override: { appId: null, game: ws.game } };
      ws.scriptCoordinator({
        ingest: { ...behaviour, consume: false },
        review: behaviour,
        selector: "--app",
        version: "9.0.0",
      });
      const result = await tick(ws, at(20), {
        done: ({ stdout }) =>
          stdout.includes(`bus: scheduled review ${at(20)} unavailable (`) &&
          stdout.includes("bus: event ingest failed:"),
      });
      expect(result.stdout).toContain(`bus: scheduled review ${at(20)} unavailable (`);
      expect(result.stdout).toContain("bus: event ingest failed:");
      expect(result.review).toEqual([]);
      const calls = ws.coordinatorCalls().map((call) => call.args);
      expect(calls.filter((args) => args[0] === "review")).toEqual([
        ["review", "deliver", "--app", ws.game, "--slot", iso(at(20))],
      ]);
      expect(calls).toContainEqual(["events", "ingest", "--app", ws.game]);
      expect(calls.flat()).not.toContain("--game");
      expect(ws.exists("events.cursor")).toBe(false);
    },
    CASE_TIMEOUT_MS,
  );

  contract.skipIf(RELEASED_MAJOR === undefined || RELEASED_MAJOR >= 3)(
    "a released coordination-kit CLI before 3.0 defers with cli-version, and the runner still starts",
    async () => {
      const ws = workspace();
      cadenceGame(ws);
      ws.installReleasedCoordinatorCli();
      const cliPath = join(ws.coordinator, COORDINATOR_CLI);
      const { version } = JSON.parse(
        readFileSync(join(dirname(dirname(cliPath)), "package.json"), "utf8"),
      ) as { version: string };
      const distSha256 = createHash("sha256").update(readFileSync(cliPath)).digest("hex");
      const deferral = `bus: review deferred: cli-version: coordinator CLI ${version} is outside ${RANGE}`;
      const result = await tick(ws, at(20), {
        done: ({ stderr }) => stderr.includes(deferral),
      });
      expect(result.stdout).toContain(
        `bus: coordinator CLI ${version} (dist sha256 ${distSha256}) is outside ${RANGE}; reviews and event delivery defer`,
      );
      expect(result.stderr).toContain(deferral);
      const status = JSON.parse((await cli(ws, ["status"])).stdout) as Record<
        string,
        Record<string, unknown>
      >;
      expect(status.coordinator_cli).toMatchObject({ distSha256, supported: false, version });
      // An out-of-range CLI is never asked to ingest, so the event log stays uningested.
      expect(ws.exists("events.cursor")).toBe(false);
    },
    CASE_TIMEOUT_MS,
  );

  contract.skipIf(!RELEASED_IN_RANGE)(
    "the released coordination-kit CLI receives the negotiated selector in the legacy workspace",
    async () => {
      const ws = workspace();
      cadenceGame(ws);
      ws.installReleasedCoordinatorCli();
      const cliPath = join(ws.coordinator, COORDINATOR_CLI);
      const { version } = JSON.parse(
        readFileSync(join(dirname(dirname(cliPath)), "package.json"), "utf8"),
      ) as { version: string };
      const distSha256 = createHash("sha256").update(readFileSync(cliPath)).digest("hex");
      const [major = 0, minor = 0] = version.split(".").map(Number);
      const modern = major >= 8 || (major === 7 && minor >= 8);
      const field = modern ? "appId" : "game";
      const selector = modern ? "--app" : "--game";
      const review = ["review", "deliver", selector, ws.game, "--slot", iso(at(20))];
      const ingest = ["events", "ingest", selector, ws.game];
      const trace = new URL("../lib/trace-coordination-kit.mjs", import.meta.url);
      ws.env.NODE_OPTIONS = [ws.baseEnv().NODE_OPTIONS, `--import=${trace.href}`]
        .filter(Boolean)
        .join(" ");
      ws.env.DK_TRACE_COORDINATOR_CLI = cliPath;
      // The real ingest writes the cursor; the log is drained once it reaches the end.
      const drained = (): boolean =>
        ws.exists("events.cursor") &&
        Number(ws.readJson("events.cursor").offset) > 0 &&
        Number(ws.readJson("events.cursor").offset) === ws.read("events.jsonl").length;
      // No route names this game, so the slot is skipped as nothing-due.
      const result = await tick(ws, at(20), {
        done: ({ stdout }) => stdout.includes(`bus: scheduled review ${at(20)}: `) && drained(),
      });
      const output = result.stdout + result.stderr;
      expect(output).toContain(
        `bus: coordinator CLI ${version} (dist sha256 ${distSha256}), inside ${RANGE}`,
      );
      // Stopping the runner may abort an ingest in flight; any other failure or deferral fails.
      expect(output).not.toMatch(
        /unavailable \(|is outside|malformed result|event ingest (deferred|failed: (?!aborted;))/,
      );
      expect(result.review).toEqual([
        { slot: at(20), text: expect.stringMatching(/^skipped nothing-due: /) },
      ]);
      const calls = ws.coordinatorCalls().map((call) => call.args);
      // The real ingest consumed every line the runner appended and quarantined none.
      expect(drained()).toBe(true);
      expect(ws.exists("events.quarantine.jsonl") ? ws.read("events.quarantine.jsonl") : "").toBe(
        "",
      );
      expect(ws.events().map((event) => event.game)).toEqual([ws.game]);
      expect(ws.events()[0]).not.toHaveProperty("appId");
      const status = JSON.parse((await cli(ws, ["status"])).stdout) as Record<
        string,
        Record<string, unknown>
      >;
      expect(status.coordinator_cli).toEqual({
        distSha256,
        seenAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/),
        supported: true,
        version,
      });
      expect(status.events!.drained).toBe(true);
      // Each seam command prints one schema 1 line on stdout, exits 0 and carries its identity.
      const seam = async (args: string[]): Promise<unknown> => {
        const run = await execute({
          argv: [process.execPath, cliPath, "--root", ws.coordinator, ...args],
          cwd: ws.coordinator,
          env: ws.baseEnv(),
        });
        expect(run.code, run.stderr).toBe(0);
        expect(run.stdout.split("\n")).toHaveLength(2);
        return JSON.parse(run.stdout);
      };
      const identity = { distSha256, version };
      // A repeated slot prints the result recorded for the runner's call.
      expect(await seam(review)).toEqual({
        [field]: ws.game,
        cli: identity,
        detail: expect.any(String),
        kind: "review-deliver",
        reason: "nothing-due",
        schema: 1,
        slot: iso(at(20)),
        status: "skipped",
      });
      expect(await seam(ingest)).toEqual({
        [field]: ws.game,
        cli: identity,
        completed: 0,
        delivered: 0,
        detail: expect.any(String),
        held: 0,
        ingested: 0,
        kind: "events-ingest",
        quarantined: 0,
        reason: "no-events",
        schema: 1,
        status: "skipped",
      });
      expect(calls[0]).toEqual(["--version", "--json"]);
      expect(calls.filter((args) => args[0] === "review")).toEqual([review]);
      expect(calls).toContainEqual(ingest);
      for (const args of calls.filter((args) => args[0] === "events")) {
        expect(args).toEqual(ingest);
      }
    },
    CASE_TIMEOUT_MS,
  );

  contract.skipIf(!RELEASED_IN_RANGE)(
    "the released coordination-kit CLI lists one COMPLETE for a gated departure with deployment disabled",
    async () => {
      const ws = workspace();
      cadenceGame(ws);
      ws.installReleasedCoordinatorCli();
      impl.offer(ws, ["bus/feature"]);
      const drained = (): boolean =>
        ws.exists("events.cursor") &&
        Number(ws.readJson("events.cursor").offset) === ws.read("events.jsonl").length;
      const runner = await startRunnerAt(ws, at(-1, 50));
      try {
        await runner.until(() => {
          const types = ws.events().map((event) => event.type);
          return types.includes("ci_success") && types.includes("deploy_disabled") && drained();
        });
      } finally {
        await runner.stop();
      }
      const sha = String(ws.events().find((event) => event.type === "push")!.key);
      const outcome = (type: string) => {
        const event = ws.events().find((row) => row.type === type);
        return [event?.kind, event?.status, event?.sha];
      };
      expect(outcome("gate_passed")).toEqual(["gate", "ok", sha]);
      expect(outcome("deploy_disabled")).toEqual(["deploy", "skipped", sha]);
      expect(ws.exists("events.quarantine.jsonl") ? ws.read("events.quarantine.jsonl") : "").toBe(
        "",
      );
      const history = await execute({
        argv: [
          process.execPath,
          join(ws.coordinator, COORDINATOR_CLI),
          "--root",
          ws.coordinator,
          "msg",
          "history",
          "--role",
          RECIPIENT_ROLE,
          "--include-body",
          "--native-id",
          RECIPIENT,
        ],
        cwd: ws.coordinator,
        env: ws.baseEnv(),
      });
      expect(history.code, history.stderr).toBe(0);
      const { events } = JSON.parse(history.stdout) as {
        events: { kind: string; detail: { body?: string; to?: string } }[];
      };
      const bodies = events
        .filter((event) => event.kind === "msg.sent" && event.detail.to === RECIPIENT_ROLE)
        .map((event) => event.detail.body)
        .filter((body) => body?.includes(`bus: COMPLETE ${sha}`));
      expect(bodies).toEqual([
        expect.stringContaining(
          `bus: COMPLETE ${sha}: gate ok, push ok, ci ok, deploy deploy_disabled (skipped)`,
        ),
      ]);
    },
    CASE_TIMEOUT_MS,
  );

  contract(
    "each typed outcome prints its runner line and a deferral also goes to stderr",
    async () => {
      const ws = workspace();
      cadenceGame(ws);
      const cases: Array<{ review: Record<string, unknown>; line?: (slot: number) => string }> = [
        {
          review: { detail: "brief r-2 sent", status: "delivered" },
          line: (slot) => `bus: scheduled review ${slot}: brief r-2 sent`,
        },
        {
          review: { detail: "turn active", reason: "recipient-busy", status: "deferred" },
          line: () => "bus: review deferred: recipient-busy: turn active",
        },
        {
          review: { detail: "a new reason", reason: "brand-new-token", status: "skipped" },
          line: () => "bus: review deferred: brand-new-token: a new reason",
        },
        {
          review: { detail: "receipt r-2", reason: "already-delivered", status: "skipped" },
          line: (slot) => `bus: scheduled review ${slot}: skipped already-delivered: receipt r-2`,
        },
        {
          review: { exit: 1 },
          line: (slot) =>
            `bus: scheduled review ${slot} unavailable (exit 1: coordination-kit: internal failure); no delivery claimed`,
        },
        {
          review: { stdout: "not json" },
          line: (slot) =>
            `bus: scheduled review ${slot} unavailable (the result is not JSON); no delivery claimed`,
        },
        {
          review: { detail: "not the route host", reason: "nothing-due", status: "skipped" },
          line: (slot) => `bus: scheduled review ${slot}: skipped nothing-due: not the route host`,
        },
      ];
      for (const [index, { line, review }] of cases.entries()) {
        const slot = at(20, 0, index);
        ws.scriptCoordinator({ review });
        const result = await tick(ws, slot, {
          done: ({ stdout }) => (line ? stdout.includes(line(slot)) : false),
        });
        const label = JSON.stringify(review);
        expect(reviewCalls(ws).at(-1), label).toBe(iso(slot));
        if (line === undefined) {
          expect(result.stdout, label).not.toMatch(/review (deferred|\d+)/);
          continue;
        }
        expect(occurrences(result.stdout, line(slot)), label).toBe(1);
        // The log replays on both streams; a deferral is also written to stderr itself.
        const deferred = line(slot).startsWith("bus: review deferred: ");
        expect(occurrences(result.stderr, line(slot)), label).toBe(deferred ? 2 : 1);
      }
    },
    CASE_TIMEOUT_MS,
  );

  contract(
    "a slow review spans the next wake minute, which is observed once and never replayed",
    async () => {
      const ws = workspace();
      cadenceGame(ws);
      ws.updateCoordinatorConfig({ wakeMinutes: [20, 21] });
      // At speed 20 a virtual minute is three real seconds; the :20 call takes about 80 virtual
      // seconds, so its pass ends inside minute :21.
      ws.scriptCoordinator({
        review: { status: "delivered" },
        reviews: { [iso(at(20))]: { delayMs: 4_000, status: "delivered" } },
      });
      const runner = await startRunnerAt(ws, at(19), 20);
      try {
        await runner.until(() => virtualNow(ws) > at(23, 30));
      } finally {
        await runner.stop();
      }
      expect(reviewCalls(ws)).toEqual([iso(at(20)), iso(at(21))]);
    },
    CASE_TIMEOUT_MS,
  );

  contract(
    "a missing coordinator CLI defers reviews and event delivery, and the runner still departs",
    async () => {
      const ws = workspace();
      cadenceGame(ws);
      ws.config.schedule = { departures: ["20"], timezone: "America/Toronto" };
      ws.updateCoordinatorConfig({ wakeMinutes: [20, 25] });
      impl.offer(ws, ["bus/feature"]);
      ws.removeCoordinatorCli();
      const missing = join(ws.coordinator, COORDINATOR_CLI);
      const deferral = `bus: review deferred: cli-unavailable: ${missing} is missing`;
      const runner = await startRunnerAt(ws, at(19));
      try {
        await runner.until(() => runner.output().stderr.includes(deferral));
        // npm ci at the root has finished: the next slot reaches the CLI again.
        ws.installCoordinatorCli();
        await runner.until(
          () =>
            pushes(ws) === 1 &&
            runner.output().stdout.includes(`bus: scheduled review ${at(25)}: `),
        );
      } finally {
        await runner.stop();
      }
      const { stdout } = runner.output();
      expect(stdout).toContain(
        `bus: coordinator CLI: ${missing} is missing; reviews and event delivery defer`,
      );
      expect(stdout).toContain(
        `bus: event ingest deferred: cli-unavailable: ${missing} is missing`,
      );
      expect(reviewCalls(ws)).toEqual([iso(at(25))]);
      expect(pushes(ws)).toBe(1);
    },
    CASE_TIMEOUT_MS,
  );

  contract.each(["2.0.1", "11.0.0"])(
    "out-of-range coordinator CLI %s defers with cli-version, and the runner still departs",
    async (version) => {
      const ws = workspace();
      cadenceGame(ws);
      ws.config.schedule = { departures: ["20"], timezone: "America/Toronto" };
      ws.scriptCoordinator({ review: { status: "delivered" }, version });
      impl.offer(ws, ["bus/feature"]);
      const deferral = `bus: review deferred: cli-version: coordinator CLI ${version} is outside ${RANGE}`;
      const result = await tick(ws, at(20), {
        done: ({ stderr }) => pushes(ws) === 1 && stderr.includes(deferral),
        // A departure under load can outlast the default settle; end on the condition.
        settle: 1_200,
      });
      expect(result.stdout).toContain(`is outside ${RANGE}; reviews and event delivery defer`);
      expect(result.stdout).toContain("bus: event ingest deferred: cli-version: ");
      // The startup probe found it out of range, so it is asked only for its version.
      expect(reviewCalls(ws)).toEqual([]);
      expect(ws.coordinatorCalls().every((call) => call.args[0] === "--version")).toBe(true);
      expect(pushes(ws)).toBe(1);
      const status = JSON.parse((await cli(ws, ["status"])).stdout) as Record<
        string,
        Record<string, unknown>
      >;
      expect(status.coordinator_cli).toMatchObject({ supported: false, version });
    },
    CASE_TIMEOUT_MS,
  );

  contract(
    "review minutes are validated at the observer without blocking or coupling to releases",
    async () => {
      const ws = workspace();
      cadenceGame(ws);
      // An empty list is valid and schedules no wake; other invalid values are rejected when the
      // configuration loads, naming /wakeMinutes.
      ws.updateCoordinatorConfig({ wakeMinutes: [] });
      const none = await tick(ws, at(20));
      expect(none.review).toEqual([]);
      expect(reviewCalls(ws)).toEqual([]);
      for (const value of [[60], ["20+1"]]) {
        ws.updateCoordinatorConfig({ wakeMinutes: value });
        ws.setClock(at(19, 30), 60);
        const result = await execute(impl.run(ws), { timeoutMs: 15_000 });
        expect(result.code, JSON.stringify(value)).not.toBe(0);
        expect(result.code, JSON.stringify(value)).not.toBeNull();
        const log = ws.exists("runner.log") ? ws.read("runner.log") : "";
        expect(result.stdout + result.stderr + log, JSON.stringify(value)).toContain(
          "/wakeMinutes",
        );
        expect(reviewCalls(ws)).toEqual([]);
      }
      ws.updateCoordinatorConfig({ wakeMinutes: [10] });
      const ten = await tick(ws, at(10));
      expect(ten.review.map((row) => row.slot)).toEqual([at(10)]);
      expect(reviewCalls(ws)).toEqual([iso(at(10))]);
    },
    CASE_TIMEOUT_MS,
  );

  contract(
    "daylight-saving fold slots keep distinct epoch identities at the same wall minute",
    async () => {
      const ws = workspace();
      cadenceGame(ws);
      const first = Date.UTC(2026, 10, 1, 5, 20) / 1000; // 01:20 EDT
      const second = Date.UTC(2026, 10, 1, 6, 20) / 1000; // 01:20 EST
      const slots: number[] = [];
      for (const slot of [first, second])
        slots.push(...(await tick(ws, slot)).review.map((row) => row.slot));
      expect(slots).toEqual([first, second]);
      expect(reviewCalls(ws)).toEqual(["2026-11-01T01:20:00-04:00", "2026-11-01T01:20:00-05:00"]);
    },
    CASE_TIMEOUT_MS,
  );
});
