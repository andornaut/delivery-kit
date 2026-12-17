// Copy verified source into the container and the step logs back to the host.
import type { Exec } from "../lib/exec.ts";
import { diagnostic, docker } from "./container.ts";
import {
  approvedGateConfigBlob,
  GATE_CONFIG_SCRIPT,
  GATE_GIT_CONTEXT,
  GATE_GIT_ENV,
  GATE_IDENTITY_SCRIPT,
  GATE_VERIFY_IDENTITY_SCRIPT,
  GATE_WORK,
  type GateIdentity,
} from "./identity.ts";

/** The container paths: the read-only checkout and the step logs; GATE_WORK is the copy. */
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
    return "gate container copy of the checkout does not match the delivery commit";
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

/** Copy the step logs out of the gate container; the cause when the copy failed. */
export async function copyGateLogs(
  exec: Exec,
  name: string,
  logs: string,
): Promise<string | undefined> {
  const copied = await docker(exec, ["cp", "--quiet", `${name}:${GATE_LOGS}/.`, logs]);
  return copied.status === 0 ? undefined : diagnostic(copied);
}
