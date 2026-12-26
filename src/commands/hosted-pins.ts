import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Bundled for structural workflow reads without invoking Git or an external parser.
// eslint-disable-next-line no-restricted-imports
import { parse } from "yaml";

import type { Problem } from "../lib/problems.ts";
import { errnoCode, errorMessage, isRecord } from "../lib/values.ts";

const DELIVERY_REFERENCE =
  /^andornaut\/delivery-kit\/\.github\/(?:actions|workflows)\/[^@]+(?:@(.*))?$/iu;

interface Reference {
  readonly file: string;
  readonly revision: string;
}

/** The revision of each Delivery Kit workflow and action call in one workflow's text. */
function hostedRevisions(text: string): string[] {
  if (!/andornaut\/delivery-kit\//iu.test(text)) {
    return [];
  }
  const workflow: unknown = parse(text);
  if (!isRecord(workflow) || !isRecord(workflow.jobs)) {
    return [];
  }
  return Object.values(workflow.jobs)
    .filter(isRecord)
    .flatMap((job) => (Array.isArray(job.steps) ? [job, ...job.steps.filter(isRecord)] : [job]))
    .flatMap(({ uses }) => {
      const reference = typeof uses === "string" ? DELIVERY_REFERENCE.exec(uses) : null;
      return reference === null ? [] : [reference[1] ?? ""];
    });
}

/** One problem per file and revision that `hosted` does not hold. */
function revisionProblems(
  hosted: ReadonlySet<string>,
  references: readonly Reference[],
): Problem[] {
  if (references.length === 0) {
    return [];
  }
  const latest = [...hosted].at(-1);
  if (latest === undefined) {
    const message = "the running Delivery Kit has no valid HOSTED_COMMITS";
    return [{ code: "hosted-commits-missing", message }];
  }
  const mismatched = new Map(
    references
      .filter(({ revision }) => !hosted.has(revision))
      .map((reference) => [`${reference.file}\0${reference.revision}`, reference]),
  );
  return [...mismatched.values()].map(({ file, revision }) => ({
    code: "workflow-pin-mismatch",
    message:
      `Delivery Kit reference ${revision || "(missing revision)"} has other hosted code than ` +
      `the installed release; pin ${latest}`,
    path: file,
  }));
}

/**
 * Check reusable workflow and action calls in the project's hosted workflows against `hosted`, the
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
  const references: Reference[] = [];
  const problems: Problem[] = [];
  for (const name of names) {
    const file = join(directory, name);
    try {
      const revisions = hostedRevisions(readFileSync(file, "utf8"));
      references.push(...revisions.map((revision) => ({ file, revision })));
    } catch (error) {
      problems.push({ code: "workflow-unreadable", message: errorMessage(error), path: file });
    }
  }
  return [...problems, ...revisionProblems(hosted, references)];
}
