import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { parse } from "yaml";

import { admissionState } from "./action.mjs";

const sha = "a".repeat(40);
const otherSha = "b".repeat(40);
const marker = "tags/delivery-kit-admitted/" + sha;
const main = "heads/main";
const apiRoot = "https://api.example.invalid/repos/test-owner/test-repo/git/ref/";
const env = {
  ADMISSION_ACTOR_ID: "17",
  DEFAULT_BRANCH: "main",
  GH_TOKEN: "fixture-token",
  GITHUB_ACTOR_ID: "17",
  GITHUB_API_URL: "https://api.example.invalid",
  GITHUB_EVENT_NAME: "push",
  GITHUB_REF: "refs/heads/main",
  GITHUB_REPOSITORY: "test-owner/test-repo",
  GITHUB_SHA: sha,
};

function ref(name, target, type = "commit") {
  return { json: async () => ({ object: { sha: target, type }, ref: "refs/" + name }), ok: true };
}

async function classify(overrides, responses) {
  const reads = [];
  const delays = [];
  const lines = [];
  let requests = 0;
  const state = await admissionState(
    { ...env, ...overrides },
    {
      log: (line) => lines.push(line),
      request: async (url, options) => {
        reads.push([url, options]);
        const response = responses[requests++];
        if (response instanceof Error) {
          throw response;
        }
        return response;
      },
      wait: async (duration) => delays.push(duration),
    },
  );
  causes.push(...lines);
  return { delays, reads, state };
}

/** Every logged line of the classifications since the last take. */
const causes = [];
function takeCauses() {
  return causes.splice(0);
}

test("composite metadata exposes the caller interface and CLI writes the output", (t) => {
  const action = parse(readFileSync(new URL("./action.yml", import.meta.url), "utf8"));
  assert.deepEqual(Object.keys(action.inputs), ["admission_actor_id"]);
  assert.deepEqual(Object.keys(action.outputs), ["state"]);
  assert.equal(action.outputs.state.value, "${{ steps.admission.outputs.state }}");
  assert.equal(action.runs.using, "composite");
  assert.equal(action.runs.steps[0].env.GH_TOKEN, "${{ github.token }}");
  assert.equal(
    action.runs.steps[0].env.DEFAULT_BRANCH,
    "${{ github.event.repository.default_branch }}",
  );

  const directory = mkdtempSync(join(tmpdir(), "delivery-admission-"));
  t.after(() => rmSync(directory, { force: true, recursive: true }));
  const output = join(directory, "outputs");
  const child = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("./action.mjs", import.meta.url))],
    {
      encoding: "utf8",
      env: {
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_OUTPUT: output,
        GITHUB_REF: "refs/pull/2/merge",
      },
    },
  );
  assert.equal(child.status, 0, child.stderr);
  assert.equal(readFileSync(output, "utf8"), "state=absent\n");
});

test("admits the exact push actor and lightweight marker without requiring main to stay at that SHA", async () => {
  const { delays, reads, state } = await classify({}, [ref(marker, sha)]);
  assert.equal(state, "admitted");
  assert.deepEqual(delays, []);
  assert.equal(reads.length, 1);
  assert.equal(reads[0][0], apiRoot + marker);
  assert.equal(reads[0][1].method, "GET");
  assert.equal(reads[0][1].redirect, "error");
  assert.equal(reads[0][1].headers.Authorization, "Bearer fixture-token");
  assert.ok(reads[0][1].signal instanceof AbortSignal);
});

test("treats other events and refs as absent without accessing the API", async () => {
  for (const input of [
    { GITHUB_EVENT_NAME: "pull_request" },
    { GITHUB_EVENT_NAME: "workflow_dispatch" },
    { GITHUB_REF: "refs/heads/other" },
    { GITHUB_REF: "refs/tags/delivery-kit-admitted/" + sha },
    { DEFAULT_BRANCH: "trunk" },
  ]) {
    assert.deepEqual(await classify(input, []), { delays: [], reads: [], state: "absent" });
  }
});

test("follows the repository's default branch", async () => {
  const trunk = { DEFAULT_BRANCH: "release/trunk", GITHUB_REF: "refs/heads/release/trunk" };
  assert.equal((await classify(trunk, [ref(marker, sha)])).state, "admitted");
  const missing = { ok: false, status: 404 };
  const absent = await classify({ ...trunk, GITHUB_ACTOR_ID: "19" }, [
    missing,
    ref("heads/release/trunk", sha),
  ]);
  assert.equal(absent.state, "absent");
  assert.equal(absent.reads[1][0], apiRoot + "heads/release/trunk");
});

