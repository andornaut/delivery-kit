import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { projectConfig } from "../testing/fixtures.ts";
import { loadProjectConfig, validateProjectConfig } from "./project-config.ts";
import { ValidationError } from "./validate.ts";

type Json = Record<string, unknown>;

const KIT_ROOT = fileURLToPath(new URL("../..", import.meta.url));

function issuesFor(mutate: (config: Json) => void): readonly string[] {
  const config = projectConfig();
  mutate(config);
  try {
    validateProjectConfig(config);
  } catch (error) {
    if (error instanceof ValidationError) {
      return error.issues;
    }
    throw error;
  }
  return [];
}

function section(config: Json, key: string): Json {
  return config[key] as Json;
}

describe("validateProjectConfig", () => {
  it("accepts the documented app configuration", () => {
    expect(validateProjectConfig(projectConfig()).gate).toEqual([
      "test -f README.md",
      "echo checked",
    ]);
  });

  it.each(["examples/delivery-kit.json", "examples/solo/delivery-kit.json"])(
    "accepts the shipped example %s",
    (path) => {
      expect(() => loadProjectConfig(join(KIT_ROOT, path))).not.toThrow();
    },
  );

  it("rejects the retired profile name even with explicit settings", () => {
    expect(issuesFor((config) => (config.profile = "games-workspace"))).toContain(
      "/profile: must be one of standard-ci",
    );
  });

  it("fills both omitted sections for the standard CI profile", () => {
    const profiled: Json = { ...projectConfig(), profile: "standard-ci" };
    delete profiled.ci;
    delete profiled.resources;
    expect(validateProjectConfig(profiled)).toMatchObject({
      ci: {
        pollSeconds: 60,
        requiredNames: ["AI attributions", "Changes", "Lint", "Test"],
        timeoutSeconds: 1800,
      },
      resources: { loadLimit: 30 },
    });
    expect(profiled).not.toHaveProperty("ci");
    expect(profiled).not.toHaveProperty("resources");
  });

  it("preserves explicit profile overrides, including a zero load limit", () => {
    const config = validateProjectConfig({
      ...projectConfig(),
      ci: { requiredNames: ["Custom"], timeoutSeconds: 240 },
      profile: "standard-ci",
      resources: { loadLimit: 0 },
    });
    expect(config.ci).toEqual({
      pollSeconds: 60,
      requiredNames: ["Custom"],
      timeoutSeconds: 240,
    });
    expect(config.resources).toEqual({ loadLimit: 0 });
  });

  it.each([
    [{ profile: "unknown" }, "/profile"],
    [{ profile: null }, "/profile"],
    [{ ci: null }, "/ci"],
    [{ resources: [] }, "/resources"],
    [{ ci: { requiredNames: [] } }, "/ci/requiredNames"],
    [{ ci: { pollSeconds: 0 } }, "/ci/pollSeconds"],
    [{ resources: { loadLimit: null } }, "/resources/loadLimit"],
    [{ resources: { maxWorkers: 4 } }, "/resources/maxWorkers"],
  ])("rejects invalid profile input %j", (override, pointer) => {
    const issues = issuesFor((config) =>
      Object.assign(config, { profile: "standard-ci", ...override }),
    );
    expect(issues.some((issue) => issue.startsWith(`${pointer}:`))).toBe(true);
  });

  it("rejects each invalid field at its JSON pointer", () => {
    const rows: [string, (c: Json) => unknown, string][] = [
      ["secret-like keys", (c: Json) => (section(c, "deploy").apiToken = "x"), "/deploy/apiToken"],
      ["inline secrets", (c: Json) => (c.gate = ["make test", "NPM_TOKEN=x npm ci"]), "/gate/1"],
      ["an empty gate", (c: Json) => (c.gate = []), "/gate"],
      ["a missing gate", (c: Json) => delete c.gate, "/gate"],
      ["an empty gate command", (c: Json) => (c.gate = ["make test", ""]), "/gate/1"],
      ["a gate command that is not a string", (c: Json) => (c.gate = [["make"]]), "/gate/0"],
      ["a multi-line gate command", (c: Json) => (c.gate = ["make\ntest"]), "/gate/0"],
      ["unknown keys", (c: Json) => (c.repo = "../game"), "/repo"],
      [
        "unknown delivery keys",
        (c: Json) => (section(c, "deploy").futureSetting = true),
        "/deploy/futureSetting",
      ],
      [
        "the removed maxWorkers key",
        (c: Json) => (section(c, "resources").maxWorkers = 4),
        "/resources/maxWorkers",
      ],
      [
        "a load limit above 30",
        (c: Json) => (section(c, "resources").loadLimit = 31),
        "/resources/loadLimit",
      ],
      [
        "an invalid cron expression",
        (c: Json) => (section(c, "schedule").cron = "60 * * * *"),
        "/schedule/cron",
      ],
      ["a missing app ID", (c: Json) => delete c.app, "/app"],
      ["an invalid app ID", (c: Json) => (c.app = "Archie"), "/app"],
      ["invalid deploy modes", (c: Json) => (section(c, "deploy").mode = "rsync"), "/deploy/mode"],
      [
        "the retired wrangler deploy mode",
        (c: Json) => (section(c, "deploy").mode = "wrangler"),
        "/deploy/mode",
      ],
      [
        "invalid skip patterns",
        (c: Json) => (section(c, "deploy").skipPattern = "("),
        "/deploy/skipPattern",
      ],
      [
        "empty required CI names",
        (c: Json) => (section(c, "ci").requiredNames = []),
        "/ci/requiredNames",
      ],
    ];
    for (const [label, mutate, pointer] of rows) {
      const issues = issuesFor(mutate);
      expect(
        issues.some((issue) => issue.startsWith(`${pointer}:`)),
        `${label}: ${issues.join("\n")}`,
      ).toBe(true);
    }
  });

  it.each(["departures", "minutes"])(
    "names schedule.cron for the removed schedule.%s key",
    (key) => {
      const issues = issuesFor((c: Json) => {
        const schedule = section(c, "schedule");
        schedule[key] = ["00"];
        delete schedule.cron;
      });
      expect(issues).toEqual([
        `/schedule/${key}: replaced by schedule.cron in Delivery Kit 17; ["00"] becomes "0 * * * *"`,
        "/schedule/cron: is required",
      ]);
    },
  );

  it("names the problem in an invalid cron expression", () => {
    const cron = (value: unknown) => issuesFor((c: Json) => (section(c, "schedule").cron = value));
    expect(cron("0 0 * * *")).toEqual([]);
    expect(cron("0 * * *")).toEqual([
      "/schedule/cron: needs 5 fields (minute hour day-of-month month day-of-week)",
    ]);
    expect(cron("0 0 31 2 *")).toEqual(["/schedule/cron: matches no calendar date"]);
    expect(cron(["0 * * * *"])).toEqual(["/schedule/cron: must be a non-empty string"]);
  });

  it("names the source of the removed name and git keys", () => {
    const issues = issuesFor((c: Json) => {
      c.name = "Archie";
      c.git = { github: "owner/game", main: "main", remote: "origin" };
    });
    expect(issues).toEqual([
      "/git: removed in Delivery Kit 17; derived from the checkout's Git remote",
      "/name: removed in Delivery Kit 17; set the display name in Coordination Kit apps.<id>.name",
    ]);
  });

  it("names the array form for the removed gate object", () => {
    const issues = issuesFor((c: Json) => {
      c.gate = { image: "node:24", install: "npm ci", steps: [{ name: "test", run: "npm test" }] };
    });
    expect(issues).toEqual([
      '/gate: replaced by an array of commands in Delivery Kit 17, such as ["make lint", ' +
        '"make test"]; image, install and step names are gone',
    ]);
  });

  it("names the removal of the gate container settings", () => {
    const issues = issuesFor((c: Json) => {
      c.resources = { cpus: 4, loadLimit: 24, memoryMiB: 4096 };
    });
    const removed =
      "removed in Delivery Kit 17 with the gate container; the gate commands provide any isolation";
    expect(issues).toEqual([`/resources/cpus: ${removed}`, `/resources/memoryMiB: ${removed}`]);
  });

  it("names status for the removed reports key", () => {
    const issues = issuesFor((c: Json) => {
      c.reports = { scheduledTicks: true };
    });
    expect(issues).toEqual([
      "/reports: removed in Delivery Kit 17 with scheduled ticks; read delivery state with status",
    ]);
  });

  it("names the removal of schedule.timezone", () => {
    const issues = issuesFor((c: Json) => {
      section(c, "schedule").timezone = "America/Toronto";
    });
    expect(issues).toEqual([
      "/schedule/timezone: removed in Delivery Kit 15; scheduled minutes use the system time zone",
    ]);
  });
});
