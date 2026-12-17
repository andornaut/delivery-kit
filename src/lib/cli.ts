// Delivery Kit command I/O, exit codes and usage formatting.
export const EXIT_OK = 0;
export const EXIT_INVALID = 1;
export const EXIT_USAGE = 2;
/** `run` refused to start because another runner holds runner.lock or loop.lock. */
export const EXIT_REFUSED = 3;

export interface Io {
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
  /** The running entry file (dist/cli.js in a build); absent for in-process callers. */
  readonly entry?: string;
}

export type Handler = (io: Io, root: string, args: string[]) => number | Promise<number>;