test("retries visibility only for the authorized actor and requires positive evidence of absence", async () => {
  const missing = { ok: false, status: 404 };
  const eventually = await classify({}, [missing, missing, ref(marker, sha)]);
  assert.equal(eventually.state, "admitted");
  assert.deepEqual(eventually.delays, [5_000, 5_000]);

  const absent = await classify({}, [...Array(7).fill(missing), ref(main, otherSha)]);
  assert.equal(absent.state, "absent");
  assert.equal(absent.delays.length, 6);
  assert.deepEqual(
    absent.reads.map(([url]) => url),
    [...Array(7).fill(apiRoot + marker), apiRoot + main],
  );

  const otherActor = await classify({ GITHUB_ACTOR_ID: "19" }, [missing, ref(main, sha)]);
  assert.equal(otherActor.state, "absent");
  assert.deepEqual(otherActor.delays, []);
  assert.equal(otherActor.reads.length, 2);
});

test("a wrong actor, wrong present ref, annotated tag or different SHA cannot suppress the local build", async () => {
  for (const [input, response] of [
    [{ GITHUB_ACTOR_ID: "19" }, ref(marker, sha)],
    [{}, ref(marker + "-suffix", sha)],
    [{}, ref(marker, sha, "tag")],
    [{}, ref(marker, otherSha)],
  ]) {
    const { delays, reads, state } = await classify(input, [response]);
    assert.equal(state, "indeterminate");
    assert.deepEqual(delays, []);
    assert.equal(reads.length, 1);
  }
});

test("API and visibility errors produce indeterminate without leaking error text", async () => {
  takeCauses();
  for (const response of [
    { ok: false, status: 403 },
    { ok: false, status: 429 },
    { ok: false, status: 500 },
    new Error("fixture transport failure"),
    {
      json: async () => {
        throw new Error("fixture invalid JSON");
      },
      ok: true,
    },
  ]) {
    const { delays, reads, state } = await classify({}, [response]);
    assert.equal(state, "indeterminate");
    assert.deepEqual(delays, []);
    assert.equal(reads.length, 1);
  }
  const prefix = "Delivery admission indeterminate: ";
  assert.deepEqual(takeCauses(), [
    prefix + "the admission ref read returned HTTP 403.",
    prefix + "the admission ref read returned HTTP 429.",
    prefix + "the admission ref read returned HTTP 500.",
    prefix + "the admission API read failed (Error).",
    prefix + "the admission API read failed (Error).",
  ]);

  const missing = { ok: false, status: 404 };
  for (const mainResponse of [missing, ref("heads/unexpected", sha), ref(main, sha, "tag")]) {
    const { state } = await classify({ GITHUB_ACTOR_ID: "19" }, [missing, mainResponse]);
    assert.equal(state, "indeterminate");
  }
  assert.deepEqual(takeCauses(), [
    prefix + "the default branch ref read returned HTTP 404.",
    prefix + "the default branch ref read returned no commit.",
    prefix + "the default branch ref read returned no commit.",
  ]);
});

test("missing or malformed identity and API configuration fail before any request", async () => {
  takeCauses();
  for (const input of [
    { ADMISSION_ACTOR_ID: "" },
    { DEFAULT_BRANCH: "" },
    { DEFAULT_BRANCH: "../main" },
    { GH_TOKEN: "" },
    { GITHUB_ACTOR_ID: "" },
    { GITHUB_API_URL: "http://api.example.invalid" },
    { GITHUB_API_URL: "https://user:password@api.example.invalid" },
    { GITHUB_REF: "" },
    { GITHUB_REPOSITORY: "owner/.." },
    { GITHUB_SHA: "0".repeat(40) },
  ]) {
    assert.deepEqual(await classify(input, []), { delays: [], reads: [], state: "indeterminate" });
  }
  const logged = takeCauses();
  assert.equal(logged.length, 10);
  assert.ok(logged.every((line) => !line.includes("fixture-token") && !line.includes("password")));
  assert.equal(logged[1], "Delivery admission indeterminate: missing or malformed DEFAULT_BRANCH.");
  assert.equal(logged[3], "Delivery admission indeterminate: missing or malformed GH_TOKEN.");
});
