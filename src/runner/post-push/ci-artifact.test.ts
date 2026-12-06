import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { delimiter, join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { type Exec, type ExecSpec, spawnExec } from "../../lib/exec.ts";
import { makeGame, ok, testContext } from "../../testing/game.ts";
import { type CiArtifactPointer, downloadCiArtifact, findCiArtifact } from "./ci-artifact.ts";

const SHA = "c".repeat(40);
const ZIP = Buffer.from("504b0506000000000000000000000000000000000000", "hex");
const DIGEST = createHash("sha256").update(ZIP).digest("hex");
const POINTER: CiArtifactPointer = {
  attempt: 2,
  digest: DIGEST,
  id: 31,
  runId: 12,
  size: ZIP.length,
};
const GAME = { full_name: "Fixture/Game", id: 4 };
const RUN = {
  conclusion: "success",
  event: "push",
  head_branch: "main",
  head_repository: GAME,
  head_sha: SHA,
  id: POINTER.runId,
  path: ".github/workflows/delivery-artifact.yml@main",
  repository: GAME,
  run_attempt: POINTER.attempt,
  run_number: 7,
  status: "completed",
};
const ARTIFACT = {
  archive_download_url: "https://example.invalid/untrusted",
  digest: `sha256:${DIGEST.toUpperCase()}`,
  expired: false,
  id: POINTER.id,
  name: `delivery-kit-deploy-${SHA}-${POINTER.attempt}`,
  size_in_bytes: POINTER.size,
  workflow_run: {
    head_branch: "main",
    head_repository_id: GAME.id,
    head_sha: SHA,
    id: POINTER.runId,
    repository_id: GAME.id,
  },
};

const scratch: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const base of scratch.splice(0)) {
    rmSync(base, { force: true, recursive: true });
  }
});

function setup(exec: Exec = spawnExec) {
  const test = makeGame((config) => {
    config.git!.github = "fixture/game";
  });
  scratch.push(test.base);
  return { base: test.base, context: testContext(test, { exec }) };
}

function metadata(runs: unknown[], artifacts: unknown[] = [ARTIFACT]) {
  const next = [
    { total_count: runs.length, workflow_runs: runs },
    { artifacts, total_count: artifacts.length },
  ];
  const calls: ExecSpec[] = [];
  const { context } = setup(async (spec) => {
    calls.push(spec);
    return ok(JSON.stringify(next.shift()));
  });
  return { calls, context };
}

describe("CI artifact discovery", () => {
  it("selects the newest exact push and its current attempt from fixed API paths", async () => {
    const foreign = { full_name: "another/game", id: 5 };
    const { calls, context } = metadata(
      [
        { ...RUN, id: 888, run_attempt: 1, run_number: 6 },
        { ...RUN, head_repository: foreign, id: 81, run_number: 8 },
        { ...RUN, head_branch: "release", id: 82, run_number: 9 },
        { ...RUN, event: "pull_request", id: 83, run_number: 10 },
        { ...RUN, head_sha: "d".repeat(40), id: 84, run_number: 11 },
        {
          ...RUN,
          id: 85,
          path: ".github/workflows/delivery-artifact.yml@refs/tags/main",
          run_number: 12,
        },
        { ...RUN, id: 86, path: ".github/workflows/other.yml@main", run_number: 13 },
        RUN,
      ],
      [ARTIFACT, { ...ARTIFACT, id: 30, name: `delivery-kit-deploy-${SHA}-1` }],
    );
    await expect(findCiArtifact(context, SHA)).resolves.toEqual(POINTER);
    expect(calls.map(({ args, command }) => [command, ...args])).toEqual([
      [
        "gh",
        "api",
        "--hostname",
        "github.com",
        "--method",
        "GET",
        "repos/fixture/game/actions/workflows/delivery-artifact.yml/runs?" +
          `branch=main&event=push&head_sha=${SHA}&per_page=100`,
      ],
      [
        "gh",
        "api",
        "--hostname",
        "github.com",
        "--method",
        "GET",
        `repos/fixture/game/actions/runs/12/artifacts?name=delivery-kit-deploy-${SHA}-2&per_page=100`,
      ],
    ]);
  });

  it.each([
    { conclusion: null, status: "queued" },
    { conclusion: "failure", status: "completed" },
    { id: Number.MAX_SAFE_INTEGER + 1 },
  ])("refuses to fall back when the newest run is unusable (%j)", async (patch) => {
    const { calls, context } = metadata([RUN, { ...RUN, id: 32, run_number: 8, ...patch }]);
    await expect(findCiArtifact(context, SHA)).rejects.toThrow(/CI artifact workflow run/u);
    expect(calls).toHaveLength(1);
  });

  it.each([
    { artifacts: [], title: "missing artifact" },
    { artifacts: [{ ...ARTIFACT, name: `delivery-kit-deploy-${SHA}-1` }], title: "older attempt" },
    { artifacts: [{ ...ARTIFACT, expired: true }], title: "expired artifact" },
    { artifacts: [ARTIFACT, { ...ARTIFACT, id: 32 }], title: "duplicate name" },
    { artifacts: [{ ...ARTIFACT, digest: DIGEST }], title: "bare API digest" },
    { artifacts: [{ ...ARTIFACT, size_in_bytes: 1024 ** 3 + 1 }], title: "oversize ZIP" },
    { artifacts: [{ ...ARTIFACT, id: 0 }], title: "invalid artifact ID" },
    {
      artifacts: [{ ...ARTIFACT, workflow_run: { ...ARTIFACT.workflow_run, id: 24 } }],
      title: "different producer run",
    },
  ])("refuses $title in the newest run", async ({ artifacts }) => {
    const { calls, context } = metadata([RUN], artifacts);
    await expect(findCiArtifact(context, SHA)).rejects.toThrow(/CI artifact/u);
    expect(calls).toHaveLength(2);
  });

  it("refuses an incomplete cohort", async () => {
    const { context } = setup(async () =>
      ok(JSON.stringify({ total_count: 101, workflow_runs: [RUN] })),
    );
    await expect(findCiArtifact(context, SHA)).rejects.toThrow(/incomplete/u);
  });
});

