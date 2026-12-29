import type { WorkspaceSearch } from "./coordination.ts";

export const EXIT_OK = 0;
export const EXIT_INVALID = 1;
export const EXIT_USAGE = 2;
export const EXIT_REFUSED = 3;

export type OutputFormat = "json" | "text";

/** A usage error: exit 2 with a hint. Its message never holds an option's value. */
export class UsageError extends Error {}

export interface Io {
  /** Inherited by children. Read for COORDINATION_KIT_WORKSPACE and test overrides. */
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly format: OutputFormat;
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
  /** The running entry file (dist/cli.js in a build); absent for in-process callers. */
  readonly entry?: string;
  /** The running platform when absent. */
  readonly platform?: NodeJS.Platform;
}

export type Handler = (io: Io, search: WorkspaceSearch, args: string[]) => number | Promise<number>;
