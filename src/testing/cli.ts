// Run the CLI in process and capture its exit code and output.
import { main } from "../cli.ts";
import type { Io } from "../lib/cli.ts";

interface CliResult {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

/** Run `main` with the given working directory (default /nonexistent), entry and environment. */
export async function invokeWith(
  io: Partial<Pick<Io, "cwd" | "entry" | "env" | "platform">>,
  ...argv: string[]
): Promise<CliResult> {
  let out = "";
  let err = "";
  const code = await main(
    {
      cwd: io.cwd ?? "/nonexistent",
      ...(io.entry === undefined ? {} : { entry: io.entry }),
      ...(io.platform === undefined ? {} : { platform: io.platform }),
      env: io.env ?? {},
      err: (text) => (err += text),
      out: (text) => (out += text),
    },
    argv,
  );
  return { code, err, out };
}

/**
 * Run `main` against the workspace `workspace`, with an empty environment and JSON output
 * unless `argv` names a format.
 */
export function runAt(workspace: string, ...argv: string[]): Promise<CliResult> {
  const format = argv.some((word) => word.startsWith("--format")) ? [] : ["--format", "json"];
  return invokeWith({}, "--workspace", workspace, ...format, ...argv);
}
