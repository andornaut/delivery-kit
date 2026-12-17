// Delivery Kit command I/O, exit codes and usage formatting.
export const EXIT_OK = 0;
export const EXIT_INVALID = 1;
export const EXIT_USAGE = 2;
/**
 * A refusal: `run` while another runner holds runner.lock or loop.lock, or an APP that
 * Coordination Kit does not resolve to a checkout.
 */
export const EXIT_REFUSED = 3;

export interface Io {
  /**
   * Inherited by children. Read for COORDINATION_KIT_ROOT, the external root base
   * (XDG_DATA_HOME, HOME) and test overrides.
   */
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
  /** The running entry file (dist/cli.js in a build); absent for in-process callers. */
  readonly entry?: string;
}

/** A command: its I/O, the resolved Coordination Kit root and its arguments. */
export type Handler = (io: Io, root: string, args: string[]) => number | Promise<number>;
