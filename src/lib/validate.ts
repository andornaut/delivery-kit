import { isRecord } from "./values.ts";

export class ValidationError extends Error {
  readonly issues: readonly string[];

  constructor(subject: string, issues: readonly string[]) {
    super(`${subject} is invalid:\n${issues.map((issue) => `  ${issue}`).join("\n")}`);
    this.name = "ValidationError";
    this.issues = issues;
  }
}

export type Json = Record<string, unknown>;

export class Issues {
  readonly list: string[] = [];

  add(at: string, message: string): false {
    this.list.push(`${at || "/"}: ${message}`);
    return false;
  }

  throwIfAny(subject: string): void {
    if (this.list.length > 0) {
      throw new ValidationError(subject, this.list);
    }
  }
}

/** Return true if all required keys exist. Report unknown keys without blocking further checks. */
export function checkObject(
  issues: Issues,
  at: string,
  shape: { readonly required: readonly string[]; readonly optional: readonly string[] },
  value: unknown,
): value is Json {
  if (!isRecord(value)) {
    return issues.add(at, "must be an object");
  }
  const allowed = new Set([...shape.required, ...shape.optional]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      issues.add(`${at}/${key}`, "unknown key");
    }
  }
  let complete = true;
  for (const key of shape.required) {
    if (!(key in value)) {
      complete = issues.add(`${at}/${key}`, "is required");
    }
  }
  return complete;
}

export function checkString(issues: Issues, at: string, value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0) {
    return issues.add(at, "must be a non-empty string");
  }
  if (/[\0\n\r]/.test(value)) {
    return issues.add(at, "must not contain NUL or line breaks");
  }
  return true;
}

export function checkInteger(
  issues: Issues,
  at: string,
  range: { readonly min: number; readonly max: number },
  value: unknown,
): value is number {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    return issues.add(at, "must be an integer");
  }
  if (value < range.min || value > range.max) {
    return issues.add(at, `must be from ${range.min} through ${range.max}`);
  }
  return true;
}

export function checkNonEmptyArray(issues: Issues, at: string, value: unknown): value is unknown[] {
  if (!Array.isArray(value)) {
    return issues.add(at, "must be an array");
  }
  return value.length > 0 || issues.add(at, "must not be empty");
}

export function checkEnum<T extends string>(
  issues: Issues,
  at: string,
  values: readonly T[],
  value: unknown,
): value is T {
  return values.includes(value as T) || issues.add(at, `must be one of ${values.join(", ")}`);
}
