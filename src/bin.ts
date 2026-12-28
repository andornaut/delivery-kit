#!/usr/bin/env node
// The bundled dist/cli.js entry point.
import { fileURLToPath, pathToFileURL } from "node:url";

import { main, pinnedCli, searchOf } from "./cli.ts";

const entry = fileURLToPath(import.meta.url);
const argv = process.argv.slice(2);
const search = searchOf({ cwd: process.cwd(), env: process.env }, argv);
const pinned = pinnedCli(entry, argv, search);

if (pinned === undefined) {
  process.exitCode = await main(
    {
      cwd: process.cwd(),
      entry,
      env: process.env,
      err: (text) => process.stderr.write(text),
      out: (text) => process.stdout.write(text),
    },
    argv,
    search,
  );
} else {
  // The workspace's own copy runs in this process, with the same arguments and streams. Releases up to
  // 31.0.0 read their own path, which the runner starts and records, from argv[1].
  process.argv[1] = pinned.cli;
  if (pinned.workspace !== undefined) {
    // Every release takes its working directory as the workspace.
    process.chdir(pinned.workspace);
  }
  // eslint-disable-next-line no-restricted-syntax -- the path is known only at run time
  await import(pathToFileURL(pinned.cli).href);
}
