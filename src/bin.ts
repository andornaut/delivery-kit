#!/usr/bin/env node
// The bundled dist/cli.js entry point.
import { fileURLToPath, pathToFileURL } from "node:url";

import { main, pinnedCli } from "./cli.ts";

const entry = fileURLToPath(import.meta.url);
const argv = process.argv.slice(2);
const pinned = pinnedCli({ cwd: process.cwd(), entry, env: process.env }, argv);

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
  );
} else {
  // The root's own copy runs in this process, with the same arguments and streams. Releases up to
  // 31.0.0 read their own path, which the runner starts and records, from argv[1].
  process.argv[1] = pinned;
  // eslint-disable-next-line no-restricted-syntax -- the path is known only at run time
  await import(pathToFileURL(pinned).href);
}
