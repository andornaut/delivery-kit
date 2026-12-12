// Preserve the sorted JSON representation used in existing CLI replies.
const SHORT_ESCAPES: Readonly<Record<string, string>> = {
  "\b": "\\b",
  "\t": "\\t",
  "\n": "\\n",
  "\f": "\\f",
  "\r": "\\r",
  '"': '\\"',
  "\\": "\\\\",
};

function encodeString(value: string): string {
  let text = '"';
  for (let index = 0; index < value.length; index += 1) {
    const char = value.charAt(index);
    const code = value.charCodeAt(index);
    const short = SHORT_ESCAPES[char];
    if (short !== undefined) {
      text += short;
    } else if (code < 0x20 || code > 0x7e) {
      // UTF-16 code units, as Python's ensure_ascii writes surrogate pairs.
      text += `\\u${code.toString(16).padStart(4, "0")}`;
    } else {
      text += char;
    }
  }
  return `${text}"`;
}

/**
 * float.__repr__: the shortest round-trip digits, positional for a decimal exponent from -4 to
 * 15 and otherwise scientific with a signed exponent of at least two digits.
 */
function pyFloat(value: number): string {
  const [mantissa = "", power = "0"] = value.toExponential().split("e");
  const exponent = Number(power);
  if (exponent < -4 || exponent >= 16) {
    const sign = exponent < 0 ? "-" : "+";
    return `${mantissa}e${sign}${String(Math.abs(exponent)).padStart(2, "0")}`;
  }
  return String(value);
}

function compareCodePoints(left: string, right: string): number {
  const a = [...left];
  const b = [...right];
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
    const difference = (a[index]?.codePointAt(0) ?? 0) - (b[index]?.codePointAt(0) ?? 0);
    if (difference !== 0) {
      return difference;
    }
  }
  return a.length - b.length;
}

export function dumpsJson(value: unknown): string {
  if (value === null || value === undefined) {
    return "null";
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (typeof value === "number") {
    if (Number.isInteger(value)) {
      return String(value);
    }
    if (Number.isFinite(value)) {
      return pyFloat(value);
    }
    throw new Error("only integer numbers are supported");
  }
  if (typeof value === "string") {
    return encodeString(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(dumpsJson).join(", ")}]`;
  }
  if (typeof value === "object") {
    const object = value as Record<string, unknown>;
    const keys = Object.keys(object)
      .filter((key) => object[key] !== undefined)
      .sort(compareCodePoints);
    return `{${keys.map((key) => `${encodeString(key)}: ${dumpsJson(object[key])}`).join(", ")}}`;
  }
  throw new Error(`unsupported JSON value: ${typeof value}`);
}
