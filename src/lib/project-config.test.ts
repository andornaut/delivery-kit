import { describe, expect, it } from "vitest";

import { projectConfig } from "../testing/fixtures.ts";
import { validateProjectConfig } from "./project-config.ts";
import { ValidationError } from "./validate.ts";

type Json = Record<string, unknown>;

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
    expect(validateProjectConfig(projectConfig()).gate.install).toBe("npm ci");
  });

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
      resources: { cpus: 4, loadLimit: 30, memoryMiB: 4096 },
    });
    expect(profiled).not.toHaveProperty("ci");
    expect(profiled).not.toHaveProperty("resources");
  });

  it("preserves explicit profile overrides, including a zero load limit", () => {
    const config = validateProjectConfig({
      ...projectConfig(),
      ci: { requiredNames: ["Custom"], timeoutSeconds: 240 },
      profile: "standard-ci",
      resources: { cpus: 2, loadLimit: 0, memoryMiB: 2048 },
    });
    expect(config.ci).toEqual({
      pollSeconds: 60,
      requiredNames: ["Custom"],
      timeoutSeconds: 240,
    });
    expect(config.resources).toEqual({ cpus: 2, loadLimit: 0, memoryMiB: 2048 });
  });

  it.each([
    [{ profile: "unknown" }, "/profile"],
    [{ profile: null }, "/profile"],
    [{ ci: null }, "/ci"],
    [{ resources: [] }, "/resources"],
    [{ ci: { requiredNames: [] } }, "/ci/requiredNames"],
    [{ ci: { pollSeconds: 0 } }, "/ci/pollSeconds"],
    [{ resources: { memoryMiB: null } }, "/resources/memoryMiB"],
    [{ resources: { maxWorkers: 4 } }, "/resources/maxWorkers"],
  ])("rejects invalid profile input %j", (override, pointer) => {
    const issues = issuesFor((config) =>
      Object.assign(config, { profile: "standard-ci", ...override }),
    );
    expect(issues.some((issue) => issue.startsWith(`${pointer}:`))).toBe(true);
  });

  it("requires explicit integer memory in MiB from 6 through 8192", () => {
    for (const memoryMiB of [6, 8192]) {
      expect(issuesFor((config) => (section(config, "resources").memoryMiB = memoryMiB))).toEqual(
        [],
      );
    }
    for (const memoryMiB of [undefined, 0, -1, 1, 5, 1.5, 8193, "4096", null, NaN, Infinity]) {
      const issues = issuesFor((config) => {
        const resources = section(config, "resources");
        if (memoryMiB === undefined) {
          delete resources.memoryMiB;
        } else {
          resources.memoryMiB = memoryMiB;
        }
      });
      expect(
        issues.some((issue) => issue.startsWith("/resources/memoryMiB:")),
        String(memoryMiB),
      ).toBe(true);
    }
  });

  it("rejects each invalid field at its JSON pointer", () => {
    const rows: [string, (c: Json) => unknown, string][] = [
      [
        "the removed reports.project key",
        (c: Json) => (section(c, "reports").project = "Archie"),
        "/reports/project",
      ],
      [
        "the removed reports.recipient key",
        (c: Json) => (section(c, "reports").recipient = "game-coordinator"),
        "/reports/recipient",
      ],
      [
        "the removed reports.workerParents key",
        (c: Json) => (section(c, "reports").workerParents = ["game-coordinator"]),
        "/reports/workerParents",
      ],
      ["secret-like keys", (c: Json) => (section(c, "deploy").apiToken = "x"), "/deploy/apiToken"],
      [
        "inline secrets",
        (c: Json) => (section(c, "gate").install = "NPM_TOKEN=x npm ci"),
        "/gate/install",
      ],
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
      ["more than four CPUs", (c: Json) => (section(c, "resources").cpus = 5), "/resources/cpus"],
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
        "duplicate step names",
        (c: Json) =>
          (section(c, "gate").steps = [
            { name: "a", run: "x" },
            { name: "a", run: "y" },
          ]),
        "/gate/steps/1/name",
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

  it("names the removal of schedule.timezone", () => {
    const issues = issuesFor((c: Json) => {
      section(c, "schedule").timezone = "America/Toronto";
    });
    expect(issues).toEqual([
      "/schedule/timezone: removed in Delivery Kit 15; scheduled minutes use the system time zone",
    ]);
  });
});
