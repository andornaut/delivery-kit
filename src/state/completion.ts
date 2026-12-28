// Commit completion for the `work` range of final deploy events. A commit is complete once it is
// deployed, or its deployment skipped, after its CI passed; the runner keeps the last one in
// bus/last-complete.sha.
import { gitSync } from "../lib/checkout.ts";
import { readTrimmed, writeLines } from "../lib/files.ts";
import type { Log } from "../lib/log.ts";
import { errorMessage } from "../lib/values.ts";
import {
  completesCommit,
  type EventType,
  type RunnerEvent,
  WORK_FILE,
  workStatus,
} from "./events.ts";
import type { BusPaths } from "./paths.ts";

/**
 * The work IDs whose docs/work/<id>.md front matter is `status: done` at `sha` but was not at
 * `base`, sorted; null when either commit or the diff is unavailable.
 */
export function workDone(repo: string, base: string, sha: string): string[] | null {
  const diff = gitSync(repo, [
    "diff",
    "--name-only",
    "--no-renames",
    "-z",
    base,
    sha,
    "--",
    "docs/work/",
  ]);
  if (!diff.ok) {
    return null;
  }
  const done: string[] = [];
  for (const path of diff.out.split("\0").filter(Boolean)) {
    const id = WORK_FILE.exec(path)?.[1];
    if (id === undefined) {
      continue;
    }
    const after = gitSync(repo, ["show", `${sha}:${path}`]);
    if (!after.ok || workStatus(after.out) !== "done") {
      continue;
    }
    const before = gitSync(repo, ["show", `${base}:${path}`]);
    if (!before.ok || workStatus(before.out) !== "done") {
      done.push(id);
    }
  }
  return done.sort();
}

interface CompletionOptions {
  readonly paths: BusPaths;
  /** The project checkout, for the work range. */
  readonly repo: string;
  readonly log: Log;
}

export class Completion {
  readonly #options: CompletionOptions;
  #lastComplete: string | undefined | null = null;

  constructor(options: CompletionOptions) {
    this.#options = options;
  }

  #last(): string | undefined {
    if (this.#lastComplete === null) {
      this.#lastComplete = readTrimmed(this.#options.paths.lastCompleteSha) || undefined;
    }
    return this.#lastComplete;
  }

  /** The work range of a deploy event that can complete `sha`: null when the base is unknown. */
  work(type: EventType, sha: string | null): string[] | null {
    const base = this.#last();
    if (!completesCommit(type) || sha === null || base === undefined) {
      return null;
    }
    return workDone(this.#options.repo, base, sha);
  }

  /** Record the commit an event completes. */
  record(event: Pick<RunnerEvent, "sha" | "type">): void {
    const { sha, type } = event;
    if (!completesCommit(type) || sha === null || sha === this.#last()) {
      return;
    }
    this.#lastComplete = sha;
    try {
      writeLines(this.#options.paths.lastCompleteSha, sha);
    } catch (error) {
      this.#options.log(`last complete commit not recorded: ${errorMessage(error)}`, "warning");
    }
  }
}
