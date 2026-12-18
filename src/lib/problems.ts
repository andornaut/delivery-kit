// The problems that check, status and runner stop report: a stable kebab-case code, a message for
// people, and the file or directory (`path`) and app ID (`subject`) they concern.
export interface Problem {
  readonly code: string;
  readonly message: string;
  readonly path?: string;
  readonly subject?: string;
}

/** A problem as one line of text: the path, when it has one, then the message. */
export function problemText(problem: Problem): string {
  return problem.path === undefined ? problem.message : `${problem.path}: ${problem.message}`;
}
