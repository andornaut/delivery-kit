import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { expect } from "vitest";

import { cli, execute, impl, startRunner } from "../lib/adapter.ts";
import { contract, EXIT_INVALID, suite, workspaces } from "../lib/cases.ts";
import { admissionRef, commitWorkflow, serveDeployment } from "../lib/protected-delivery.ts";
import { iso } from "../lib/review.ts";
import { at } from "../lib/time.ts";
import { COORDINATOR_CLI, KIT_ROOT, type Workspace, writeJson } from "../lib/workspace.ts";

const CLAUDE_OPERATOR = "00000000-0000-4000-8000-000000000101";
const CODEX_OPERATOR = "00000000-0000-4000-8000-000000000202";
const REVIEWER = "00000000-0000-4000-8000-000000000203";
const OPERATE = "delivery:operate";
const REVIEW = "review:deliver";
const INGEST = "events:ingest";
const RUNNER_GRANTS = [OPERATE, REVIEW, INGEST];

function selectCoordinationAdapter(ws: Workspace): void {
  ws.installReleasedCoordinatorCli("coordination-kit-app-fixture");
  const directory = "node_modules/@andornaut/delivery-kit";
  const adapter = "adapters/coordination-kit.mjs";
  const target = join(ws.coordinator, directory, adapter);
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(join(KIT_ROOT, adapter), target);
  writeJson(join(ws.coordinator, "delivery-adapter.json"), {
    path: `${directory}/${adapter}`,
    schema: 1,
  });
}

function invokeCoordinationAdapter(ws: Workspace, args: string[]) {
  const adapter = join(
    ws.coordinator,
    "node_modules/@andornaut/delivery-kit/adapters/coordination-kit.mjs",
  );
  return execute({
    argv: [process.execPath, adapter, "--root", ws.coordinator, ...args],
    cwd: ws.coordinator,
    env: ws.baseEnv(),
  });
}

function grant(ws: Workspace, role: string, permissions: string[]) {
  return { [role]: { apps: { [ws.game]: permissions }, workspace: [] } };
}

function configure(ws: Workspace, name: string, recipient: string, departures: string[]): void {
  ws.config.git = { main: "main", remote: "origin", github: `fixture/${ws.game}` };
  ws.config.schedule = { departures, timezone: "UTC" };
  ws.config.deploy = { mode: "none" };
  ws.config.reports = { project: name, recipient, scheduledTicks: true };
}

function control(requester: string): string[] {
  return [
    "control",
    "--state",
    "enabled",
    "--reason",
    "fixture delivery",
    "--requester",
    requester,
  ];
}

async function enable(ws: Workspace, requester: string, includeRequester = true): Promise<void> {
  const words = control(requester);
  const result = await cli(ws, includeRequester ? words : words.slice(0, -2));
  expect(result.code, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ requester, state: "enabled" });
}

function pushes(ws: Workspace) {
  return ws.calls("git").filter((call) => call.args.includes("push"));
}

function expectDelivery(ws: Workspace, head: string, deployed: boolean): void {
  expect(
    pushes(ws).map((call) => call.args.filter((arg) => arg.startsWith(`${head}:refs/`))),
  ).toEqual([[`${head}:refs/heads/main`, ...(deployed ? [`${head}:${admissionRef(head)}`] : [])]]);
  const deployEvent = deployed ? "deploy_success" : "deploy_disabled";
  const outcomes = ws
    .events()
    .filter((event) =>
      ["gate_passed", "push", "ci_success", deployEvent].includes(String(event.type)),
    )
    .map((event) => [event.appId, event.sha, event.type]);
  const types = deployed
    ? ["gate_passed", "push", "ci_success", deployEvent]
    : ["gate_passed", "push", deployEvent, "ci_success"];
  expect(outcomes).toEqual(types.map((type) => [ws.game, head, type]));
}

