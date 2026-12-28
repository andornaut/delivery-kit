// The runner log: files in the state directories, or the systemd journal when stderr is connected
// to it.
import { appendFileSync, fstatSync } from "node:fs";

import { errorMessage } from "./values.ts";

/** How serious a line is; only the journal records it. A line without a level is informational. */
export type LogLevel = "error" | "warning";

/** Write one runner log line. */
export type Log = (line: string, level?: LogLevel) => void;

const STDERR = 2;
/** The syslog priorities that journald reads in a `<N>` prefix. */
const PRIORITY = { error: 3, info: 6, warning: 4 } as const;

/**
 * Append each line to the log at `path`. A line that cannot be written, as on a full disk, goes to
 * stderr instead of stopping the runner.
 */
export function fileLog(path: string): Log {
  return (line) => {
    try {
      appendFileSync(path, `${line}\n`, { mode: 0o600 });
    } catch (error) {
      // console.error, unlike process.stderr.write, ignores a failed write.
      console.error(`bus: ${path} not written (${errorMessage(error)}): ${line}`);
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
 * Write each line to stderr as one journal entry with its level, after the `project` it is about.
 * The write is synchronous, so a line is not lost when the process exits.
 */
export function journalLog(project?: string, fd: number = STDERR): Log {
  const subject = project === undefined ? "" : `${project}: `;
  return (line, level) => {
    // journald ends an entry at a newline.
    const text = `<${String(PRIORITY[level ?? "info"])}>${subject}${line.replaceAll("\n", "\\n")}`;
    try {
      appendFileSync(fd, `${text}\n`);
    } catch {
      console.error(text);
    }
  };
}
