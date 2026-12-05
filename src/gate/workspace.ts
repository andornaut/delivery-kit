// Copy verified source into the container and gate results back into the worktree.
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import type { Exec } from "../lib/exec.ts";
import { diagnostic, docker } from "./container.ts";
import {
  approvedGateConfigBlob,
  GATE_CONFIG_SCRIPT,
  GATE_GIT_CONTEXT,
  GATE_GIT_ENV,
  GATE_IDENTITY_SCRIPT,
  GATE_VERIFY_IDENTITY_SCRIPT,
  type GateIdentity,
} from "./identity.ts";

/** The container paths: the read-only checkout, its copy and the step logs. */
export const GATE_WORK = "/tmp/work";
export const GATE_LOGS = "/tmp/gate-logs";
export const GATE_SOURCE = "/src";

/** Tools the gate image provides besides sh, for the copy, the loopback check and step logs. */
const GATE_TOOLS = ["git", "tar", "ls", "tail"] as const;
/** COPY_SCRIPT exit statuses: a required tool is missing (named on stdout), or the tree differs. */
const MISSING_TOOL = 3;
const TREE_MISMATCH = 4;

// Probe the image's tools, copy the read-only checkout (without its .git link) and confirm the
// copy is the commit's tree.
const COPY_SCRIPT = [
  [
    `for tool in ${GATE_TOOLS.join(" ")}; do`,
    `command -v "$tool" >/dev/null 2>&1 || { echo "$tool"; exit ${MISSING_TOOL}; };`,
    "done",
  ].join(" "),
  GATE_GIT_ENV,
  `mkdir -p ${GATE_WORK} ${GATE_LOGS}`,
  `tar -C ${GATE_SOURCE} --exclude=./.git -cf - . | tar -x -C ${GATE_WORK}`,
  `cd ${GATE_WORK}`,
  "git init -q --template=",
  GATE_GIT_CONTEXT,
  "git add -A -f",
  "actual=$(git write-tree)",
  "rm -rf .git",
  `{ test "$actual" = "$EXPECTED_TREE" || exit ${TREE_MISMATCH}; }`,
].join(" && ");

/** Copy the checkout in; the reason it could not, or undefined. */
export async function stageGateSource(
  exec: Exec,
  image: string,
  name: string,
  identity: GateIdentity,
): Promise<string | undefined> {
  const tree = identity.manifest.tree;
  const copy = await docker(exec, [
    "exec",
    "-e",
    `EXPECTED_TREE=${tree}`,
    name,
    "sh",
    "-c",
    COPY_SCRIPT,
  ]);
  if (copy.status === 0) {
    const transferred = await docker(exec, [
      "cp",
      "--quiet",
      identity.archive,
      `${name}:/tmp/gate-source-identity.tar`,
    ]);
    if (transferred.status !== 0) {
      return `copying fresh gate source identity failed: ${diagnostic(transferred)}`;
    }
    return verifyGateSource(exec, name, identity, GATE_IDENTITY_SCRIPT);
  }
  if (copy.status === MISSING_TOOL) {
    const tool = copy.stdout.trim() || "required tool";
    return `the gate image ${image} has no ${tool}; it needs sh, ${GATE_TOOLS.join(", ")}`;
  }
  if (copy.status === TREE_MISMATCH) {
    return "gate container copy of the checkout does not match the departure commit";
  }
  return `copying the checkout into the gate container failed: ${diagnostic(copy)}`;
}

/** Verify exact metadata and actual source without rewriting either. */
export async function verifyGateSource(
  exec: Exec,
  name: string,
  identity: GateIdentity,
  script = GATE_VERIFY_IDENTITY_SCRIPT,
): Promise<string | undefined> {
  let configBlob = identity.configBlob;
  if (script === GATE_VERIFY_IDENTITY_SCRIPT) {
    const configuration = await docker(exec, [
      "exec",
      "-e",
      `EXPECTED_COMMIT=${identity.manifest.commit}`,
      "-e",
      `EXPECTED_TREE=${identity.manifest.tree}`,
      name,
      "sh",
      "-c",
      GATE_CONFIG_SCRIPT,
    ]);
    const approved =
      configuration.status === 0 ? approvedGateConfigBlob(configuration.stdout) : undefined;
    if (approved === undefined) {
      return "gate source identity validation failed: unsafe or unavailable Git configuration";
    }
    configBlob = approved;
  }
  const verified = await docker(exec, [
    "exec",
    "-e",
    `EXPECTED_COMMIT=${identity.manifest.commit}`,
    "-e",
    `EXPECTED_TREE=${identity.manifest.tree}`,
    "-e",
    `EXPECTED_ARCHIVE_BLOB=${identity.archiveBlob}`,
    "-e",
    `EXPECTED_OBJECTS_BLOB=${identity.objectsBlob}`,
    "-e",
    `EXPECTED_CONFIG_BLOB=${configBlob}`,
    name,
    "sh",
    "-c",
    script,
  ]);
  return verified.status === 0
    ? undefined
    : `gate source identity validation failed: ${diagnostic(verified)}`;
}

/** The build outputs a passing, verified gate copies back into the scratch worktree. */
const GATE_OUTPUTS = ["dist", "node_modules"] as const;

/** Copy step logs and, after a verified pass, the build outputs. */
export async function copyGateResults(
  exec: Exec,
  name: string,
  built: boolean,
  destination: { readonly logs: string; readonly work: string },
): Promise<void> {
  await docker(exec, ["cp", "--quiet", `${name}:${GATE_LOGS}/.`, destination.logs]);
  if (!built) {
    return;
  }
  for (const output of GATE_OUTPUTS) {
    const path = `${GATE_WORK}/${output}`;
    // eslint-disable-next-line no-await-in-loop
    if ((await docker(exec, ["exec", name, "test", "-d", path])).status !== 0) {
      continue;
    }
    mkdirSync(join(destination.work, output), { recursive: true });
    // eslint-disable-next-line no-await-in-loop
    const copied = await docker(exec, [
      "cp",
      "--quiet",
      `${name}:${path}/.`,
      join(destination.work, output),
    ]);
    if (copied.status !== 0) {
      throw new Error(`docker cp of ${output}/ failed: ${copied.stderr.trim()}`);
    }
  }
}