suite("standalone delivery with configured roles", () => {
  const workspace = workspaces();

  contract.each(["legacy", "apps"] as const)(
    "one arbitrary operator enables delivery at the configured slot with %s layout",
    async (layout) => {
      const appMode = layout === "apps";
      const operator = appMode ? "publisher" : "catalog/publisher";
      const ws = workspace({
        deliveryState: null,
        game: "catalog",
        layout: appMode ? layout : undefined,
        name: "Catalog",
        roles: [operator],
        sharedRoles: [],
      });
      configure(ws, "Catalog", operator, ["17"]);
      ws.config.deploy = { mode: "cloudflare" };
      const head = commitWorkflow(ws);
      serveDeployment(ws, head);
      ws.writeRegistry({
        ...ws.registry(),
        operations: { [ws.game]: { busOwner: operator } },
        roles: { [operator]: { conversations: { claude: CLAUDE_OPERATOR } } },
      });
      if (appMode) {
        ws.env.CLAUDE_CODE_SESSION_ID = CLAUDE_OPERATOR;
        ws.updateCoordinatorConfig({
          wakeMinutes: [17],
        });
        selectCoordinationAdapter(ws);
        ws.env.NODE_OPTIONS = [
          ws.baseEnv().NODE_OPTIONS,
          `--import=${new URL("../lib/trace-coordination-kit.mjs", import.meta.url).href}`,
        ]
          .filter(Boolean)
          .join(" ");
        ws.env.DK_TRACE_COORDINATOR_CLI = join(ws.coordinator, COORDINATOR_CLI);
      }
      const check = await execute(impl.checkConfig(ws));
      expect(check.code, check.stderr).toBe(0);
      await enable(ws, operator, !appMode);

      ws.holdClock(at(16, 59));
      const runner = startRunner(ws);
      try {
        await runner.armed();
        expect(pushes(ws)).toEqual([]);
        ws.advanceClock(2);
        await runner.until(() => ws.events().some((event) => event.type === "deploy_success"));
        if (appMode) {
          const review = `bus: scheduled review ${at(17)}`;
          await runner.until(() => runner.output().stdout.includes(review));
          expect(runner.output().stdout).toContain("inside >=18.0.0 <19.0.0");
          expect(runner.output().stdout).toContain(`${review}: skipped nothing-due`);
          await runner.until(() => ws.events().some((event) => event.type === "scheduled-status"));
          await runner.until(
            () =>
              runner.output().stderr.includes("event ingest failed") ||
              (ws.exists("events.cursor") &&
                ws.readJson("events.cursor").offset === Buffer.byteLength(ws.read("events.jsonl"))),
          );
          expect(runner.output().stderr).not.toContain("event ingest failed");
          expect(ws.exists("events.quarantine.jsonl")).toBe(false);
        }
      } finally {
        await runner.stop();
      }
      expect(ws.events().filter((event) => event.type === "scheduled-status")).toMatchObject([
        { appId: ws.game, key: String(at(17)) },
      ]);
      expectDelivery(ws, head, true);
      if (appMode) {
        const child = join(ws.coordinator, COORDINATOR_CLI);
        const distSha256 = createHash("sha256").update(readFileSync(child)).digest("hex");
        const { version } = JSON.parse(
          readFileSync(join(dirname(dirname(child)), "package.json"), "utf8"),
        ) as { version: string };
        const slot = iso(at(17));
        const reviewArgs = ["review", "deliver", "--app", ws.game, "--slot", slot];
        const ingestArgs = ["events", "ingest", "--app", ws.game];
        const calls = ws.coordinatorCalls().map((call) => call.args);
        expect(calls).toContainEqual(["--version", "--json"]);
        expect(calls.filter((args) => args[0] === "review")).toEqual([reviewArgs]);
        expect(calls).toContainEqual(ingestArgs);
        expect(calls.flat()).not.toContain("--game");
        expect(ws.readJson("seam.json")).toMatchObject({ distSha256, version });

        ws.updateCoordinatorConfig({ wakeMinutes: [] });
        const cursor = ws.readJson("events.cursor");
        expect(cursor.offset).toBe(Buffer.byteLength(ws.read("events.jsonl")));
        const invokeChild = (args: string[]) =>
          execute({
            argv: [process.execPath, child, "--root", ws.coordinator, ...args],
            cwd: ws.coordinator,
            env: ws.baseEnv(),
          });
        const invokeAdapter = (args: string[]) => invokeCoordinationAdapter(ws, args);
        for (const invoke of [invokeChild, invokeAdapter]) {
          const identity = await invoke(["--version", "--json"]);
          expect(identity.code, identity.stderr).toBe(0);
          expect(JSON.parse(identity.stdout)).toEqual({ distSha256, schema: 1, version });
          const review = await invoke(reviewArgs);
          expect(review.code, review.stderr).toBe(0);
          expect(JSON.parse(review.stdout)).toMatchObject({
            appId: ws.game,
            cli: { distSha256, version },
            kind: "review-deliver",
            schema: 1,
            slot,
          });
          const replay = await invoke(ingestArgs);
          expect(replay.code, replay.stderr).toBe(0);
          expect(JSON.parse(replay.stdout)).toMatchObject({
            appId: ws.game,
            cli: { distSha256, version },
            ingested: 0,
            kind: "events-ingest",
            reason: "no-events",
            schema: 1,
            status: "skipped",
          });
          const failure = await invoke(["events", "ingest", "--app", "unknown-app"]);
          expect(failure.code).not.toBe(0);
          expect(failure.stdout).toBe("");
          expect(ws.readJson("events.cursor")).toEqual(cursor);
          expect(ws.exists("events.quarantine.jsonl")).toBe(false);
        }
        for (const args of [
          [...ingestArgs, "--native-id", CLAUDE_OPERATOR],
          ["msg", "done", ws.game],
        ]) {
          const refused = await invokeAdapter(args);
          expect(refused.code).toBe(1);
          expect(refused.stdout).toBe("");
          expect(refused.stderr).toContain("unsupported adapter command");
        }
        const projected = await invokeAdapter(["workspace", "--json"]);
        expect(projected.code, projected.stderr).toBe(0);
        expect(JSON.parse(projected.stdout)).toMatchObject({
          apps: { [ws.game]: { busDir: ws.state, repo: ws.repo } },
          wakeMinutes: [],
        });
      }
    },
  );

  contract(
    "app-scoped operators and identical request IDs retain distinct delivery state",
    async () => {
      const catalog = workspace({
        deliveryState: null,
        game: "catalog",
        layout: "migrated-apps",
        name: "Catalog",
        roles: ["catalog/publisher"],
        sharedRoles: [],
      });
      const ledger = workspace({
        alongside: catalog,
        deliveryState: null,
        game: "ledger",
        name: "Ledger",
        roles: ["ledger/releaser", "ledger/reviewer"],
      });
      const publisher = "catalog/publisher";
      const releaser = "ledger/releaser";
      configure(catalog, "Catalog", publisher, ["42"]);
      configure(ledger, "Ledger", "ledger/reviewer", ["53"]);
      catalog.writeRegistry({
        ...catalog.registry(),
        operations: {
          catalog: { busOwner: publisher },
          ledger: { busOwner: releaser },
        },
        roles: {
          [publisher]: { conversations: { claude: CLAUDE_OPERATOR } },
          [releaser]: { conversations: { codex: CODEX_OPERATOR }, harness: "codex" },
          "ledger/reviewer": { conversations: { claude: REVIEWER } },
        },
      });
      catalog.updateCoordinatorConfig({
        permissions: {
          ...grant(catalog, publisher, RUNNER_GRANTS),
          ...grant(ledger, releaser, [OPERATE]),
        },
      });
      catalog.env.CLAUDE_CODE_SESSION_ID = CLAUDE_OPERATOR;
      ledger.env.CODEX_THREAD_ID = CODEX_OPERATOR;
      catalog.installReleasedCoordinatorCli();
      await enable(catalog, publisher);
      await enable(ledger, releaser);
      const check = await execute(impl.bare(catalog, ["check-config"]));
      expect(check.code, check.stderr).toBe(0);
      expect(check.stdout).toContain("catalog, ledger");

      const id = "manual-release";
      const pending = { head: catalog.git("rev-parse", "main"), id, state: "pending" };
      const receipt = ["requests", `${id}.json`];
      for (const ws of [catalog, ledger]) {
        const capture = await execute(impl.request(ws, id));
        expect(capture.code, capture.stderr).toBe(0);
        expect(JSON.parse(capture.stdout)).toEqual(pending);
        expect(ws.readJson(...receipt)).toEqual(pending);
        expect(pushes(ws)).toEqual([]);
      }
      catalog.holdClock(at(17));
      const runner = startRunner(catalog);
      try {
        await runner.until(
          () =>
            catalog.readJson(...receipt).state === "finished" &&
            catalog.events().some((event) => event.type === "ci_success"),
        );
      } finally {
        await runner.stop();
      }
      expect(catalog.readJson(...receipt)).toMatchObject({
        departure_exit: 0,
        head: pending.head,
        id,
        state: "finished",
      });
      expect(catalog.events().filter((event) => event.type === "attempt")).toMatchObject([
        { appId: catalog.game, key: `request-${id}` },
      ]);
      expect(catalog.events().some((event) => event.type === "scheduled-status")).toBe(false);
      expectDelivery(catalog, pending.head, false);
      expect(ledger.readJson(...receipt)).toEqual(pending);
      expect(ledger.events()).toEqual([]);
      expect(pushes(ledger)).toEqual([]);
    },
  );
});

