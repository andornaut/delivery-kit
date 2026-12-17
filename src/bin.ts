#!/usr/bin/env node
// The bundled dist/cli.js entry point.
import { main } from "./cli.ts";

process.exitCode = await main(
  {
    cwd: process.cwd(),
    entry: process.argv[1] ?? "",
    env: process.env,
    err: (text) => process.stderr.write(text),
    out: (text) => process.stdout.write(text),
  },
  process.argv.slice(2),
);
