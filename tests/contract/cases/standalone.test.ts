// Delivery workspaces configured only by delivery-workspace.json: a single app at the workspace
// root with the default state root, sibling apps under the "var" state root, explicit control
// attribution, app-scoped request receipts and the app listing.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";

import { expect } from "vitest";

import { cli, execute, impl, startRunner } from "../lib/adapter.ts";
import { contract, suite, workspaces } from "../lib/cases.ts";
import { admissionRef, commitWorkflow, serveDeployment } from "../lib/protected-delivery.ts";
import { at } from "../lib/time.ts";
import { KIT_ROOT, type Workspace } from "../lib/workspace.ts";

function configure(ws: Workspace, departures: string[]): void {
  ws.config.git = { main: "main", remote: "origin", github: `fixture/${ws.game}` };
  ws.config.schedule = { departures, timezone: "UTC" };
  ws.config.deploy = { mode: "none" };
  ws.config.reports = { scheduledTicks: true };
}

function control(requester?: string): string[] {
  return [
    "control",
    "--state",
    "enabled",
    "--reason",
    "fixture delivery",
    ...(requester === undefined ? [] : ["--requester", requester]),
  ];
}

async function enable(ws: Workspace, requester: string): Promise<void> {
  const result = await cli(ws, control(requester));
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

suite("delivery workspaces", () => {
  const workspace = workspaces();

  contract.each([
    ["the default state root", true],
    ["the var state root", false],
  ] as const)(
    "an explicitly attributed operator enables delivery at the configured slot with %s",
    async (_name, sameRoot) => {
      const ws = workspace({ deliveryState: null, game: "catalog", sameRoot });
      expect(ws.state).toBe(
        join(ws.workspaceRoot, sameRoot ? ".delivery-kit" : "var", "apps", "catalog", "bus"),
      );
      configure(ws, ["17"]);
      ws.config.deploy = { mode: "cloudflare" };
      const head = commitWorkflow(ws);
      serveDeployment(ws, head);
      const check = await execute(impl.checkConfig(ws));
      expect(check.code, check.stderr).toBe(0);
      const missing = await cli(ws, control());
      expect(missing).toMatchObject({ code: 2, stdout: "" });
      expect(missing.stderr).toContain("control requires --requester");
      await enable(ws, "publisher");

      ws.holdClock(at(16, 59));
      const runner = startRunner(ws);
      try {
        await runner.armed();
        expect(pushes(ws)).toEqual([]);
        ws.advanceClock(2);
        await runner.until(() => ws.events().some((event) => event.type === "deploy_success"));
        await runner.until(() => ws.events().some((event) => event.type === "scheduled-status"));
      } finally {
        await runner.stop();
      }
      expect(ws.events().filter((event) => event.type === "scheduled-status")).toMatchObject([
        { appId: ws.game, key: String(at(17)) },
      ]);
      expectDelivery(ws, head, true);
    },
  );

  contract(
    "app-scoped operators and identical request IDs retain distinct delivery state",
    async () => {
      const catalog = workspace({ deliveryState: null, game: "catalog" });
      const ledger = workspace({ alongside: catalog, deliveryState: null, game: "ledger" });
      configure(catalog, ["42"]);
      configure(ledger, ["53"]);
      await enable(catalog, "catalog/publisher");
      await enable(ledger, "ledger/releaser");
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
      expect(
        JSON.parse(readFileSync(join(ledger.state, "delivery-control.json"), "utf8")).desired,
      ).toMatchObject({ requester: "ledger/releaser" });
      expect(existsSync(join(catalog.workspaceRoot, ".coordination-kit"))).toBe(false);
    },
  );

  contract("apps lists a multi-app workspace from DELIVERY_KIT_ROOT alone", async () => {
    const ledger = workspace({ deliveryState: null, game: "ledger" });
    const catalog = workspace({ alongside: ledger, deliveryState: null, game: "catalog" });
    const before = [catalog, ledger].map((ws) => ws.list());
    const result = await execute({
      argv: [process.execPath, join(KIT_ROOT, "dist", "cli.js"), "apps"],
      cwd: ledger.root,
      env: { ...ledger.baseEnv(), DELIVERY_KIT_ROOT: ledger.workspaceRoot },
    });
    expect(result.code, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe(
      `${JSON.stringify({
        schema: 1,
        apps: [catalog, ledger].map((ws) => ({
          id: ws.game,
          name: "Fixture",
          path: realpathSync(ws.repo),
          bus: ws.state,
        })),
      })}\n`,
    );
    expect([catalog, ledger].map((ws) => ws.list())).toEqual(before);
    expect(ledger.calls()).toEqual([]);
  });
});
