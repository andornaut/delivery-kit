import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Bundled for structural workflow reads without invoking Git or an external parser.
// eslint-disable-next-line no-restricted-imports
import { parse } from "yaml";

import { errnoCode } from "../lib/files.ts";
import type { Problem } from "../lib/problems.ts";
import { errorMessage, isRecord } from "../lib/values.ts";

const DELIVERY_REFERENCE =
  /^andornaut\/delivery-kit\/\.github\/(?:actions|workflows)\/[^@]+(?:@(.*))?$/iu;

/**
 * Check reusable workflow and action calls in the app's hosted workflows against `hosted`, the
 * HOSTED_COMMITS of the Delivery Kit package running the check.
 */
export function hostedPinProblems(hosted: ReadonlySet<string>, repo: string): Problem[] {
  const directory = join(repo, ".github", "workflows");
  let names: string[];
  try {
    names = readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.ya?ml$/u.test(entry.name))
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    return errnoCode(error) === "ENOENT"
      ? []
      : [{ code: "workflows-unreadable", message: errorMessage(error), path: directory }];
  }

  const references: { file: string; revision: string }[] = [];
  const problems: Problem[] = [];
  for (const name of names) {
    const file = join(directory, name);
    try {
      const text = readFileSync(file, "utf8");
      if (!/andornaut\/delivery-kit\//iu.test(text)) {
        continue;
      }
      const workflow: unknown = parse(text);
      if (!isRecord(workflow) || !isRecord(workflow.jobs)) {
        continue;
      }
      for (const job of Object.values(workflow.jobs).filter(isRecord)) {
        const calls = Array.isArray(job.steps) ? [job, ...job.steps.filter(isRecord)] : [job];
        for (const { uses } of calls) {
          const reference = typeof uses === "string" ? DELIVERY_REFERENCE.exec(uses) : null;
          if (reference !== null) {
            references.push({ file, revision: reference[1] ?? "" });
          }
        }
      }
    } catch (error) {
      problems.push({ code: "workflow-unreadable", message: errorMessage(error), path: file });
    }
  }
  if (references.length === 0) {
    return problems;
  }
  const latest = [...hosted].at(-1);
  if (latest === undefined) {
    const message = "the running Delivery Kit has no valid HOSTED_COMMITS";
    return [...problems, { code: "hosted-commits-missing", message }];
  }
  const mismatched = new Set(
    references
      .filter(({ revision }) => !hosted.has(revision))
      .map(({ file, revision }) => `${file}\0${revision || "(missing revision)"}`),
  );
  for (const key of mismatched) {
    const [file, revision] = key.split("\0") as [string, string];
    problems.push({
      code: "workflow-pin-mismatch",
      message: `Delivery Kit reference ${revision} has other hosted code than the installed release; pin ${latest}`,
      path: file,
    });
  }
  return problems;
}
