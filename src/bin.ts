#!/usr/bin/env node
// The bundled dist/cli.js entry point.
import { fileURLToPath, pathToFileURL } from "node:url";

import { main, pinnedCli, searchOf } from "./cli.ts";
import { EXIT_INVALID } from "./lib/cli.ts";

const entry = fileURLToPath(import.meta.url);
const argv = process.argv.slice(2);
const search = searchOf({ cwd: process.cwd(), env: process.env }, argv);
const pinned = pinnedCli(entry, argv, search);

if (pinned === undefined) {
  let unwritten = false;
  process.stdout.on("error", ({ code: cause, message }: NodeJS.ErrnoException) => {
    // A reader such as `head` has all that it wants.
    if (cause === "EPIPE" || unwritten) {
      return;
    }
    unwritten = true;
    process.exitCode = EXIT_INVALID;
    process.stderr.write(`delivery-kit: the output could not be written (${cause ?? message})\n`);
  });
  // Nothing is left to report it on.
  process.stderr.on("error", () => undefined);
  const code = await main(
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
  process.exitCode = unwritten ? EXIT_INVALID : code;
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
