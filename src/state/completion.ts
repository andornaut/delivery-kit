// Commit completion for the `work` range of deploy events. A commit is complete once its push, CI
// and deploy events are ok (deploy ok or skipped); the runner keeps the last one in
// bus/last-complete.sha. Progress for commits still in flight lives for the runner's lifetime.
import { spawnSync } from "node:child_process";

import { readTrimmed, writeLines } from "../lib/files.ts";
import {
  completesDeploy,
  EVENT_TYPES,
  type EventType,
  type RunnerEvent,
  WORK_FILE,
  workStatus,
} from "./events.ts";
import type { BusPaths } from "./paths.ts";

const GIT_TIMEOUT_MS = 10_000;

interface CommitProgress {
  push: boolean;
  ci: boolean;
  deploy: boolean;
}

function git(repo: string, args: readonly string[]): string | undefined {
  const result = spawnSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    timeout: GIT_TIMEOUT_MS,
  });
  return result.status === 0 ? result.stdout : undefined;
}

/**
 * The work IDs whose docs/work/<id>.md front matter is `status: done` at `sha` but was not at
 * `base`, sorted; null when either commit or the diff is unavailable.
 */
export function workDone(repo: string, base: string, sha: string): string[] | null {
  const diff = git(repo, [
    "diff",
    "--name-only",
    "--no-renames",
    "-z",
    base,
    sha,
    "--",
    "docs/work/",
  ]);
  if (diff === undefined) {
    return null;
  }
  const done: string[] = [];
  for (const path of diff.split("\0").filter(Boolean)) {
    const id = WORK_FILE.exec(path)?.[1];
    if (id === undefined) {
      continue;
    }
    const after = git(repo, ["show", `${sha}:${path}`]);
    if (after === undefined || workStatus(after) !== "done") {
      continue;
    }
    const before = git(repo, ["show", `${base}:${path}`]);
    if (before === undefined || workStatus(before) !== "done") {
      done.push(id);
    }
  }
  return done.sort();
}

interface CompletionOptions {
  readonly paths: BusPaths;
  /** The app checkout, for the work range. */
  readonly repo: string;
  readonly log: (line: string) => void;
}

export class Completion {
  readonly #options: CompletionOptions;
  readonly #commits = new Map<string, CommitProgress>();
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
    if (!completesDeploy(EVENT_TYPES[type]) || sha === null || base === undefined) {
      return null;
    }
    return workDone(this.#options.repo, base, sha);
  }

  /** Fold one event into commit progress, recording the commit when it completes. */
  record(event: RunnerEvent): void {
    const { sha, status } = event;
    if (sha === null || status === null) {
      return;
    }
    const progress = this.#commits.get(sha) ?? { ci: false, deploy: false, push: false };
    if (event.kind === "push") {
      progress.push = status === "ok";
    } else if (event.kind === "ci") {
      progress.ci = status === "ok";
    } else if (event.kind === "deploy") {
      progress.deploy = status === "ok" || status === "skipped";
    } else {
      return;
    }
    this.#commits.set(sha, progress);
    if (progress.push && progress.ci && progress.deploy && sha !== this.#last()) {
      this.#lastComplete = sha;
      try {
        writeLines(this.#options.paths.lastCompleteSha, sha);
      } catch (error) {
        this.#options.log(`bus: last-complete.sha not written (${String(error)})`);
      }
    }
  }
}
