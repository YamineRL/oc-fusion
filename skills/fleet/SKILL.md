---
name: fleet
description: Run tests, builds and checks for a git checkout on the computer with the most free capacity, with limits that keep CI, databases and local models safe. Use when many agents work in parallel, when a computer is slow or full, before you start a heavy command or a new agent, when CI and agent jobs compete for one computer, or when someone asks which computer is free.
---

# fleet

`fleet` runs a command for the current git checkout on this computer or on a
box that you reach with ssh. It copies the checkout, runs the command there,
shows the output and returns the exit code. There is no daemon.

If `fleet` is not on the PATH, use `scripts/fleet` in the folder of this file.
The settings are in `~/.config/fleet/config`. `config.example` in this folder
shows all of them. With no config, fleet uses this computer only.

## Commands

```
fleet status                           all boxes and jobs in one table
fleet run -- npm test                  the box with the most room
fleet run --box box-a -- npm test      this box only
fleet run --first -- npm run verify    a release check
fleet run --detach -- npm test         print the job name and return
fleet logs -f <job>
fleet stop <job>
fleet hold --cpu 300% --for 45m        limit agent jobs while CI runs
fleet release
```

Use `bash -c '...'` for pipes, `&&` and variables:
`fleet run -- bash -c 'npm run build && npm test'`.

## Before you start work

1. Run `fleet status`. Look at all boxes, not only at this one. A box that has
   no work while another box is full is a fault.
2. Find what the limit is on a slow box. Look at the part of the time that work
   waits:
   - `CPU%` high: start no more jobs there.
   - `IO%` high: the disk is the limit. More cores do not help. Put test
     databases on a fast disk or in memory (`tmp` in the config).
   - `MEM%` above 0, or little free memory: start no more jobs there.
3. Run heavy commands (tests, type checks, builds) through `fleet run`. Run
   small commands (git, search, one short script) directly.

## Rules

- Do not give `--box` without a reason. The automatic choice sees the load, the
  free places, the memory, the disk and a hold.
- Use `--first` only for release checks. They take no place and run at normal
  priority. Agent jobs are niced and wait for a place.
- Never run a release check and a CI run at the same time on one box. A
  `--first` job waits while a hold is active. fleet does not see CI itself: the
  CI job or the person who starts it must call `fleet hold`.
- Never let two test runs use one database path. Each fleet job has its own
  folder and its own `TMPDIR`. Make test databases below `$TMPDIR`. Do not use
  a fixed path or a fixed port.
- Never start, stop, restart or put load on a shared service: a production
  database, a loaded language model or its graphics card. Put their unit names
  in `protect`. fleet then refuses commands such as `systemctl restart <name>`.
  This is a guard against mistakes. It is not a sandbox.
- Stop only jobs that you started. `fleet stop` knows only fleet jobs.
- Do not run `fleet run` inside a fleet job. The two jobs can wait for each
  other.

## Keep the work moving

- When an agent is free, give it the next independent task.
- Reviewers work while authors correct their changes.
- A full box gets no more agents. When jobs wait in `fleet status`, a new agent
  makes all agents slower. Give it reading or writing work, or wait.

## CI on the same computer

Call `fleet hold` at the start of the CI run and `fleet release` in the step
that always runs. The hold ends by itself after `--for` (60 minutes when you
give none), so a lost CI run cannot leave a limit.

`hold_slices` in the config names what the hold limits. `fleet.slice` holds the
fleet jobs. Add `app.slice` when agents also work in desktop terminals. Use
`--dry-run` first to see the commands.

Give the CI runner service `CPUWeight=1000`. When CI jobs are containers, the
weight of the runner service does not reach them: use
`docker update --cpu-shares` on the job container.

Set `MemoryMax` only, never `MemoryHigh`. `MemoryHigh` makes a job slow and
keeps it alive while it fills the swap. That can freeze the computer.

## What to know about a run

- A job gets the commit plus changed and new files. Files that git ignores do
  not go. `.env*` files never go, but a `.env` file in a commit goes with the
  commit.
- Files that git ignores in the copy stay there between runs, also with
  `--first`.
- Files that the command writes stay on the box. Print what you need. Use
  `--here` to run in your own folder on this computer, for example to build
  files that you keep.
- fleet installs packages when the lock file changed (npm, pnpm, uv, cargo).
- When the connection breaks, the job continues and fleet connects again.
  When you cancel `fleet run`, the job stops.
- When a box does not answer, the automatic choice takes the next box. After
  the job started, fleet never starts it a second time.
- Exit code 75 means that fleet failed. Other codes come from the command.
