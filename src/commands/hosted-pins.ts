import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Bundled for structural workflow reads without invoking Git or an external parser.
// eslint-disable-next-line no-restricted-imports
import { parse } from "yaml";

import { errnoCode } from "../lib/files.ts";
import { errorMessage, isRecord, SHA_PATTERN } from "../lib/values.ts";
import { installedIdentity } from "../state/pin.ts";

const DELIVERY_REFERENCE =
  /^andornaut\/delivery-kit\/\.github\/(?:actions|workflows)\/[^@]+(?:@(.*))?$/iu;

/** Check reusable workflow and action calls in the app's hosted workflows. */
export function hostedPinProblems(workspace: string, repo: string): string[] {
  const directory = join(repo, ".github", "workflows");
  let names: string[];
  try {
    names = readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.ya?ml$/u.test(entry.name))
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    return errnoCode(error) === "ENOENT" ? [] : [`${directory}: ${errorMessage(error)}`];
  }

  const references: { file: string; revision: string }[] = [];
  const problems: string[] = [];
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
      problems.push(`${file}: ${errorMessage(error)}`);
    }
  }
  if (references.length === 0) {
    return problems;
  }
  const source = installedIdentity(repo, workspace).sourceCommit;
  if (source === null) {
    return [...problems, `${repo}: installed Delivery Kit has no exact SOURCE_COMMIT`];
  }
  for (const { file, revision } of references) {
    if (!SHA_PATTERN.test(revision) || revision !== source) {
      problems.push(
        `${file}: Delivery Kit reference ${revision || "(missing revision)"} must match installed source ${source}`,
      );
    }
  }
  return [...new Set(problems)];
}
