import { describe, expect, it } from "vitest";

import { type Problem, problemLine } from "./problems.ts";

const line = (problem: Problem) => problemLine("error", "/workspace", problem);

describe("problemLine", () => {
  it("names the path, with the JSON pointer in a configuration file, else the project or the workspace", () => {
    const config = { code: "config-invalid", path: "/a/delivery-kit.json", subject: "a" };
    expect(line({ ...config, message: "/gate/0: must be: a string" })).toBe(
      "error: /a/delivery-kit.json/gate/0: must be: a string (config-invalid)",
    );
    expect(line({ ...config, message: "/: must be an object" })).toBe(
      "error: /a/delivery-kit.json: must be an object (config-invalid)",
    );
    const problem = { code: "x-missing", message: "/b: is missing" };
    expect(line({ ...problem, subject: "a" })).toBe("error: a: /b: is missing (x-missing)");
    expect(line(problem)).toBe("error: /workspace: /b: is missing (x-missing)");
  });

  it("is one line and names its level", () => {
    const problem = { code: "x-invalid", message: "first\n  second", path: "/p" };
    expect(problemLine("warning", "/workspace", problem)).toBe(
      "warning: workspace: /p: first second (x-invalid)",
    );
  });
});
