// Value checks and formatting shared across modules.

export const SHA_PATTERN = /^[0-9a-f]{40}$/;
/** A project ID: lowercase letters, digits, hyphens and underscores, 1 to 64 characters. */
export const PROJECT_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
/** A Coordination Kit message address: a project ID, or a project ID and role as `PROJECT/ROLE`. */
export const MESSAGE_ADDRESS = /^[a-z0-9][a-z0-9_-]{0,63}(?:\/[a-z0-9][a-z0-9_-]{0,63})?$/u;

/** A valid control reason: 1 to 4096 characters and not blank. */
export function isControlReason(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" && value.length <= 4096;
}

/** A plain object: not null and not an array. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A positive safe integer. */
export function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** Compare text by code unit, for a sort that does not depend on the locale. */
export function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** `text` with each control character, newlines included, replaced by a space. */
export function printable(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f]/gu, " ");
}

/** An error's message, or the value as text when it is not an Error. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The error's `errno` code, such as ENOENT, when it has one. */
export function errnoCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

/** ISO 8601 UTC to the second. */
export function isoSeconds(epochMs: number): string {
  return new Date(epochMs).toISOString().replace(/\.\d{3}Z$/u, "Z");
}

/** ISO 8601 local time to the second, with its offset from UTC. */
export function isoLocal(date: Date): string {
  const offset = -date.getTimezoneOffset();
  const local = new Date(date.getTime() + offset * 60_000).toISOString().slice(0, 19);
  const size = Math.abs(offset);
  const [hours, minutes] = [Math.floor(size / 60), size % 60].map((part) =>
    String(part).padStart(2, "0"),
  );
  return `${local}${offset < 0 ? "-" : "+"}${hours}:${minutes}`;
}
