import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import { agentFile } from "./launchd.ts";
import {
  installedFile,
  installedService,
  leftService,
  serviceFile,
  serviceOfRunner,
} from "./platform.ts";

const input = { node: "/node", path: "/bin", workspace: () => tmpdir() };

it("prints the file of the platform's service manager, with the workspace for launchd's alone", () => {
  expect(serviceFile("linux", { ...input, workspace: () => expect.fail("unused") })).toContain(
    "[Service]",
  );
  expect(serviceFile("darwin", input)).toContain("<key>Label</key>");
  expect(() => serviceFile("freebsd", input)).toThrow("no service for freebsd");
});

it("has no service on another platform", () => {
  const host = { env: {}, platform: "freebsd" } as const;
  expect(installedService(host, "/srv/ws")).toBeNull();
  expect(serviceOfRunner(host, "/srv/ws", process.pid)).toBeNull();
  expect(installedFile(host, "/srv/ws")).toBeNull();
  expect(leftService(host, "/srv/ws", "/srv/new")).toBeNull();
});

/** A home folder with a user service manager and a workspace, and writers of its files. */
function home() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "home-")));
  const workspace = join(dir, "ws");
  mkdirSync(workspace);
  mkdirSync(join(dir, "run", "systemd"), { recursive: true });
  const write = (path: string, text: string): string => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    return path;
  };
  return { dir, env: { HOME: dir, XDG_RUNTIME_DIR: join(dir, "run") }, workspace, write };
}

it("names the launchd agent of a folder that the workspace left", () => {
  const { env, workspace, write } = home();
  const host = { env, platform: "darwin" } as const;
  expect(leftService(host, workspace, "/srv/new")).toBeNull();
  const path = write(agentFile(env, workspace), "");
  expect(leftService(host, workspace, "/srv/new")).toEqual({
    code: "service-old-path",
    message: expect.stringContaining("delivery-kit runner service --workspace '/srv/new' prints"),
    path,
  });
});

describe("the installed file", () => {
  const TEMPLATE = "systemd/user/delivery-kit@.service";

  it.each(["linux", "darwin"] as const)(
    "is outdated on %s only when it sets something else, whatever its Node, PATH and layout",
    (platform) => {
      const { dir, env, workspace, write } = home();
      const host = { env, platform };
      const path =
        platform === "linux"
          ? join(dir, ".config", TEMPLATE)
          : agentFile(env, realpathSync(workspace));
      expect(installedFile(host, workspace)).toBeNull();
      const printed = serviceFile(platform, {
        node: "/opt/no de/node",
        path: '/a b:/"c"',
        workspace: () => workspace,
      });
      write(path, printed);
      expect(installedFile(host, workspace)).toEqual({ outdated: false, path });
      const comment = platform === "linux" ? "\n  # mine\n; = me\n" : "\n\n<!-- mine\n<a> -->\n";
      const spaced = printed
        .replaceAll("\n", comment)
        .replaceAll("Restart=always", " Restart = always ");
      write(path, spaced);
      expect(installedFile(host, workspace)).toEqual({ outdated: false, path });
      for (const [from, to] of [
        ["180", "90"],
        ["--notify-file", "--notify"],
      ] as const) {
        expect(printed).toContain(from);
        write(path, printed.replace(from, to));
        expect(installedFile(host, workspace)).toEqual({ outdated: true, path });
      }
    },
  );

  it("is the one that systemd loads: the user's before the system's, unless the instance is masked", () => {
    const { dir, env, write } = home();
    const host = { env, platform: "linux" } as const;
    const workspace = "/srv/a-b/.c é:_x";
    const shared = write(join(dir, ".local", "share", TEMPLATE), "[Service]\n");
    expect(installedFile(host, workspace)).toEqual({ outdated: true, path: shared });
    const own = write(join(dir, ".config", TEMPLATE), "[Service]\n");
    expect(installedFile(host, workspace)).toEqual({ outdated: true, path: own });
    expect(
      installedFile({ ...host, env: { HOME: dir, XDG_RUNTIME_DIR: dir } }, workspace),
    ).toBeNull();
    // The name that systemd-escape --path prints for the workspace.
    const instance = "delivery-kit@srv-a\\x2db-.c\\x20\\xc3\\xa9:_x.service";
    symlinkSync("/dev/null", join(dirname(shared), instance));
    expect(installedFile(host, workspace)).toBeNull();
    expect(installedFile(host, "/srv/other")).toEqual({ outdated: true, path: own });
    const extra = write(
      join(dir, "extra", "systemd/user", "delivery-kit@srv-more.service"),
      "[Service]\n",
    );
    for (const name of ["XDG_CONFIG_DIRS", "XDG_DATA_DIRS"]) {
      const searching = { ...host, env: { ...env, [name]: `/nonexistent:${join(dir, "extra")}` } };
      expect(installedFile(searching, "/srv/more")?.path).toBe(extra);
    }
  });

  it("is unknown on macOS when it is a binary property list", () => {
    const { env, workspace, write } = home();
    write(agentFile(env, realpathSync(workspace)), "bplist00\u0001");
    expect(installedFile({ env, platform: "darwin" }, workspace)).toBeNull();
  });
});
