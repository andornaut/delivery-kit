// runner run: the root runner for every delivery project of the Coordination Kit root, in the
// foreground.
import { resolve } from "node:path";

import {
  EXIT_INVALID,
  EXIT_OK,
  EXIT_REFUSED,
  type Handler,
  type Io,
  UsageError,
} from "../lib/cli.ts";
import { readRecord } from "../lib/files.ts";
import { journalAttached, journalLog } from "../lib/log.ts";
import { testOptions } from "../lib/overrides.ts";
import { problemLine, ProblemsError, Refusal } from "../lib/problems.ts";
import { deliveryProjects, kitStateDir } from "../lib/project.ts";
import { errorMessage, MESSAGE_ADDRESS } from "../lib/values.ts";
import { busContext } from "../runner/context.ts";
import { RootStopped, runRoot } from "../runner/root.ts";
import { RunnerRefused } from "../runner/run.ts";
import { busPaths } from "../state/paths.ts";
import { notifyAddresses, option, parseAndOpen } from "./project.ts";

/** The addresses in `file`, one per line; none while no `runner start` has written it. */
export function fileAddresses(warn: (message: string) => void, file: string): string[] {
  const text = readRecord(file);
  if (text === undefined) {
    warn(`${file} does not exist yet; failures go to each project alone`);
    return [];
  }
  const addresses = text.split("\n").filter((line) => line !== "");
  if (!addresses.every((address) => MESSAGE_ADDRESS.test(address))) {
    throw new Error(`${file}: each line must be PROJECT or PROJECT/ROLE`);
  }
  return addresses;
}

/** Why the runner did not start or ended, as lines of its log. */
function failureLines(root: string, error: unknown): string[] {
  if (error instanceof RootStopped) {
    // The root runner logged it.
    return [];
  }
  if (error instanceof ProblemsError) {
    return error.problems.map((problem) =>
      problemLine("error", root, problem).slice("error: ".length),
    );
  }
  return [error instanceof Refusal ? `${error.message} (${error.code})` : errorMessage(error)];
}

export const run: Handler = async (io, root, args) => {
  const journal = journalAttached(io.env);
  if (journal) {
    // The stream is the runner's own: the output of its children goes elsewhere.
    delete io.env.JOURNAL_STREAM;
  }
  try {
    return await host(io, root, args, journal);
  } catch (error) {
    if (!journal || error instanceof UsageError) {
      throw error;
    }
    for (const line of failureLines(root, error)) {
      journalLog()(line, "error");
    }
    return error instanceof Refusal ? EXIT_REFUSED : EXIT_INVALID;
  }
};

async function host(io: Io, root: string, args: string[], journal: boolean): Promise<number> {
  const { kit, listing, values } = parseAndOpen(io, root, "runner run", args);
  const file = option(values, "notify-file");
  const warn = (message: string): void =>
    journal ? journalLog()(message, "warning") : io.err(`delivery-kit: ${message}\n`);
  const recorded = file === undefined ? [] : fileAddresses(warn, resolve(io.cwd, file));
  const routing = { kit, notify: [...new Set([...notifyAddresses(values), ...recorded])] };
  const controller = new AbortController();
  let exit = EXIT_OK;
  const stop = (code: number, signal: NodeJS.Signals) => (): void => {
    exit = code;
    controller.abort(signal);
  };
  const onInt = stop(130, "SIGINT");
  const onTerm = stop(143, "SIGTERM");
  process.once("SIGINT", onInt);
  process.once("SIGTERM", onTerm);
  try {
    await runRoot(
      {
        notify: routing.notify,
        signal: controller.signal,
        ...(journal ? { log: journalLog } : {}),
      },
      busPaths(kitStateDir(listing)),
      deliveryProjects(listing),
      (project, config, startCi, signal) =>
        busContext(
          {
            ...testOptions(io.env),
            env: io.env,
            signal,
            startCi,
            ...(journal ? { log: journalLog(project.id) } : {}),
          },
          routing,
          project,
          config,
        ),
    );
  } catch (error) {
    if (error instanceof RunnerRefused) {
      throw new Refusal("runner-active", error.message);
    }
    throw error;
  } finally {
    process.off("SIGINT", onInt);
    process.off("SIGTERM", onTerm);
  }
  return exit;
}
