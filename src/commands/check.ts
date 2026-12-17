// check APP: validate the app's delivery-kit.json and hosted workflow pins, and print the outcome
// as one JSON line.
import { type AppLocation, appMismatch } from "../lib/app.ts";
import { EXIT_INVALID, EXIT_OK, type Handler } from "../lib/cli.ts";
import { dumpsJson } from "../lib/json.ts";
import { loadProjectConfig, type ProjectConfig } from "../lib/project-config.ts";
import { errorMessage } from "../lib/values.ts";
import { hostedBranchProblem } from "../runner/post-push/hosted-config.ts";
import { locate, type LocatedApp, parseOrUsage, resolutionFailure } from "./app.ts";
import { hostedPinProblems } from "./hosted-pins.ts";

function checkApp(location: AppLocation, app: string): string[] {
  let config: ProjectConfig;
  try {
    config = loadProjectConfig(location.config);
  } catch (error) {
    return [errorMessage(error)];
  }
  const problems: string[] = [];
  const mismatch = appMismatch(location, config, app);
  if (mismatch !== undefined) {
    problems.push(mismatch);
  }
  const branchProblem = hostedBranchProblem(config);
  if (branchProblem !== undefined) {
    problems.push(`${location.config}: /git/main: ${branchProblem}`);
  }
  try {
    problems.push(...hostedPinProblems(location.repo));
  } catch (error) {
    problems.push(errorMessage(error));
  }
  return problems;
}

/**
 * Print `{"schema": 1, "appId", "config", "ok", "problems", "repo", "state"}` and repeat each
 * problem on stderr. Any problem exits 1.
 */
export const check: Handler = (io, root, args) => {
  const parsed = parseOrUsage(io, "check", args);
  if (typeof parsed === "number") {
    return parsed;
  }
  let located: LocatedApp;
  try {
    located = locate(io, root, parsed.app);
  } catch (error) {
    return resolutionFailure(io, parsed.app, error);
  }
  const { config, repo, state } = located.location;
  const problems = checkApp(located.location, parsed.app);
  if (problems.length > 0) {
    io.err(problems.map((problem) => `delivery-kit: ${problem}\n`).join(""));
  }
  const ok = problems.length === 0;
  // The envelope leads with its schema, as the published contract lists it.
  const fields = dumpsJson({ appId: parsed.app, config, ok, problems, repo, state });
  io.out(`{"schema": 1, ${fields.slice(1)}\n`);
  return ok ? EXIT_OK : EXIT_INVALID;
};
