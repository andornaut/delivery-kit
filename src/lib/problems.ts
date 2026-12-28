// The problems that check, status and runner stop report, and the errors a command ends with: a
// refusal by code, or a failure whose causes are problems.

/**
 * A stable kebab-case code, a message for people, and the file or directory (`path`) and project ID
 * (`subject`) it concerns.
 */
export interface Problem {
  readonly code: string;
  readonly message: string;
  readonly path?: string;
  readonly subject?: string;
}

/** A problem inside another message, as in the runner log: its path, if any, and its message. */
function problemText(problem: Problem): string {
  return problem.path === undefined ? problem.message : `${problem.path}: ${problem.message}`;
}

/** The JSON pointer that leads the message of one `config-invalid` issue. */
const POINTER = /^\/(.*?): (?=\S)/u;

/**
 * A problem as `SUBJECT: MESSAGE (CODE)` on one line. SUBJECT is the path, with the JSON pointer in a
 * configuration file, else the project, else `root`.
 */
export function problemEntry(root: string, problem: Problem): string {
  const { code, message, path, subject } = problem;
  const pointer = code === "config-invalid" ? POINTER.exec(message) : null;
  const at = `${path ?? subject ?? root}${pointer?.[1] ? `/${pointer[1]}` : ""}`;
  const text = message.slice(pointer?.[0].length ?? 0).replace(/\s*\n\s*/gu, " ");
  return `${at}: ${text} (${code})`;
}

/** A problem as one line for people, `error: SUBJECT: MESSAGE (CODE)`. */
export const problemLine = (level: "error" | "warning", root: string, problem: Problem): string =>
  `${level}: ${problemEntry(root, problem)}`;

/** A refusal (exit 3): a kebab-case code, its reason and the project or commit it concerns. */
export class Refusal extends Error {
  readonly code: string;
  readonly reason: string | undefined;
  readonly subject: Readonly<Record<string, string>>;

  constructor(code: string, reason?: string, subject: Readonly<Record<string, string>> = {}) {
    super(reason ?? code);
    this.code = code;
    this.reason = reason;
    this.subject = subject;
  }
}

/** A refusal as `REASON (CODE)`, or its code without a reason. */
export const refusalText = ({ code, reason }: Refusal): string =>
  reason === undefined ? code : `${reason} (${code})`;

/** A failure with one or more problems as its causes. */
export class ProblemsError extends Error {
  readonly problems: readonly Problem[];

  constructor(problems: readonly Problem[]) {
    super(problems.map(problemText).join("; "));
    this.problems = problems;
  }
}
