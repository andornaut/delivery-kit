// Delivery workspaces configured only by delivery-workspace.json: a single app at the workspace
// root with the default state root, sibling apps under the "var" state root, pause and resume,
// app-scoped delivery receipts and the status of every app.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";

import { expect } from "vitest";

import { cli, execute, impl, startRunner } from "../lib/adapter.ts";
import { contract, suite, workspaces } from "../lib/cases.ts";
import { admissionRef, commitWorkflow, serveDeployment } from "../lib/protected-delivery.ts";
import { at } from "../lib/time.ts";
import { nodeConfig } from "../lib/node-adapter.ts";
import { KIT_ROOT, type Workspace, writeJson } from "../lib/workspace.ts";

function configure(ws: Workspace, minutes: string[]): void {
  ws.config.git = { main: "main", remote: "origin", github: `fixture/${ws.game}` };
  ws.config.schedule = { minutes, timezone: "UTC" };
  ws.config.deploy = { mode: "none" };
  ws.config.reports = { scheduledTicks: true };
}

async function enable(ws: Workspace, reason: string): Promise<void> {
  const result = await cli(ws, ["resume", "--reason", reason]);
  expect(result.code, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ reason, requester: null, state: "enabled" });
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

suite("delivery workspaces", () => {
  const workspace = workspaces();

  contract.each([
    ["the default state root", true],
    ["the var state root", false],
  ] as const)(
    "an operator resumes delivery at the configured minute with %s",
    async (_name, sameRoot) => {
      const ws = workspace({ deliveryState: null, game: "catalog", sameRoot });
      expect(ws.state).toBe(
        join(ws.workspaceRoot, sameRoot ? ".delivery-kit" : "var", "apps", "catalog", "bus"),
      );
      configure(ws, ["17"]);
      ws.config.deploy = { mode: "cloudflare" };
      const head = commitWorkflow(ws);
      serveDeployment(ws, head);
      const check = await execute(impl.check(ws));
      expect(check.code, check.stderr).toBe(0);
      const missing = await cli(ws, ["pause"]);
      expect(missing).toMatchObject({ code: 2, stdout: "" });
      expect(missing.stderr).toContain("pause requires --reason");
      await enable(ws, "publisher window");

      ws.holdClock(at(16, 59));
      const runner = startRunner(ws);
      try {
        await runner.armed();
        expect(pushes(ws)).toEqual([]);
        ws.advanceClock(2);
        await runner.until(() => ws.events().some((event) => event.type === "deploy_success"));
        await runner.until(() =>
          ws.events().some((event) => event.type === "scheduled-delivery-status"),
        );
      } finally {
        await runner.stop();
      }
      expect(
        ws.events().filter((event) => event.type === "scheduled-delivery-status"),
      ).toMatchObject([{ appId: ws.game, key: String(at(17)) }]);
      expectDelivery(ws, head, true);
    },
  );

  contract(
    "app-scoped operators and identical delivery keys retain distinct delivery state",
    async () => {
      const catalog = workspace({ deliveryState: null, game: "catalog" });
      const ledger = workspace({ alongside: catalog, deliveryState: null, game: "ledger" });
      configure(catalog, ["42"]);
      configure(ledger, ["53"]);
      await enable(catalog, "catalog release");
      await enable(ledger, "ledger release");
      const check = await execute(impl.bare(catalog, ["check"]));
      expect(check.code, check.stderr).toBe(0);
      expect(JSON.parse(check.stdout)).toEqual({
        apps: [
          { appId: "catalog", problems: [] },
          { appId: "ledger", problems: [] },
        ],
        ok: true,
        schema: 1,
      });

      const key = "manual-release:2026-12.17_a";
      const pending = { head: catalog.git("rev-parse", "main"), key, state: "pending" };
      const stem = createHash("sha256").update(key).digest("hex");
      const receipt = ["requests", `${stem}.json`];
      for (const ws of [catalog, ledger]) {
        const capture = await execute(impl.deliver(ws, key));
        expect(capture.code, capture.stderr).toBe(0);
        expect(JSON.parse(capture.stdout)).toEqual(pending);
        expect(ws.readJson(...receipt)).toEqual(pending);
        expect(await execute(impl.deliver(ws, key))).toEqual(capture);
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
        delivery_exit: 0,
        head: pending.head,
        key,
        state: "finished",
      });
      expect(catalog.events().filter((event) => event.type === "attempt")).toMatchObject([
        { appId: catalog.game, key: `request-${key}` },
      ]);
      expect(catalog.events().some((event) => event.type === "scheduled-delivery-status")).toBe(
        false,
      );
      expectDelivery(catalog, pending.head, false);
      expect(ledger.readJson(...receipt)).toEqual(pending);
      expect(ledger.events()).toEqual([]);
      expect(pushes(ledger)).toEqual([]);
      expect(
        JSON.parse(readFileSync(join(ledger.state, "delivery-control.json"), "utf8")).desired,
      ).toMatchObject({ reason: "ledger release", requester: null });
      expect(existsSync(join(catalog.workspaceRoot, ".coordination-kit"))).toBe(false);
    },
  );

  contract(
    "status lists every app of a multi-app workspace from DELIVERY_KIT_ROOT alone",
    async () => {
      const ledger = workspace({ deliveryState: null, game: "ledger" });
      const catalog = workspace({ alongside: ledger, deliveryState: null, game: "catalog" });
      for (const ws of [catalog, ledger]) writeJson(ws.configFile, nodeConfig(ws));
      const before = [catalog, ledger].map((ws) => ws.list());
      const status = (words: string[]) =>
        execute({
          argv: [process.execPath, join(KIT_ROOT, "dist", "cli.js"), "status", ...words],
          cwd: ledger.root,
          env: { ...ledger.baseEnv(), DELIVERY_KIT_ROOT: ledger.workspaceRoot },
        });
      const result = await status([]);
      expect(result.code, result.stderr).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout.endsWith("\n")).toBe(true);
      const all = JSON.parse(result.stdout) as { apps: Record<string, unknown>[] };
      expect(Object.keys(all)).toEqual(["schema", "apps"]);
      expect(all).toMatchObject({ schema: 1 });
      const apps = [catalog, ledger];
      expect(all.apps.map((entry) => entry.appId)).toEqual(apps.map((ws) => ws.game));
      for (const [index, ws] of apps.entries()) {
        const { bus, path, ...entry } = all.apps[index]!;
        expect([path, bus]).toEqual([realpathSync(ws.repo), ws.state]);
        const single = await status([ws.game]);
        expect(single.code, single.stderr).toBe(0);
        expect(entry).toEqual(JSON.parse(single.stdout));
        expect(entry).toMatchObject({
          appId: ws.game,
          identity: null,
          loop_lock_held: false,
          runner_lock_held: false,
          status: "not running",
        });
      }
      expect([catalog, ledger].map((ws) => ws.list())).toEqual(before);
      expect(ledger.calls()).toEqual([]);
    },
  );
});
