# Pi progress guard

A [Pi](https://pi.dev/) extension for two common problems with coding agents. It can interrupt repeated tool calls and ask for one correction when the agent finishes without the evidence you requested. It works without a second model or extra tool definitions.

[Decision rules](guard.lang) · [Pi adapter](index.ts) · [Tests](tests/) · [Investigation and model trials](INVESTIGATION.md)

## Get started

Use Pi with the [errand-lang compiler](https://github.com/MavenRain/errand-lang) on your `PATH`. The tested setup used Pi 1.10.0, Node 23.10.0 and [errand-lang at 6e2f63e](https://github.com/MavenRain/errand-lang/tree/6e2f63ef95ab55cdcb1518089db327af6e8160a0). The package loads only `index.ts`.

Install from GitHub, then try observation mode first.

```sh
pi install git:github.com/MavenRain/pi-progress-guard
pi --guard-observe
```

To try it for one session without installing it, use a local checkout instead.

```sh
git clone https://github.com/MavenRain/pi-progress-guard.git
pi -e ./pi-progress-guard --guard-observe
```

Observation reports the first suspected loop since the last edit or different write. It never blocks a call or requests a correction. Omit `--guard-observe` to enable intervention. When using `-e`, supply the package directory or its `index.ts` on each launch.

### Set up errand-lang

Skip this step if `langc` is already available. To build the tested revision, use a checkout with a C compiler, Make and TinyCC's development files available. The upstream [Makefile](https://github.com/MavenRain/errand-lang/blob/6e2f63ef95ab55cdcb1518089db327af6e8160a0/Makefile#L49-L66) defaults to `TCC_HOME=$HOME/.local`. Override it for a different TinyCC prefix.

```sh
git clone https://github.com/MavenRain/errand-lang.git
git -C errand-lang checkout 6e2f63ef95ab55cdcb1518089db327af6e8160a0
make -C errand-lang build/langc
```

Add that checkout's `build` directory to your `PATH`, or point Pi at an absolute executable path with `PI_PROGRESS_GUARD_LANGC`.

```sh
env PI_PROGRESS_GUARD_LANGC="$PWD/errand-lang/build/langc" pi --guard-observe
```

## Ask for evidence

After installation, run from the intended workspace. This example assumes your Pi profile has the named Ollama model.

```sh
pi --provider ollama --model granite4.2:3b-q8_0 --tools write --guard-file result.json --print 'Write result.json with a single JSON object containing the numeric sum of 17 and 25 under the key sum.'
```

For a coding task, use one or both flags and name the requirements in the prompt as well.

```sh
pi --guard-file src/parser.ts --guard-check 'npm test' --print 'Fix the parser in src/parser.ts. Run npm test and report the result.'
```

Evidence flags apply to the **first user request** of a launch. Later requests still get fresh loop detection. The extension never runs the check command itself, changes your tool selection or grants permission. Pi needs its `bash` tool to provide command evidence.

## What counts as progress

| Observation | Active response |
| --- | --- |
| Six matching reads in the last 12 reads, or at least ten recent reads covering at most two signatures | Refuse another matching call. A change in the output resets the history for that read. |
| Three matching failures among the last 12 tracked results, with no intervening success for that call | Refuse the next matching attempt. |
| Three matching successful shell calls with identical output, or three identical successful writes without a different write or edit | Refuse the next matching attempt. |
| Successful edit or different write | Clear loop history and invalidate the earlier command check. |
| Second refusal without an intervening edit or different write | Ask Pi to stop. Pi decides at the batch boundary. A mixed batch can continue. |

The read window covers Pi's built-in `read`, `ls`, `grep`, and `find` tools. The other tracked tools are `edit`, `write`, and `bash`. Signatures include all input fields with stable key ordering. The extension stores rolling digests in memory. Pi retains its usual transcript. This extension does not inspect hidden reasoning, change context history, or police custom tools.

## Completion evidence

- `--guard-file` requires changed bytes in a nonempty regular file relative to Pi's working directory. It compares SHA-256 before and after the request. The limit is 8 MiB. Absolute paths, parent traversal and symlinks are rejected. Use this for work that should change a file. An already correct file left untouched will fail this condition.
- `--guard-check` requires a successful Pi `bash` execution with the exact command string, including whitespace. A failed rerun, a later successful edit or write, or a change to the required file after the check invalidates the pass. Other shell side effects, custom tools and unrelated external changes can escape detection.
- An ordinary assistant stop with missing evidence can prompt **one** corrective continuation. That continuation can itself involve several model requests and tools. Observation, a terminated tool batch, an invalid condition, a user abort or a provider error cannot start a correction. An existing continuation takes precedence.
- Add `--guard-recover-length` to allow the same single correction after a token cutoff when required evidence is missing. It is off by default. A reported partial tool call is ineligible. No prior tool call is replayed. This option costs another inference if triggered and has no effect without an evidence flag.
- A second miss produces an **Unverified** notice in the UI or on standard error. Pi may already have displayed an earlier answer. The extension cannot retract it or change Pi's process exit code. For CI, run your own tests and check the resulting files independently.

Review polling jobs, repeated identical edits, and regenerations in observation mode first. This is a heuristic. A tool that never returns or a long response with no tool call requires a separate time limit.

## How the extension works

[TypeScript](index.ts) maps Pi's hooks to a small line protocol. It correlates tool IDs, [hashes inputs and inspects files](src/evidence.ts), and renders decisions. Each task starts [one child process](src/worker.ts) with `langc run guard.lang main`. The [errand-lang worker](guard.lang) owns both 12-entry windows, strikes, edit revisions, completion evidence and the single correction budget.

The pipe carries fixed tokens, revision numbers and digests. It omits raw prompts, file paths, commands and tool results. The worker exits at settlement or session shutdown. A startup failure, broken connection, invalid reply or five-second reply timeout produces an **Unverified** warning and leaves Pi running without the guard for that task.

## Offline checks

Run from the package root with `langc`, `pi` and Node on `PATH`. The tests use disposable directories. The CLI suite uses Pi's deterministic provider and needs no server, API key or model download.

```sh
langc check --json guard.lang
langc check --json tests/worker.lang
langc fmt --check guard.lang
langc fmt --check tests/worker.lang
langc run tests/worker.lang main
node --experimental-strip-types --test tests/guard.test.ts tests/cli.test.ts
```

The `Path` assertions sit beside the behavior they check. The tested compiler checks guest paths as definitions. Look for `ok: true` and matching `parsed` and `typed` counts. Its [JSON contract](https://github.com/MavenRain/errand-lang/blob/6e2f63ef95ab55cdcb1518089db327af6e8160a0/docs/CHECK-JSON.md#L67-L81) reserves `counts.laws` for a different declaration form.

## Optional live trials

With Ollama running locally and both model tags already installed, the first command tests missing-file recovery on `granite4.2:3b-q8_0` and `qwen3:4b`. The second uses a shorter prompt. The third tests Qwen's optional token-cutoff recovery separately.

```sh
node --experimental-strip-types --test trials/ollama.ts
env PI_GUARD_TRIAL_PROMPT=short node --experimental-strip-types --test trials/ollama.ts
env PI_GUARD_TRIAL_CASE=cutoff node --experimental-strip-types --test trials/ollama.ts
```

These trials make real local inference requests with a 330-second timeout per model. A fixture restricts writes to a small `result.json` in a temporary directory. The missing-file trial moves the first file aside and checks both artifacts. The cutoff case expects a truncated answer, a write and a normal answer. Model behavior can fail either test. See [observed results](INVESTIGATION.md#local-experiment).
