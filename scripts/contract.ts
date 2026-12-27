// Native standalone contracts using the root manifest.
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { isMain, node, workerArguments } from "./run.ts";

if (isMain(import.meta.url)) {
  try {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const args = process.argv.slice(2),
      contracts = join(root, "tests/contract");
    const workers = workerArguments(args);
    node(root, "scripts/build.mjs");
    node(contracts, join(root, "node_modules/typescript-7/bin/tsc"));
    node(contracts, join(root, "node_modules/vitest/vitest.mjs"), ["run", ...workers]);
  } catch (error) {
    console.error("contract: " + (error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  }
}
