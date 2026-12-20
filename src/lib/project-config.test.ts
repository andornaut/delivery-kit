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

  it("defaults enabled and permits a missing cron while validating retained disabled settings", () => {
    const oneOff = projectConfig();
    delete oneOff.cron;
    expect(validateProjectConfig(CPUS, projectConfig())).toMatchObject({
      enabled: true,
      cron: "0 * * * *",
    });
    expect(validateProjectConfig(CPUS, oneOff)).toMatchObject({ enabled: true });
    expect(validateProjectConfig(CPUS, oneOff).cron).toBeUndefined();
    expect(validateProjectConfig(CPUS, { ...projectConfig(), enabled: false })).toMatchObject({
      enabled: false,
      cron: "0 * * * *",
    });
    expect(() => validateProjectConfig(CPUS, { ...oneOff, enabled: false, cron: "bad" })).toThrow(
      "/cron:",
    );
  });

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

  it("has no default gate", () => {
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
      ["a non-boolean enabled flag", (c: Json) => (c.enabled = "false"), "/enabled"],
      ["a deploy without a mode", (c: Json) => delete section(c, "deploy").mode, "/deploy/mode"],
      ["invalid deploy modes", (c: Json) => (section(c, "deploy").mode = "rsync"), "/deploy/mode"],
      [
        "invalid skip patterns",
        (c: Json) => (section(c, "deploy").skipPattern = "("),
        "/deploy/skipPattern",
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

  it("reports problems in present sections when a required section is missing", () => {
    const issues = issuesFor((c: Json) => {
      c.extra = true;
      delete c.schema;
      c.gate = "make test";
    });
    expect(issues).toEqual([
      "/extra: unknown key",
      "/schema: is required",
      "/gate: must be an array",
    ]);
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

  it("deploys nothing without deploy", () => {
    const omitted: Json = projectConfig();
    delete omitted.deploy;
    expect(validateProjectConfig(CPUS, omitted).deploy).toBeUndefined();
    expect(validateProjectConfig(CPUS, projectConfig()).deploy).toEqual({
      mode: "cloudflare",
      skipPattern: "\\.md$",
    });
  });
});
