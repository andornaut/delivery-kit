// The problems that check, status and runner stop report, and the errors a command ends with: a
// refusal by code, or a failure whose causes are problems.
import { basename } from "node:path";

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

/** The name of what a message is about: a project ID, or the folder name of a workspace. */
export const nameOf = (owner: string): string => basename(owner);

/** `text`, after the name of `owner` when it does not have it. */
export function naming(owner: string, text: string): string {
  const name = nameOf(owner);
  const words = text.split(/[^\w.-]+/u).map((word) => word.replace(/\.+$/u, ""));
  return words.includes(name) ? text : `${name}: ${text}`;
}

/**
 * A problem as `PLACE: MESSAGE (CODE)` on one line. PLACE is the path, with the JSON pointer in a
 * configuration file, else the project, else `owner`, a project ID or workspace folder.
 */
export function problemPlace(owner: string, problem: Problem): string {
  const { code, message, path, subject } = problem;
  const pointer = code === "config-invalid" ? POINTER.exec(message) : null;
  const at = `${path ?? subject ?? owner}${pointer?.[1] ? `/${pointer[1]}` : ""}`;
  const text = message.slice(pointer?.[0].length ?? 0).replace(/\s*\n\s*/gu, " ");
  return `${at}: ${text} (${code})`;
}

/** A problem on one line that names its project, else `owner`. */
export const problemEntry = (owner: string, problem: Problem): string =>
  naming(problem.subject ?? owner, problemPlace(owner, problem));

/** A problem as one line for people, `error: PLACE: MESSAGE (CODE)`, that names its project or `owner`. */
export const problemLine = (level: "error" | "warning", owner: string, problem: Problem): string =>
  `${level}: ${problemEntry(owner, problem)}`;

/** What a refusal concerns besides the workspace and the project of the command. */
type Subject = Readonly<Record<string, string | readonly string[]>>;

/** A refusal (exit 3): a kebab-case code, its reason and the project, commit or workspaces it concerns. */
export class Refusal extends Error {
  readonly code: string;
  readonly reason: string | undefined;
  readonly subject: Subject;

  constructor(code: string, reason?: string, subject: Subject = {}) {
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
