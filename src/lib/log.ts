// The runner log: files in the state directories, or the systemd journal when stderr is connected
// to it. Every line has the form `SUBJECT: MESSAGE`, with the project it is about as the subject.
import { appendFileSync, fstatSync } from "node:fs";

import { errorMessage, isoLocal } from "./values.ts";

/**
 * How serious a line is. `error`: it will not mend itself, or a person has to act. `warning`: it
 * failed and is tried again, or the runner works with less. `info`, the default: a start, a stop, a
 * change or a result. `debug`: routine without a change.
 */
export type LogLevel = "debug" | "error" | "info" | "warning";

/**
 * Write one runner log line. The logger adds the subject, the time and the level, shortens commits
 * and keeps the message on one line.
 */
export type Log = (message: string, level?: LogLevel) => void;

const STDERR = 2;
/** The syslog priorities that journald reads in a `<N>` prefix. */
const PRIORITY = { debug: 7, error: 3, info: 6, warning: 4 } as const;

/** A full commit SHA that is a word of its own, not part of a path, a ref or a longer name. */
const COMMIT = /(?<![\w./-])([0-9a-f]{12})[0-9a-f]{28}(?![\w-]|\.\w)/gu;

/** A message as the log shows it: `\n` replaces a newline, and a commit has 12 characters. */
export function logText(message: string): string {
  return (
    message
      .replace(/\r?\n/gu, "\\n")
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f]/gu, " ")
      .replace(COMMIT, "$1")
  );
}

/** The message after the project it is about, if any. */
function entry(project: string | undefined, message: string): string {
  return `${project === undefined ? "" : `${project}: `}${logText(message)}`;
}

/**
 * Append each line to the log at `path`, after its time and level. A line that cannot be written, as
 * on a full disk, goes to stderr instead of stopping the runner.
 */
export function fileLog(path: string, project?: string, now = () => new Date()): Log {
  return (message, level = "info") => {
    const line = `${isoLocal(now())} ${level} ${entry(project, message)}`;
    try {
      appendFileSync(path, `${line}\n`, { mode: 0o600 });
    } catch (error) {
      // console.error, unlike process.stderr.write, ignores a failed write.
      console.error(`${path} not written (${errorMessage(error)}): ${line}`);
    }
  };
}

/**
 * Whether stderr is the journal stream that systemd names in `JOURNAL_STREAM`. The variable alone does not
 * tell: a child whose output was redirected inherits it.
 */
export function journalAttached(env: NodeJS.ProcessEnv, fd: number = STDERR): boolean {
  const { dev, ino } = fstatSync(fd, { bigint: true });
  return env.JOURNAL_STREAM === `${String(dev)}:${String(ino)}`;
}

/**
 * Write each line to stderr as one journal entry with its priority; the journal adds the time. The
 * write is synchronous, so a line is not lost when the process exits.
 */
export function journalLog(project?: string, fd: number = STDERR): Log {
  return (message, level = "info") => {
    const line = `<${String(PRIORITY[level])}>${entry(project, message)}`;
    try {
      appendFileSync(fd, `${line}\n`);
    } catch {
      console.error(line);
    }
  };
}
