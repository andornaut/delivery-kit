import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  authorizeSelectedDelivery,
  DELIVERY_ADMISSION_PIN,
  deliveryKitBuildSha256,
} from "./role-admission.ts";

const epoch = "a871a21c-9747-4e17-8c8b-7cdb4cfbd203";
const openSha256 = "a".repeat(64);
const companionBuild = "b".repeat(64);
const app = "example";
const role = "example/tech";
const conversation = "8cf52e2b-eeab-48a9-b37d-7d054cddc03c";
const stub = "// fixture\n";

function put(root: string, path: string, content: string): void {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function fixture(root: string) {
  const packageRoot = join(root, "delivery-kit");
  for (const path of ["dist/cli.js", "dist/role-admission.js", "adapters/coordination-kit.mjs"]) {
    put(packageRoot, path, stub);
  }
  const companion = join(root, "node_modules/@andornaut/coordination-kit");
  put(
    companion,
    "package.json",
    JSON.stringify({ name: "@andornaut/coordination-kit", type: "module" }),
  );
  put(companion, "dist/cli.js", stub);
  put(
    companion,
    "dist/shared.js",
    `export let admitted = false;
    export async function withRoleAdmissionV1(binding, run) {
      if (binding.consumer !== "deliveryKit") throw new Error("wrong outer admission");
      admitted = true;
      try { return await run(); } finally { admitted = false; }
    }`,
  );
  put(
    companion,
    "dist/store.js",
    `import { admitted } from "./shared.js";
    export async function readRoleSuccessorRegistryV1(provider, input, binding, revision) {
      if (!admitted || binding.consumer !== "coordinationKit" || revision !== null ||
          binding.buildSha256 !== "${companionBuild}") throw new Error("wrong registry admission");
      return provider.current(input);
    }`,
  );
  put(root, ".coordination-kit/registry.json", '{"schema":2}');
  put(
    root,
    DELIVERY_ADMISSION_PIN,
    JSON.stringify({
      buildSha256: deliveryKitBuildSha256(packageRoot),
      directory: root,
      epoch,
      openSha256,
      schema: 1,
    }),
  );
  const record = {
    conversation,
    effectiveHarness: "codex",
    ownership: "active",
    phase: "running",
    publicName: role,
  };
  const registry = {
    epoch,
    openSha256,
    operations: { [app]: { busOwner: role } },
    roles: { [role]: record },
    schema: 1,
  };
  const owner = {
    buildSha256: companionBuild,
    input: { cutover: { root } },
    provider: { current: () => registry },
    verifyPackage: () => ({
      distSha256: createHash("sha256").update(stub).digest("hex"),
      version: "13.1.0",
    }),
  };
  return { owner, packageRoot, record };
}

describe("selected delivery authorization", () => {
  let root: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "dk-selected-authority-")));
  });

  afterEach(() => {
    rmSync(root, { force: true, recursive: true });
  });

  it("resolves the effective bus owner under admission with a schema-2 selector", async () => {
    const { owner, packageRoot } = fixture(root);
    await expect(
      authorizeSelectedDelivery(root, packageRoot, owner, app, { CODEX_THREAD_ID: conversation }),
    ).resolves.toBeUndefined();
  });

  it("refuses a held role, the wrong native binding and a foreign owner workspace", async () => {
    const { owner, packageRoot, record } = fixture(root);
    await expect(
      authorizeSelectedDelivery(root, packageRoot, owner, app, {
        CLAUDE_CODE_SESSION_ID: conversation,
      }),
    ).rejects.toThrow("active selected bus owner");
    record.phase = "source-held";
    const env = { CODEX_THREAD_ID: conversation };
    await expect(authorizeSelectedDelivery(root, packageRoot, owner, app, env)).rejects.toThrow(
      "active selected bus owner",
    );
    owner.input.cutover.root = dirname(root);
    await expect(authorizeSelectedDelivery(root, packageRoot, owner, app, env)).rejects.toThrow(
      "owner workspace mismatch",
    );
  });
});
