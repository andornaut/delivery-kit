import { basename, isAbsolute, realpathSync } from "node:path";
import { parseArgs } from "node:util";

import {
  EXIT_INVALID,
  EXIT_OK,
  EXIT_USAGE,
  type Handler,
  SHA_PATTERN,
} from "@andornaut/coordination-kit/build/shared";

import { git, spawnExec } from "../lib/exec.ts";
import { packCiPayload } from "../runner/post-push/ci-payload.ts";
import { SPECS } from "./spec.ts";

export const packCiDeploy: Handler = async (io, root, args) => {
  const { values } = parseArgs({
    args: [...args],
    options: SPECS["pack-ci-deploy"].options,
  });
  const { output, sha } = values;
  if (
    sha === undefined ||
    !SHA_PATTERN.test(sha) ||
    output === undefined ||
    !isAbsolute(output) ||
    basename(output) !== "delivery-kit-payload.tar.gz"
  ) {
    io.err("delivery-kit: supply a full SHA and an absolute delivery-kit-payload.tar.gz path\n");
    return EXIT_USAGE;
  }
  const work = realpathSync(root);
  const revision = await git(spawnExec, work, ["rev-parse", "--verify", "HEAD"]);
  const status = await git(spawnExec, work, ["status", "--porcelain=v1", "--untracked-files=no"]);
  if (revision !== sha || status !== "") {
    io.err(
      "delivery-kit: CI pack requires the exact requested SHA and a clean tracked source tree\n",
    );
    return EXIT_INVALID;
  }
  await packCiPayload(work, sha, output);
  io.out(`delivery-kit: packed CI deployment for ${sha}\n`);
  return EXIT_OK;
};
