import { expect, it } from "vitest";

import { sortedJson } from "./json.ts";

it("writes compact JSON with sorted keys at every depth, schema first", () => {
  expect(sortedJson({ b: [{ z: 1, a: undefined, m: "é" }], a: null, schema: 1 })).toBe(
    '{"schema":1,"a":null,"b":[{"m":"é","z":1}]}',
  );
});
