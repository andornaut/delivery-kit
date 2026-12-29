---
title: Gate and source admission
read-when: You change how gate commands run or stop, which tracked paths are refused, or what a failed gate records
updated: 2026-12-26
---

## Current state

The gate checks out the exact commit in a detached worktree and admits its source: the tracked tree and
nothing else, without a forbidden path. It then runs the project's own `gate` commands in order on the
host. The first command that fails decides the result. The [gate reference](../reference/runner.md#gate)
has the rules, and [state](../reference/state.md) the logs and records.

## Decisions

### Commands

- Delivery Kit has no container, image or sandbox: the `gate` commands, such as the project's Make
  targets, provide any isolation (dk-0122).
- Delivery Kit does not check the machine's load. Test containers cause the load, and agents start them
  too, so the check belongs to the script that starts the container (dk-0163).
- A command that times out, or that a shutdown stops, gets `SIGTERM` for its process group and
  `SIGKILL` 30 seconds later. That grace period must stay shorter than the wait of `runner stop`
  (dk-0123, [gate](../../src/gate/gate.ts), [lifecycle](../../src/supervision/lifecycle.ts)).
- A guard in the group of a command stops the group when the runner ends without doing so, since a detached
  runner has no service manager to clean up. It waits on a pipe that only the runner holds, so no recorded
  PID can name another process (dk-0171).
- After `SIGKILL` the runner waits up to 5 seconds for the group to empty, because a process in
  uninterruptible sleep exits only once its system call returns (dk-0125,
  [exec](../../src/lib/exec.ts)).

### Source admission

- Names are refused when they match real secret files, Git metadata, credential directories or agent
  files, and not when they only contain such a word: `secret-room.ts` is ordinary source. `.env` and
  `.env.*` are refused except `.env.example` (dk-0121,
  [tracked paths](../../src/lib/tracked-paths.ts)). Agent instruction files are refused in the case that agents
  read, so a role file `claude.md` is not. `check` warns of a refused path (dk-0177).
- Tracked symbolic links and gitlinks are admitted as they are (dk-0123), and so are `.gitmodules` and
  the root `.claude/skills` and `.codex/skills` trees, except for forbidden names inside them (dk-0125).

### Records

- A failed command or a refused path records `gate-failed/<sha>`, and no schedule gates that commit
  while the record exists. A gate that could not run records nothing, so the next delivery tries the
  commit again (dk-0121, [gate](../../src/gate/gate.ts)).
- `delivery ship` removes the record and gates the same commit again, so a failure that the commit did
  not cause needs no new commit (dk-0163).
- The logs of a passed gate are deleted, since they have served their purpose; those of a failed or
  interrupted one stay for diagnosis until [retention](../reference/state.md#retention) removes them
  (dk-0066, dk-0151).

## Limits

- After a passing gate only Git status and the files it reports are compared. A gate command that
  moves HEAD and leaves a clean tree is not noticed; the admitted commit is still the one pushed
  ([gate](../../src/gate/gate.ts)).
- A command that fails because a registry or network is down, or that refuses to start on a busy
  machine, counts as a failed gate. Someone must run `delivery ship` to retry the commit (dk-0122,
  dk-0163).
- The directory of a gitlink is not inspected (dk-0123, [identity](../../src/gate/identity.ts)).
