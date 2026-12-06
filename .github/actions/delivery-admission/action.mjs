import { appendFileSync } from "node:fs";
import { setTimeout as pause } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const mainRef = "refs/heads/main";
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

/** A non-admitted result always leaves the required local build eligible to run. */
export async function admissionState(env, { request = globalThis.fetch, wait = pause } = {}) {
  if (!env.GITHUB_EVENT_NAME || !env.GITHUB_REF) {
    return "indeterminate";
  }
  if (env.GITHUB_EVENT_NAME !== "push" || env.GITHUB_REF !== mainRef) {
    return "absent";
  }

  const sha = env.GITHUB_SHA;
  const repo = env.GITHUB_REPOSITORY;
  const actor = env.GITHUB_ACTOR_ID;
  const expectedActor = env.ADMISSION_ACTOR_ID;
  if (
    !shaPattern.test(sha ?? "") ||
    !repositoryPattern.test(repo ?? "") ||
    !idPattern.test(actor ?? "") ||
    !idPattern.test(expectedActor ?? "") ||
    !env.GH_TOKEN
  ) {
    return "indeterminate";
  }

  try {
    const api = new URL(env.GITHUB_API_URL);
    if (api.protocol !== "https:" || api.username || api.password || api.search || api.hash) {
      return "indeterminate";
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
        return authorized && commitRef(tag, "refs/" + marker) && tag.object.sha === sha
          ? "admitted"
          : "indeterminate";
      }
      if (response.status !== 404) {
        return "indeterminate";
      }
      if (attempt < attempts) {
        // The push event can be delivered before the REST ref read sees the atomic tag.
        await wait(visibilityDelayMs);
      }
    }
    // A successful main read distinguishes a missing tag from a token that sees no refs.
    const main = await get("heads/main");
    return main.ok && commitRef(await main.json(), mainRef) ? "absent" : "indeterminate";
  } catch {
    return "indeterminate";
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const state = await admissionState(process.env);
  appendFileSync(process.env.GITHUB_OUTPUT, "state=" + state + "\n");
}
