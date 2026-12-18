// The Git settings of an app checkout: its only remote, the branch that remote's HEAD names and the
// GitHub repository the remote's URL names. The checkout is their one source.
import { spawnSync } from "node:child_process";

const GIT_TIMEOUT_MS = 10_000;
/** A remote or branch name Delivery Kit passes to Git as an argument. */
export const BRANCH_PATTERN = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]{1,128}$/u;
const GITHUB_PREFIX = String.raw`(?:git@github\.com:|ssh://git@github\.com/|https://github\.com/)`;
const GITHUB_URL = new RegExp(
  `^${GITHUB_PREFIX}([A-Za-z0-9-]{1,39})/([A-Za-z0-9._-]{1,100}?)(?:\\.git)?$`,
  "u",
);

export interface GitSettings {
  /** The delivered branch: the remote's HEAD. */
  readonly main: string;
  /** The checkout's only remote. */
  readonly remote: string;
  /** The GitHub `owner/name` of the remote's URL. */
  readonly github: string;
}

/** The checkout's Git settings, or the problems that keep them from being derived. */
export type DerivedGit =
  | { readonly git: GitSettings; readonly problems: readonly [] }
  | { readonly git: undefined; readonly problems: readonly string[] };

/** The GitHub `owner/name` of an SSH, ssh:// or https GitHub URL, else undefined. */
export function githubRepository(url: string): string | undefined {
  const match = GITHUB_URL.exec(url);
  const name = match?.[2];
  return match === null || name === undefined || [".", "..", ".git"].includes(name)
    ? undefined
    : `${match[1]}/${name}`;
}

/** Run git synchronously in `repo`: its untrimmed stdout and first diagnostic line. */
export function gitSync(
  repo: string,
  args: readonly string[],
): { ok: boolean; out: string; err: string } {
  const result = spawnSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: GIT_TIMEOUT_MS,
  });
  return {
    err: result.error?.message ?? result.stderr?.trim().split("\n")[0] ?? "",
    ok: result.status === 0,
    out: result.stdout ?? "",
  };
}

/** The checkout's only remote, or the problem. */
function onlyRemote(repo: string): { remote?: string; problem?: string } {
  const listed = gitSync(repo, ["remote"]);
  if (!listed.ok) {
    return { problem: `${repo}: Git remotes are unreadable: ${listed.err}` };
  }
  const remotes = listed.out.split("\n").filter((line) => line !== "");
  if (remotes.length !== 1) {
    const found = remotes.length === 0 ? "no Git remote" : `Git remotes ${remotes.join(", ")}`;
    return { problem: `${repo}: has ${found}; delivery needs exactly one remote` };
  }
  const remote = remotes[0] as string;
  return BRANCH_PATTERN.test(remote)
    ? { remote }
    : { problem: `${repo}: remote ${remote} has an unsupported name` };
}

function remoteHead(repo: string, remote: string): { main?: string; problem?: string } {
  const head = gitSync(repo, ["symbolic-ref", "--quiet", "--short", `refs/remotes/${remote}/HEAD`]);
  const prefix = `${remote}/`;
  const name = head.out.trim();
  if (!head.ok || !name.startsWith(prefix)) {
    return {
      problem: `${repo}: remote ${remote} has no HEAD; run git remote set-head ${remote} --auto`,
    };
  }
  const main = name.slice(prefix.length);
  return BRANCH_PATTERN.test(main)
    ? { main }
    : { problem: `${repo}: remote ${remote} HEAD names the unsupported branch ${main}` };
}

/**
 * The repository the remote's configured URL names. The configured URL is read before any
 * `insteadOf` rewrite, and never printed: it can hold credentials.
 */
function remoteGithub(repo: string, remote: string): { github?: string; problem?: string } {
  const url = gitSync(repo, ["config", "--get", `remote.${remote}.url`]);
  const github = url.ok ? githubRepository(url.out.trim()) : undefined;
  return github === undefined
    ? {
        problem:
          `${repo}: remote ${remote} URL is not a GitHub repository; use ` +
          "git@github.com:OWNER/NAME, ssh://git@github.com/OWNER/NAME or https://github.com/OWNER/NAME",
      }
    : { github };
}

/** Derive the checkout's Git settings, or every problem that prevents it. */
export function checkoutGit(repo: string): DerivedGit {
  const { problem, remote } = onlyRemote(repo);
  if (remote === undefined) {
    return { git: undefined, problems: [problem ?? `${repo}: has no Git remote`] };
  }
  const head = remoteHead(repo, remote);
  const url = remoteGithub(repo, remote);
  if (head.main === undefined || url.github === undefined) {
    return {
      git: undefined,
      problems: [head.problem, url.problem].filter((found) => found !== undefined),
    };
  }
  return { git: { github: url.github, main: head.main, remote }, problems: [] };
}
