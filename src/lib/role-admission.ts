import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

import { fileSha256 } from "./files.ts";
import { CANONICAL_UUID, isRecord } from "./values.ts";

export const DELIVERY_ADMISSION_PIN = ".coordination-kit/delivery-kit-admission.json";

const buildFiles = [
  "dist/cli.js",
  "adapters/coordination-kit.mjs",
  "dist/role-admission.js",
] as const;
const sha256 = /^(?!0{64}$)[a-f0-9]{64}$/;

interface AdmissionPin {
  readonly directory: string;
  readonly epoch: string;
  readonly openSha256: string;
  readonly buildSha256: string;
}

interface CompanionIdentity {
  readonly version: string;
  readonly distSha256: string;
}

/** Supplied by the deployment owner, independent of the open admission record. */
export interface SuccessorOwner {
  readonly buildSha256: string;
  readonly input: unknown;
  readonly nativeProvider?: unknown;
  readonly provider: unknown;
  readonly verifyPackage: (packageRoot: string) => CompanionIdentity;
}

interface CommandResult {
  readonly code: number;
  readonly stderr: string;
  readonly stdout: string;
}

type Admit = <T>(
  binding: AdmissionPin & { readonly consumer: "deliveryKit" },
  run: () => Promise<T> | T,
) => Promise<T>;

function packageFile(root: string, name: string): string {
  const file = join(root, name);
  if (!lstatSync(file).isFile() || realpathSync(file) !== file) {
    throw new Error(`Invalid role admission package file: ${name}`);
  }
  return file;
}

/** Hash path, byte count and raw bytes in the fixed order above. */
export function deliveryKitBuildSha256(packageRoot: string): string {
  const root = realpathSync(packageRoot);
  const digest = createHash("sha256");
  for (const file of buildFiles) {
    const bytes = readFileSync(packageFile(root, file));
    digest.update(`${file}\0${bytes.length}\0`).update(bytes);
  }
  return digest.digest("hex");
}

function readPin(workspace: string): AdmissionPin | undefined {
  const file = join(workspace, DELIVERY_ADMISSION_PIN);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat === undefined) {
    return undefined;
  }
  if (!stat.isFile() || stat.nlink !== 1 || realpathSync(file) !== file) {
    throw new Error("Invalid Delivery Kit role admission pin file");
  }
  let pin: unknown;
  try {
    pin = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Error("Invalid Delivery Kit role admission pin");
  }
  if (
    !isRecord(pin) ||
    Object.keys(pin).length !== 5 ||
    pin.schema !== 1 ||
    typeof pin.directory !== "string" ||
    !isAbsolute(pin.directory) ||
    typeof pin.epoch !== "string" ||
    !CANONICAL_UUID.test(pin.epoch) ||
    typeof pin.openSha256 !== "string" ||
    !sha256.test(pin.openSha256) ||
    typeof pin.buildSha256 !== "string" ||
    !sha256.test(pin.buildSha256)
  ) {
    throw new Error("Invalid Delivery Kit role admission pin");
  }
  const { buildSha256, directory, epoch, openSha256 } = pin;
  return { buildSha256, directory, epoch, openSha256 };
}

function coordinationKitRoot(workspace: string): string {
  // Resolve this workspace's installation, including its managed package symlink.
  const root = realpathSync(join(workspace, "node_modules/@andornaut/coordination-kit"));
  const manifest: unknown = JSON.parse(readFileSync(packageFile(root, "package.json"), "utf8"));
  if (!isRecord(manifest) || manifest.name !== "@andornaut/coordination-kit") {
    throw new Error("Invalid workspace Coordination Kit package");
  }
  return root;
}

async function installedAdmission(root: string): Promise<Admit> {
  const entry = pathToFileURL(packageFile(root, "dist/shared.js")).href;
  // eslint-disable-next-line no-restricted-syntax -- Enrolled workspaces load their installed admission runtime.
  const shared: unknown = await import(entry);
  if (!isRecord(shared) || typeof shared.withRoleAdmissionV1 !== "function") {
    throw new Error("Workspace Coordination Kit does not support role admission");
  }
  return shared.withRoleAdmissionV1 as Admit;
}

function checkBuild(packageRoot: string, pin: AdmissionPin): void {
  if (deliveryKitBuildSha256(packageRoot) !== pin.buildSha256) {
    throw new Error("Delivery Kit role admission build pin mismatch");
  }
}

/** Enter admission before invoking any managed operation and await its final receipt. */
export async function withDeliveryAdmission<T>(
  workspaceRoot: string,
  packageRoot: string,
  run: () => Promise<T> | T,
): Promise<T> {
  const workspace = realpathSync(workspaceRoot);
  const pin = readPin(workspace);
  if (pin === undefined) {
    return run();
  }

  checkBuild(packageRoot, pin);
  const admit = await installedAdmission(coordinationKitRoot(workspace));
  return admit({ ...pin, consumer: "deliveryKit" }, run);
}

/** Use the selected-generation dispatcher and hold DK admission through the final reply. */
export async function runDeliverySuccessor<T>(
  workspaceRoot: string,
  packageRoot: string,
  owner: SuccessorOwner,
  argv: readonly string[],
  reply: (result: CommandResult) => Promise<T> | T,
): Promise<T> {
  return dispatchDeliverySuccessor(workspaceRoot, packageRoot, owner, argv, reply);
}