suite("trusted app delivery", () => {
  const workspace = workspaces();

  function app(phase?: "held" | "source-held"): Workspace {
    const ws = workspace({
      deliveryState: null,
      game: "catalog",
      layout: "apps",
      roles: ["publisher"],
      sharedRoles: [],
    });
    selectCoordinationAdapter(ws);
    configure(ws, "Fixture", "publisher", ["17"]);
    ws.writeRegistry({
      ...ws.registry(),
      operations: { catalog: { busOwner: "publisher" } },
      roles: {
        publisher: { conversations: { claude: CLAUDE_OPERATOR }, ...(phase ? { phase } : {}) },
      },
    });
    return ws;
  }

  contract(
    "uses the configured default and explicit requester without native caller proof",
    async () => {
      const ws = app();
      await enable(ws, "publisher", false);
      ws.env.CODEX_THREAD_ID = CODEX_OPERATOR;
      await enable(ws, "maintenance");
      const request = await cli(ws, ["request", "--id", "trusted-request"]);
      expect(request.code, request.stderr).toBe(0);
      expect(JSON.parse(request.stdout)).toMatchObject({ id: "trusted-request", state: "pending" });
    },
  );

  contract(
    "projects the configured canonical bus path and validates report role bindings",
    async () => {
      const ws = workspace({
        deliveryState: null,
        layout: "migrated-apps",
        roles: ["publisher", "reviewer"],
        sharedRoles: [],
      });
      selectCoordinationAdapter(ws);
      configure(ws, "Fixture", "publisher", ["17"]);
      const registry = {
        ...ws.registry(),
        roles: {
          publisher: { conversations: { claude: CLAUDE_OPERATOR } },
          reviewer: { conversations: { claude: REVIEWER } },
        },
      };
      ws.writeRegistry(registry);
      const projected = await invokeCoordinationAdapter(ws, ["workspace", "--json"]);
      expect(projected.code, projected.stderr).toBe(0);
      expect(JSON.parse(projected.stdout)).toMatchObject({
        apps: { [ws.game]: { busDir: ws.state, configFile: ws.configFile, repo: ws.repo } },
      });

      const checkReports = async (recipient: string) => {
        writeJson(ws.configFile, {
          ...ws.config,
          reports: { ...ws.config.reports, recipient, workerParents: ["reviewer"] },
        });
        const result = await invokeCoordinationAdapter(ws, ["check-config", "--app", ws.game]);
        expect(result.code, result.stderr).toBe(0);
        return (JSON.parse(result.stdout) as { problems: string[] }).problems;
      };
      expect(await checkReports("publisher")).toEqual([]);
      expect(await checkReports("unknown")).toEqual([expect.stringContaining("unknown")]);
      ws.writeRegistry({
        ...registry,
        roles: { ...registry.roles, reviewer: { conversations: {} } },
      });
      expect(await checkReports("publisher")).toEqual([
        expect.stringMatching(/workerParents\/0.*canonical conversation UUID/),
      ]);
    },
  );

  contract("refuses the retired bus path before forwarding an ingest", async () => {
    const ws = app();
    ws.updateCoordinatorConfig({ appStateDir: "games" });
    for (const args of [
      ["workspace", "--json"],
      ["events", "ingest", "--app", ws.game],
    ]) {
      const result = await invokeCoordinationAdapter(ws, args);
      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("canonical apps state directory");
    }
  });

  contract.each(["malformed file", "dangling symlink"] as const)(
    "refuses a retired admission pin that is a %s before dispatch",
    async (kind) => {
      const ws = app();
      const pin = join(ws.coordinator, ".coordination-kit", "delivery-kit-admission.json");
      mkdirSync(dirname(pin), { recursive: true });
      if (kind === "malformed file") {
        writeFileSync(pin, "{");
      } else {
        symlinkSync("missing-admission-pin", pin);
      }
      const before = ws.list();
      const result = await cli(ws, control("publisher"));
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("Selected Delivery Kit admission pin remains");
      const adapter = join(
        ws.coordinator,
        "node_modules/@andornaut/delivery-kit/adapters/coordination-kit.mjs",
      );
      for (const args of [["workspace"], ["--version", "--json"]]) {
        const direct = await execute({
          argv: [process.execPath, adapter, "--root", ws.coordinator, ...args],
          cwd: ws.coordinator,
          env: ws.baseEnv(),
        });
        expect(direct.code).not.toBe(0);
        expect(direct.stderr).toContain("Selected Delivery Kit admission pin remains");
      }
      expect(ws.list()).toEqual(before);
      expect(ws.events()).toEqual([]);
    },
  );

  contract("validates the same-root standalone project before dispatch", async () => {
    const ws = app();
    const id = ws.game;
    writeJson(join(ws.coordinator, "coordination-kit.json"), {
      schema: 1,
      project: { id, roles: ["publisher"] },
      review: "off",
    });
    writeJson(join(ws.coordinator, "delivery-kit.json"), {
      ...ws.config,
      ci: { ...ws.config.ci, pollSeconds: 1, timeoutSeconds: 30 },
      reports: { ...ws.config.reports, project: id, workerParents: [] },
    });
    const busDir = join(ws.coordinator, ".coordination-kit", "apps", id, "bus");
    const appProjection = {
      name: id,
      repo: ws.coordinator,
      configFile: join(ws.coordinator, "delivery-kit.json"),
      busDir,
    };
    const selector = "projection-adapter.mjs";
    writeJson(join(ws.coordinator, "delivery-adapter.json"), { schema: 1, path: selector });
    const configureProjection = (apps: object, wakeMinutes: number[]) => {
      writeFileSync(
        join(ws.coordinator, selector),
        "const reply = process.argv[4] === 'workspace' ? " +
          JSON.stringify({ schema: 1, apps, timezone: "UTC", wakeMinutes }) +
          " : " +
          JSON.stringify({ schema: 1, appId: id, problems: [] }) +
          "; console.log(JSON.stringify(reply));",
      );
    };
    configureProjection({ [id]: appProjection }, []);
    const check = await cli(ws, ["check-config"]);
    expect(check.code, check.stderr).toBe(0);
    for (const [apps, wakeMinutes] of [
      [{ other: appProjection }, []],
      [{ [id]: { ...appProjection, busDir: ws.state } }, []],
      [{ [id]: appProjection }, [30]],
    ] as const) {
      configureProjection(apps, [...wakeMinutes]);
      const refused = await cli(ws, ["check-config"]);
      expect(refused.code).not.toBe(0);
      expect(refused.stderr).toContain(
        "adapter paths or identity differ from the standalone project",
      );
    }
  });

  contract.each(["held", "source-held"] as const)("preserves the %s owner state", async (phase) => {
    const ws = app(phase);
    const before = ws.list();
    for (const words of [
      control("publisher"),
      ["request", "--id", "blocked"],
      ["runner", "start"],
    ]) {
      const result = await cli(ws, words);
      expect(result.code, result.stderr).toBe(EXIT_INVALID);
      expect(result.stderr).toContain("authorize failed");
    }
    expect(ws.list()).toEqual(before);
    expect(ws.events()).toEqual([]);
  });
});
