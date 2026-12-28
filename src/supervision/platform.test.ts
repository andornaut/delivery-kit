import { tmpdir } from "node:os";

import { expect, it } from "vitest";

import { installedService, serviceFile, serviceOfRunner } from "./platform.ts";

const input = { node: "/node", path: "/bin", root: () => tmpdir() };

it("prints the file of the platform's service manager, and needs no root for systemd's", () => {
  const noRoot = () => {
    throw new Error("no root");
  };
  expect(serviceFile("linux", { ...input, root: noRoot })).toContain("[Service]");
  expect(serviceFile("darwin", input)).toContain("<key>Label</key>");
  expect(() => serviceFile("freebsd", input)).toThrow("no service for freebsd");
});

it("has no service on another platform", () => {
  const host = { env: {}, platform: "freebsd" } as const;
  expect(installedService(host, "/srv/ws")).toBeNull();
  expect(serviceOfRunner(host, "/srv/ws", process.pid)).toBeNull();
});
