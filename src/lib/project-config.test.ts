import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { projectConfig } from "../testing/fixtures.ts";
import { loadProjectConfig, validateProjectConfig } from "./project-config.ts";
import { ValidationError } from "./validate.ts";

type Json = Record<string, unknown>;

const KIT_ROOT = fileURLToPath(new URL("../..", import.meta.url));
/** The CPU count the tests pass in place of the host's. */
const CPUS = 6;

function issuesFor(mutate: (config: Json) => void): readonly string[] {
  const config = projectConfig();
  mutate(config);
  try {
    validateProjectConfig(CPUS, config);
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
    expect(validateProjectConfig(CPUS, projectConfig()).gate).toEqual([
      "test -f README.md",
      "echo checked",
    ]);
  });

  it.each(["examples/delivery-kit.json", "examples/solo/delivery-kit.json"])(
    "accepts the shipped example %s",
    (path) => {
      expect(() => loadProjectConfig(CPUS, join(KIT_ROOT, path))).not.toThrow();
    },
  );

  it.each(["standard-ci", "games-workspace"])(
    "names the defaults for the removed profile %s",
    (name) => {
      expect(issuesFor((config) => (config.profile = name))).toEqual([
        "/profile: removed in Delivery Kit 17; ci.pollSeconds (60), ci.timeoutSeconds (1800) and " +
          "loadLimit (twice the CPU count) default when omitted",
      ]);
    },
  );

  it("defaults an omitted CI section, poll and timeout and keeps explicit values", () => {
    const defaults = { pollSeconds: 60, timeoutSeconds: 1800 };
    const empty: Json = { ...projectConfig(), ci: {} };
    expect(validateProjectConfig(CPUS, empty).ci).toEqual(defaults);
    expect(empty.ci).toEqual({});
    const omitted: Json = projectConfig();
    delete omitted.ci;
    expect(validateProjectConfig(CPUS, omitted).ci).toEqual(defaults);
    const explicit = { pollSeconds: 5, timeoutSeconds: 240 };
    expect(validateProjectConfig(CPUS, { ...projectConfig(), ci: explicit }).ci).toEqual(explicit);
  });

  it("rejects the removed CI names with a pointer and has no default gate", () => {
    expect(issuesFor((config) => (config.ci = { requiredNames: ["Test"] }))).toEqual([
      "/ci/requiredNames: removed; every push workflow run on the commit must pass; remove " +
        "ci.requiredNames",
    ]);
    expect(issuesFor((config) => delete config.gate)).toEqual(["/gate: is required"]);
  });

  it("defaults an omitted loadLimit to twice the CPU count", () => {
    const omitted: Json = projectConfig();
    delete omitted.loadLimit;
    expect(validateProjectConfig(CPUS, omitted)).toMatchObject({
      loadLimit: 12,
      loadLimitSource: "default",
    });
    expect(validateProjectConfig(1, omitted).loadLimit).toBe(2);
    expect(omitted).not.toHaveProperty("loadLimit");
  });

  it.each([2.5, 31, 512])("keeps an explicit loadLimit of %s over the default", (limit) => {
    expect(validateProjectConfig(CPUS, { ...projectConfig(), loadLimit: limit })).toMatchObject({
      loadLimit: limit,
      loadLimitSource: "configured",
    });
  });

  it.each([
    [{ ci: null }, "/ci"],
    [{ ci: { pollSeconds: 0 } }, "/ci/pollSeconds"],
    [{ ci: { timeoutSeconds: 86401 } }, "/ci/timeoutSeconds"],
    [{ ci: { names: ["Test"] } }, "/ci/names"],
  ])("rejects invalid ci input %j", (override, pointer) => {
    const issues = issuesFor((config) => Object.assign(config, override));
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
      ["a negative load limit", (c: Json) => (c.loadLimit = -1), "/loadLimit"],
      ["a zero load limit", (c: Json) => (c.loadLimit = 0), "/loadLimit"],
      ["a load limit that is not a number", (c: Json) => (c.loadLimit = null), "/loadLimit"],
      ["an infinite load limit", (c: Json) => (c.loadLimit = Infinity), "/loadLimit"],
      ["an invalid cron expression", (c: Json) => (c.cron = "60 * * * *"), "/cron"],
      ["a missing cron expression", (c: Json) => delete c.cron, "/cron"],
      ["a deploy without a mode", (c: Json) => delete section(c, "deploy").mode, "/deploy/mode"],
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
        "the removed required CI names",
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
    "names top-level cron for the removed schedule with %s",
    (key) => {
      const issues = issuesFor((c: Json) => {
        c.schedule = { [key]: ["00"] };
        delete c.cron;
      });
      expect(issues).toEqual([
        '/schedule: replaced by top-level cron in Delivery Kit 17; ["00"] becomes "0 * * * *"',
        "/cron: is required",
      ]);
    },
  );

  it.each([{ cron: "0 * * * *" }, { cron: "0 * * * *", timezone: "UTC" }, "0 * * * *"])(
    "names top-level cron for the removed schedule %j",
    (schedule) => {
      expect(issuesFor((c: Json) => (c.schedule = schedule))).toEqual([
        "/schedule: replaced by top-level cron in Delivery Kit 17",
      ]);
    },
  );

  it("converts the removed minutes to the equivalent cron expression", () => {
    const hint = (minutes: unknown) =>
      issuesFor((c: Json) => {
        c.schedule = { minutes };
        delete c.cron;
      })[0];
    expect(hint(["10"])).toBe(
      '/schedule: replaced by top-level cron in Delivery Kit 17; ["10"] becomes "10 * * * *"',
    );
    expect(hint(["00", "30"])).toBe(
      '/schedule: replaced by top-level cron in Delivery Kit 17; ["00","30"] becomes "0,30 * * * *"',
    );
  });

  it("reports problems in present sections when a required section is missing", () => {
    const issues = issuesFor((c: Json) => {
      c.schedule = { minutes: ["00"] };
      delete c.cron;
      c.gate = { image: "sha256:abc", install: "npm ci", steps: [] };
    });
    expect(issues).toContain("/cron: is required");
    expect(
      issues.some((issue) => issue.startsWith("/gate: replaced by an array of commands")),
    ).toBe(true);
  });

  it("names the problem in an invalid cron expression", () => {
    const cron = (value: unknown) => issuesFor((c: Json) => (c.cron = value));
    expect(cron("0 0 * * *")).toEqual([]);
    expect(cron("0 * * *")).toEqual([
      "/cron: needs 5 fields (minute hour day-of-month month day-of-week)",
    ]);
    expect(cron("0 0 31 2 *")).toEqual(["/cron: matches no calendar date"]);
    expect(cron(["0 * * * *"])).toEqual(["/cron: must be a non-empty string"]);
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

  it("deploys nothing without deploy and refuses mode none with a pointer to removing it", () => {
    const omitted: Json = projectConfig();
    delete omitted.deploy;
    expect(validateProjectConfig(CPUS, omitted).deploy).toBeUndefined();
    expect(validateProjectConfig(CPUS, projectConfig()).deploy).toEqual({
      mode: "cloudflare",
      skipPattern: "\\.md$",
    });
    expect(issuesFor((c: Json) => (c.deploy = { mode: "none" }))).toEqual([
      '/deploy/mode: "none" is refused; remove deploy for no deployment',
    ]);
  });

  it("refuses an app key with a pointer to Coordination Kit role list", () => {
    expect(issuesFor((c: Json) => (c.app = "archies-dog-walks"))).toEqual([
      "/app: refused; Delivery Kit takes the app from Coordination Kit role list by the directory " +
        "holding this file",
    ]);
  });

  it("points a zero loadLimit to pause", () => {
    expect(issuesFor((c: Json) => (c.loadLimit = 0))).toEqual([
      "/loadLimit: must be a number above 0; use pause to hold deliveries",
    ]);
  });

  it("names top-level loadLimit for the removed resources", () => {
    const pointer = "/resources: replaced by top-level loadLimit in Delivery Kit 17";
    expect(issuesFor((c: Json) => (c.resources = { loadLimit: 24 }))).toEqual([pointer]);
    expect(
      issuesFor((c: Json) => (c.resources = { cpus: 4, loadLimit: 24, memoryMiB: 4096 })),
    ).toEqual([
      `${pointer}; cpus and memoryMiB are removed with the gate container, and the gate commands ` +
        "provide any isolation",
    ]);
  });

  it("names status for the removed reports key", () => {
    const issues = issuesFor((c: Json) => {
      c.reports = { scheduledTicks: true };
    });
    expect(issues).toEqual([
      "/reports: removed in Delivery Kit 17 with scheduled ticks; read delivery state with status",
    ]);
  });
});