export async function dispatchDeliverySuccessor<T>(
  workspaceRoot: string,
  packageRoot: string,
  owner: SuccessorOwner,
  argv: readonly string[],
  reply: (result: CommandResult) => Promise<T> | T,
  assertCurrent?: () => void,
  signal?: AbortSignal,
): Promise<T> {
  const args = [...argv];
  const [command, verb, selector, app, option, slot] = args;
  const probe = command === "--version" && verb === "--json" && args.length === 2;
  if (
    !probe &&
    !(
      selector === "--app" &&
      app &&
      ((command === "events" && verb === "ingest" && args.length === 4) ||
        (command === "review" &&
          verb === "deliver" &&
          option === "--slot" &&
          slot &&
          args.length === 6))
    )
  ) {
    throw new Error("Unsupported selected delivery command");
  }
  return withSelectedDelivery(
    workspaceRoot,
    packageRoot,
    owner,
    async (store, binding, expected) => {
      if (typeof store.runRoleSuccessorV1 !== "function") {
        throw new Error("Workspace Coordination Kit does not support selected delivery");
      }
      signal?.throwIfAborted();
      assertCurrent?.();
      const result: unknown = await store.runRoleSuccessorV1(
        owner.provider,
        owner.input,
        binding,
        args,
        probe ? undefined : owner.nativeProvider,
      );
      if (
        !isRecord(result) ||
        typeof result.code !== "number" ||
        typeof result.stderr !== "string" ||
        typeof result.stdout !== "string"
      ) {
        throw new Error("Invalid selected Coordination Kit response");
      }
      const { code, stderr, stdout } = result;
      if (code === 0) {
        const output: unknown = JSON.parse(stdout);
        const identity = probe ? output : isRecord(output) ? output.cli : undefined;
        if (
          !isRecord(identity) ||
          identity.version !== expected.version ||
          identity.distSha256 !== expected.distSha256
        ) {
          throw new Error("Selected Coordination Kit response identity mismatch");
        }
      }
      assertCurrent?.();
      return reply({ code, stderr, stdout });
    },
  );
}

export function authorizeSelectedDelivery(
  workspaceRoot: string,
  packageRoot: string,
  owner: SuccessorOwner,
  app: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  return withSelectedDelivery(workspaceRoot, packageRoot, owner, async (store, binding) => {
    if (typeof store.readRoleSuccessorRegistryV1 !== "function") {
      throw new Error("Workspace Coordination Kit lacks selected delivery authorization");
    }
    const registry: unknown = await store.readRoleSuccessorRegistryV1(
      owner.provider,
      owner.input,
      binding,
      null,
    );
    if (
      !isRecord(registry) ||
      registry.schema !== 1 ||
      registry.epoch !== binding.epoch ||
      registry.openSha256 !== binding.openSha256 ||
      !isRecord(registry.operations) ||
      !isRecord(registry.roles)
    ) {
      throw new Error("Invalid selected delivery registry response");
    }
    const operation = Object.hasOwn(registry.operations, app)
      ? registry.operations[app]
      : undefined;
    const role = isRecord(operation) ? operation.busOwner : undefined;
    const matches = Object.entries(registry.roles).filter(([, record]) => {
      if (!isRecord(record)) {
        return false;
      }
      const nativeId =
        record.effectiveHarness === "codex"
          ? env.CODEX_THREAD_ID
          : record.effectiveHarness === "claude"
            ? env.CLAUDE_CODE_SESSION_ID
            : undefined;
      return typeof nativeId === "string" && nativeId !== "" && record.conversation === nativeId;
    });
    const [match] = matches;
    if (
      typeof role !== "string" ||
      matches.length !== 1 ||
      match?.[0] !== role ||
      !isRecord(match[1]) ||
      match[1].publicName !== role ||
      match[1].ownership !== "active" ||
      match[1].phase === "held" ||
      match[1].phase === "source-held"
    ) {
      throw new Error(`app ${app} requires its active selected bus owner`);
    }
  });
}

async function withSelectedDelivery<T>(
  workspaceRoot: string,
  packageRoot: string,
  owner: SuccessorOwner,
  run: (
    store: Record<string, unknown>,
    binding: AdmissionPin & { readonly consumer: "coordinationKit" },
    expected: CompanionIdentity,
  ) => Promise<T>,
): Promise<T> {
  const workspace = realpathSync(workspaceRoot);
  if (
    !isRecord(owner.input) ||
    !isRecord(owner.input.cutover) ||
    owner.input.cutover.root !== workspace
  ) {
    throw new Error("Selected delivery owner workspace mismatch");
  }
  const pin = readPin(workspace);
  if (pin === undefined || !sha256.test(owner.buildSha256)) {
    throw new Error("Selected delivery requires independently pinned DK and CK builds");
  }
  checkBuild(packageRoot, pin);
  const root = coordinationKitRoot(workspace);
  const expected = owner.verifyPackage(root);
  if (fileSha256(packageFile(root, "dist/cli.js")) !== expected.distSha256) {
    throw new Error("Selected Coordination Kit companion CLI digest mismatch");
  }
  const admit = await installedAdmission(root);
  return admit({ ...pin, consumer: "deliveryKit" }, async () => {
    const entry = pathToFileURL(packageFile(root, "dist/store.js")).href;
    // eslint-disable-next-line no-restricted-syntax -- Selected delivery uses the verified CK store.
    const store: unknown = await import(entry);
    if (!isRecord(store)) {
      throw new Error("Invalid selected Coordination Kit store");
    }
    return run(
      store,
      { ...pin, buildSha256: owner.buildSha256, consumer: "coordinationKit" },
      expected,
    );
  });
}
