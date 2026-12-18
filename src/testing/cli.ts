// Run the CLI in process and capture its exit code and output.
import { main } from "../cli.ts";

export interface CliResult {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

/** Run `main` with the given working directory (default /nonexistent), entry and environment. */
export async function invokeWith(
  io: { readonly cwd?: string; readonly entry?: string; readonly env?: NodeJS.ProcessEnv },
  ...argv: string[]
): Promise<CliResult> {
  let out = "";
  let err = "";
  const code = await main(
    {
      cwd: io.cwd ?? "/nonexistent",
      ...(io.entry === undefined ? {} : { entry: io.entry }),
      env: io.env ?? {},
      err: (text) => (err += text),
      out: (text) => (out += text),
    },
    argv,
  );
  return { code, err, out };
}

/** Run `main` against the Coordination Kit root `root`, with an empty environment. */
export function runAt(root: string, ...argv: string[]): Promise<CliResult> {
  return invokeWith({}, "--root", root, ...argv);
}
