// Removal of sealed deployment payloads that earlier releases retained for a local upload.
import { chmodSync, lstatSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

import { fsyncDirectory } from "@andornaut/coordination-kit/build/shared";

const DIGEST = /^[a-f0-9]{64}$/u;
const MODE = 0o777;

function directory(path: string): boolean {
  const parent = dirname(path);
  if (parent !== path && !directory(parent)) {
    return false;
  }
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined) {
    return false;
  }
  if (!stat.isDirectory()) {
    throw new Error(`Unsafe payload directory: ${path}`);
  }
  return true;
}

function checkedDigest(digest: string): string {
  if (!DIGEST.test(digest) || digest.length !== 64) {
    throw new Error("Invalid payload digest");
  }
  return digest;
}

function removeTree(path: Buffer | string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined) {
    return;
  }
  if (!stat.isDirectory()) {
    unlinkSync(path);
    return;
  }
  // A sealed payload may preserve read-only directory modes from the gate.
  if ((stat.mode & 0o700) !== 0o700) {
    chmodSync(path, (stat.mode & MODE) | 0o700);
  }
  const prefix = Buffer.concat([Buffer.from(path), Buffer.from(sep)]);
  for (const child of readdirSync(path, { encoding: "buffer" })) {
    removeTree(Buffer.concat([prefix, child]));
  }
  rmdirSync(path);
}

/** The caller must first exclude all active references to the digest. */
export function removePayload(deployDir: string, digest: string): void {
  const output = resolve(deployDir, "payloads");
  const path = join(output, checkedDigest(digest));
  if (directory(path)) {
    removeTree(path);
    fsyncDirectory(output);
  }
}