/** Stand in for the gh executable while exercising the real binary exec and file handling. */
function fakeGh(base: string, script: string): void {
  writeFileSync(join(base, "gh"), `#!${process.execPath}\n${script}\n`, { mode: 0o700 });
  vi.stubEnv("PATH", [base, process.env.PATH ?? ""].join(delimiter));
}

describe("CI artifact download", () => {
  it("streams exact ZIP bytes through gh by immutable ID", async () => {
    const { base, context } = setup();
    const dest = join(base, "artifact.zip");
    fakeGh(
      base,
      `
      const expected = ["api", "--hostname", "github.com", "--method", "GET",
        "repos/fixture/game/actions/artifacts/31/zip"];
      if (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(expected)) process.exit(2);
      process.stdout.write(Buffer.from("${ZIP.toString("hex")}", "hex"));
      `,
    );
    await downloadCiArtifact(context, POINTER, dest);
    expect(readFileSync(dest)).toEqual(ZIP);
    expect(statSync(dest).mode & 0o777).toBe(0o600);
  });

  it.each([
    { bytes: ZIP.subarray(1), diagnostic: /ZIP size/u, title: "short stream" },
    { bytes: Buffer.alloc(ZIP.length), diagnostic: /SHA256/u, title: "digest mismatch" },
    {
      bytes: Buffer.concat([ZIP, Buffer.of(0)]),
      diagnostic: /byte limit/u,
      title: "oversized stream",
    },
  ])("removes its scratch file after a $title", async ({ bytes, diagnostic }) => {
    const { base, context } = setup();
    const dest = join(base, "artifact.zip");
    fakeGh(base, `process.stdout.write(Buffer.from("${bytes.toString("hex")}", "hex"));`);
    await expect(downloadCiArtifact(context, POINTER, dest)).rejects.toThrow(diagnostic);
    expect(existsSync(dest)).toBe(false);
  });

  it("enforces a deadline on the binary gh child", async () => {
    const { base } = setup();
    fakeGh(base, "setInterval(() => {}, 1000);");
    const file = await open(join(base, "artifact.zip"), "wx");
    try {
      await expect(
        spawnExec({
          args: ["api"],
          binaryStdout: { file, maxBytes: ZIP.length },
          command: "gh",
          timeoutMs: 200,
        }),
      ).resolves.toMatchObject({ signal: "SIGKILL", status: null });
    } finally {
      await file.close();
    }
  });

  it("reports authentication refusal without including gh diagnostics", async () => {
    const { base, context } = setup(async () => ({
      status: 4,
      stderr: "untrusted detailed response",
      stdout: "",
    }));
    await expect(findCiArtifact(context, SHA)).rejects.toThrow(
      /^list CI artifact workflow_runs: GitHub authentication or access refused$/u,
    );
    const dest = join(base, "artifact.zip");
    await expect(downloadCiArtifact(context, POINTER, dest)).rejects.toThrow(
      /^download CI artifact: GitHub authentication or access refused$/u,
    );
    expect(existsSync(dest)).toBe(false);
  });

  it("preserves an existing destination symlink and its target", async () => {
    const { base, context } = setup(async () => {
      throw new Error("unexpected API call");
    });
    const target = join(base, "owned");
    const dest = join(base, "artifact.zip");
    writeFileSync(target, "owned");
    symlinkSync(target, dest);
    await expect(downloadCiArtifact(context, POINTER, dest)).rejects.toMatchObject({
      code: "EEXIST",
    });
    expect(readFileSync(dest, "utf8")).toBe("owned");
  });
});
