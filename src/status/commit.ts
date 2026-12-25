// How far one commit has gone: merged into the local delivered branch, failed by its gate, pushed,
// checked by CI and deployed. A commit ships inside the push of the branch head that contains it,
// so its CI and deployment are those of that push.
import { type GitSettings, gitSync } from "../lib/checkout.ts";
import type { BusPaths } from "../state/paths.ts";
import { gateFailed } from "../state/skip.ts";
import { ciState, deploymentState, recordedSha } from "./delivery.ts";

interface Checkout {
  readonly git: GitSettings;
  readonly repo: string;
}

/** The full SHA of the commit `revision` names in the checkout, or undefined. */
export function commitSha(repo: string, revision: string): string | undefined {
  const args = ["rev-parse", "--verify", "--quiet", "--end-of-options", `${revision}^{commit}`];
  const found = gitSync(repo, args);
  return found.ok ? found.out.trim() : undefined;
}

/**
 * The recorded push that shipped `sha`: the first one containing it whose CI passed, else the last
 * one containing it. Null when no recorded push contains it.
 */
function shippingPush(paths: BusPaths, repo: string, sha: string, lastPush: string): string | null {
  const range = `${sha}..${lastPush}`;
  const later = gitSync(repo, ["rev-list", "--topo-order", "--reverse", "--ancestry-path", range]);
  const pushes = [sha, ...later.out.split("\n")].filter(
    (commit) => commit !== "" && (commit === lastPush || ciState(paths, commit) !== null),
  );
  return pushes.find((push) => ciState(paths, push) === "success") ?? pushes.at(-1) ?? null;
}

/** How far a commit that is not pushed has gone. */
function localState(paths: BusPaths, sha: string, merged: boolean) {
  if (!merged) {
    return "unmerged";
  }
  return gateFailed(paths, sha) ? "gate-failed" : "merged";
}

/** The commit's state and the CI and deployment of the push that shipped it. */
export function commitReport(paths: BusPaths, checkout: Checkout, sha: string) {
  const { git, repo } = checkout;
  const within = (tip: string | null): tip is string =>
    tip !== null && gitSync(repo, ["merge-base", "--is-ancestor", sha, tip]).ok;
  const lastPush = recordedSha(paths.lastPushSha);
  const lastDeployed = recordedSha(paths.lastDeploySha);
  const push = within(lastPush) ? shippingPush(paths, repo, sha, lastPush) : null;
  const deployed = within(lastDeployed);
  // The remote-tracking branch covers a push made without Delivery Kit.
  const pushed = push !== null || within(`refs/remotes/${git.remote}/${git.main}`);
  const merged = within(`refs/heads/${git.main}`);
  return {
    ci: push === null ? null : ciState(paths, push),
    deployment: deployed
      ? "success"
      : push === null
        ? null
        : deploymentState(paths, push, lastDeployed),
    push,
    sha,
    state: deployed ? "deployed" : pushed ? "pushed" : localState(paths, sha, merged),
  } as const;
}
