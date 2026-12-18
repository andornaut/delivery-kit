import { appendFileSync } from "node:fs";
import { setTimeout as pause } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const branchPattern = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]{1,128}$/u;
const shaPattern = /^(?!0{40}$)[a-f0-9]{40}$/u;
const idPattern = /^[1-9][0-9]*$/u;
const repositoryPattern = /^[a-z0-9-]+\/(?!\.{1,2}$)[a-z0-9_.-]+$/iu;
const visibilityAttempts = 7;
const visibilityDelayMs = 5_000;
const requestTimeoutMs = 10_000;

function commitRef(value, ref) {
  return (
    value?.ref === ref &&
    value.object?.type === "commit" &&
    typeof value.object.sha === "string" &&
    shaPattern.test(value.object.sha)
  );
}

/**
 * A non-admitted result always leaves the required local build eligible to run. Each
 * indeterminate result logs its cause: names, HTTP statuses and error classes, never values or
 * error text.
 */
export async function admissionState(
  env,
  { log = (line) => console.log(line), request = globalThis.fetch, wait = pause } = {},
) {
  const indeterminate = (cause) => {
    log("Delivery admission indeterminate: " + cause + ".");
    return "indeterminate";
  };
  if (!env.GITHUB_EVENT_NAME || !env.GITHUB_REF) {
    return indeterminate("GITHUB_EVENT_NAME or GITHUB_REF is unset");
  }
  if (env.GITHUB_EVENT_NAME !== "push") {
    return "absent";
  }
  // The repository's default branch, which Delivery Kit delivers.
  const branch = env.DEFAULT_BRANCH;
  if (!branchPattern.test(branch ?? "")) {
    return indeterminate("missing or malformed DEFAULT_BRANCH");
  }
  const branchRef = "refs/heads/" + branch;
  if (env.GITHUB_REF !== branchRef) {
    return "absent";
  }

  const sha = env.GITHUB_SHA;
  const repo = env.GITHUB_REPOSITORY;
  const actor = env.GITHUB_ACTOR_ID;
  const expectedActor = env.ADMISSION_ACTOR_ID;
  const invalid = [
    ["GITHUB_SHA", shaPattern.test(sha ?? "")],
    ["GITHUB_REPOSITORY", repositoryPattern.test(repo ?? "")],
    ["GITHUB_ACTOR_ID", idPattern.test(actor ?? "")],
    ["ADMISSION_ACTOR_ID", idPattern.test(expectedActor ?? "")],
    ["GH_TOKEN", Boolean(env.GH_TOKEN)],
  ]
    .filter(([, valid]) => !valid)
    .map(([name]) => name);
  if (invalid.length > 0) {
    return indeterminate("missing or malformed " + invalid.join(", "));
  }

  try {
    const api = new URL(env.GITHUB_API_URL);
    if (api.protocol !== "https:" || api.username || api.password || api.search || api.hash) {
      return indeterminate("GITHUB_API_URL is not a plain https URL");
    }
    const base = api.href.replace(/\/$/u, "") + "/repos/" + repo + "/git/ref/";
    const marker = "tags/delivery-kit-admitted/" + sha;
    const authorized = actor === expectedActor;
    const attempts = authorized ? visibilityAttempts : 1;
    const get = (ref) =>
      request(base + ref, {
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: "Bearer " + env.GH_TOKEN,
        },
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const response = await get(marker);
      if (response.ok) {
        const tag = await response.json();
        if (!authorized) {
          return indeterminate("the push actor is not the admission actor");
        }
        return commitRef(tag, "refs/" + marker) && tag.object.sha === sha
          ? "admitted"
          : indeterminate("the admission ref does not name the pushed commit");
      }
      if (response.status !== 404) {
        return indeterminate("the admission ref read returned HTTP " + response.status);
      }
      if (attempt < attempts) {
        // The push event can be delivered before the REST ref read sees the atomic tag.
        await wait(visibilityDelayMs);
      }
    }
    // A successful branch read distinguishes a missing tag from a token that sees no refs.
    const head = await get("heads/" + branch);
    if (!head.ok) {
      return indeterminate("the default branch ref read returned HTTP " + head.status);
    }
    return commitRef(await head.json(), branchRef)
      ? "absent"
      : indeterminate("the default branch ref read returned no commit");
  } catch (error) {
    const kind = error instanceof Error ? error.name : typeof error;
    return indeterminate("the admission API read failed (" + kind + ")");
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const state = await admissionState(process.env);
  appendFileSync(process.env.GITHUB_OUTPUT, "state=" + state + "\n");
}
