// Delivery Kit command I/O, exit codes and usage formatting.
import type { WorkspaceSearch } from "./coordination.ts";

export const EXIT_OK = 0;
export const EXIT_INVALID = 1;
export const EXIT_USAGE = 2;
/** A refusal, thrown as a Refusal. */
export const EXIT_REFUSED = 3;

export type OutputFormat = "json" | "text";

/** A usage error: exit 2 with a hint. Its message never holds an option's value. */
export class UsageError extends Error {}

export interface Io {
  /** Inherited by children. Read for COORDINATION_KIT_WORKSPACE and test overrides. */
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly format: OutputFormat;
  /** Write a JSON result; the dispatcher prints it as text unless `format` is `json`. */
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
  /** The running entry file (dist/cli.js in a build); absent for in-process callers. */
  readonly entry?: string;
  /** The running platform when absent. */
  readonly platform?: NodeJS.Platform;
}

/**
 * A command: its I/O, the search for its workspace and its arguments. It returns its exit
 * code. The dispatcher prints a thrown UsageError, Refusal, ProblemsError or other failure.
 */
export type Handler = (io: Io, search: WorkspaceSearch, args: string[]) => number | Promise<number>;
