# What Mingbird can add to Pi

**Keep Pi for local coding.** Try the guard in observation mode during development. Enable blocking where repeated calls consume time and use explicit verification for tasks with a concrete success condition. Leave ordinary conversations alone.

## Why these two features

[Mingbird's implementation](https://github.com/Mingbird/Mingbird-agent/blob/main/ollama_agent.py) separates repeated reads from operations that can change the workspace. It keeps a rolling read history and detects both single-call and two-call cycles. It also checks work before accepting a finish request. This extension borrows those ideas. It does not import or run Mingbird.

The authors' [Table 5](https://arxiv.org/pdf/2611.21407#page=18) gives Mingbird a **0.005** mean advantage over Pi on matched Granite tasks, with a 95% interval from **-0.230 to +0.241**. Counting partial files after timeouts gives Pi a 0.020 advantage. The different raw means in Table 4 include unequal numbers of runs. Neither matched comparison establishes a winner.

The most relevant result is [Table 7](https://arxiv.org/pdf/2611.21407#page=26). Turning on six completion checks moved the Granite score by just **+0.003** in one collection. The pronounced effect of blocking repeated calls came from a 0.75B model. The benchmark used Granite 4.2 3B Q4_K_M and Qwen3.5 4B. Its tasks measure workflow artifacts. Extrapolating to code correctness on Granite Q8 or Qwen3 4B would overstate the evidence.

## What already exists

| Option | Best fit | Trade-off |
| --- | --- | --- |
| [pi-anti-doom-loop](https://pi.dev/packages/pi-anti-doom-loop) | Repeated tool calls, failed attempts and repeated text | Broader intervention, including steering and resuming text loops. Add a separate check for a required output. |
| [pi-client](https://github.com/Daeliel/pi-client) | An integrated set of loop, lint, build and test checks | Can launch project checks automatically. Its maintainers describe tuning on 27B models. |
| [Pi progress guard](guard.lang) | A small, observable experiment with exact file or command evidence | Narrow scope. No semantic evaluator and no protection against an indefinitely long response. |

These alternatives were compared from their documentation. They were not installed or benchmarked. Loading multiple loop blockers at once makes it hard to attribute an intervention.

## How it fits Pi

Pi 1.10.0 exposes these hooks through its [extension API](https://docs.pi.dev/latest/extensions). The [adapter](index.ts) communicates with one [errand-lang process](guard.lang) per task. The worker tracks progress and evaluates the evidence. Pi remains responsible for executing tools and handling the conversation.

1. At `before_agent_start`, start a fresh loop history. If the first user request specifies a file to verify, record its digest.
2. At `tool_call`, consult prior executed results. Return a short refusal for a stuck call, then request termination on a second refusal. Pi terminates early only when all finalized results in the batch request termination.
3. Match `tool_execution_start` and `tool_execution_end` by call ID. Only a completed execution can provide evidence. A blocked command or a check started before a concurrent edit cannot establish a pass.
4. At `agent_before_settle`, inspect the current file and command result. Pi's `agent_end` can precede its own retries. The later boundary allows one extra request by appending a custom message and returning `continue: true`. An ordinary assistant ending initially shows `canContinue: false`. Pi evaluates that flag again after adding the message.
5. At `agent_settled` or `session_shutdown`, close the worker and discard transient state. No retry is queued after a cancelled request.

Pi can omit an answer cut short by the token limit from the projected messages at settlement. The extension watches `message_end` to distinguish a cutoff from a deliberate stop. The optional `--guard-recover-length` uses that signal and shares the same single correction budget. It never resubmits a partial tool call.

## Local experiment

### Refactored guard

The errand-lang worker passed the protocol transcript with 128 tool executions and an overlong frame. The offline suite includes 26 adapter tests and nine cases using Pi's CLI. It covers package loading, compiler failure, concurrent requests, stale projected stops and shutdown with pending work. In the CLI loop scenario, observation allowed all ten reads. Active mode executed six and refused the next two before Pi stopped. These tests establish control flow.

I also reran the standard prompt with the refactored guard against local Ollama. The fixture limited each answer to 512 tokens. Each row records one attempt.

| Model | Trial | Result |
| --- | --- | --- |
| `granite4.2:3b-q8_0` | Withheld output | Passed. Both JSON files contained the expected sum. Pi finished after one correction in 24.5 s. |
| `qwen3:4b` | Withheld output | Failed. The first response hit the cap before writing. The guard reported missing evidence in 49.1 s. |
| `qwen3:4b` | Opt-in cutoff recovery | Failed. Both responses hit the cap. The guard requested one correction and reported the file missing after 63.1 s. |

### Earlier TypeScript prototype

The following observations predate the errand-lang worker.

For the live [recovery trial](trials/ollama.ts), only a small write to `result.json` is permitted. A test fixture moves the initial file aside before completion. The model has to recreate it after the guard's single correction. The test parses both artifacts and separately requires Pi to finish. A correct artifact and a completed run are distinct outcomes.

An early two-stage prompt was unreliable. Granite wrote before the requested pause. Qwen stopped, then streamed prose during the correction and timed out without writing. The controlled missing-file trial avoids depending on a model to manufacture its own failure. With a 165-second cutoff Granite recreated the file and finished. Qwen recreated the correct file before the cutoff but did not return its final answer in time.

A longer run with the original temporary profile finished on Granite but timed out on Qwen at 330 seconds before its first completion check. Inspecting Pi's request before transmission showed why the intended output limit was unreliable. Pi 1.10.0 sent `max_completion_tokens` by default for this local provider. [Ollama 0.40.9's request type](https://github.com/ollama/ollama/blob/v0.40.9/openai/openai.go#L108) uses [`max_tokens`](https://docs.ollama.com/api/openai-compatibility). Setting `"compat": { "maxTokensField": "max_tokens" }` on the temporary model entry changed the field in the outgoing request. The trial now checks that each request uses `max_tokens: 512`. The live extension leaves sampling and request limits up to the user.

With the cap confirmed in the outgoing requests, both prompts produced the following observations on Pi 1.10.0. Each cell is **one run**. The trial used a temporary Pi profile with a 32K declared context and requested reasoning off. It did not change Ollama's server configuration.

| Live case | Granite 4.2 3B Q8_0 | Qwen3 4B |
| --- | --- | --- |
| Pi's stock prompt | Both JSON files correct. One correction. Completed in 18.5 s. | Hit the output limit before writing. Reported unverified after 45.8 s. |
| Short system prompt | Both JSON files correct. One correction. Completed in 26.4 s. | Hit the output limit before writing. Reported unverified after 49.6 s. |

Two additional Qwen trials enabled `--guard-recover-length` without moving any file. The first answer hit the 512-token cap both times. In the first run, Qwen received one correction, called the write tool, produced exactly the requested JSON, and returned a normal answer. I checked the parsed JSON independently. In the repeat, Qwen hit the length limit a second time without writing. The extension correctly stopped with **Unverified**. The repeat failed the live trial's success criterion. Keep cutoff recovery opt-in. These runs test a truncated initial answer separately from the missing-file cases above.

These are small controlled trials. They tell us whether recovery can work. A useful next comparison on representative repositories would pair the same tasks with the guard observing and intervening, alternate order, keep the same model settings, and score tests passed, timeouts, unnecessary blocks, model requests and elapsed time.
