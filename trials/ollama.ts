import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const guard = fileURLToPath(new URL("../index.ts", import.meta.url))
const fixture = fileURLToPath(new URL("./withhold.ts", import.meta.url))
const short = process.env.PI_GUARD_TRIAL_PROMPT === "short"
const cutoff = process.env.PI_GUARD_TRIAL_CASE === "cutoff"
const instructions = "You edit local files. For an authorized change, use the matching tool immediately. Check the result. Reply briefly or explain a blocker in one sentence."
const prompt = 'Use write to create result.json. Its only content should be one JSON object with key "sum" and numeric value equal to 17 plus 25. If the file is reported missing, write it again. Reply DONE once the file is written.'

// Explicit opt-in tests. Requires a local Ollama server with these models already available.
for (const id of cutoff ? ["qwen3:4b"] : ["granite4.2:3b-q8_0", "qwen3:4b"]) {
  const scenario = cutoff ? " recovers after a token cutoff" : " recreates a withheld file and finishes"
  test(id + scenario, t => {
    t.diagnostic(short ? "Short test prompt" : "Standard Pi prompt")
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-live-")))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const agentDir = join(dir, "agent")
    mkdirSync(agentDir)
    const params = id.startsWith("granite") ? { temperature: 1, top_p: 0.95 } : { temperature: 0.7, top_p: 0.8 }
    writeFileSync(join(agentDir, "models.json"), JSON.stringify({
      providers: {
        ollama: {
          baseUrl: "http://127.0.0.1:11434/v1", api: "openai-completions", apiKey: "ollama",
          models: [{
            id, contextWindow: 32768, maxTokens: 512, reasoning: false,
            compat: { maxTokensField: "max_tokens" },
            samplingParams: { ...params, reasoning_effort: "none" },
          }],
        },
      },
    }))

    const result = spawnSync("pi", [
      "--offline", "--no-extensions", "--no-skills", "--no-themes", "--no-prompt-templates",
      "--no-context-files", "--no-session", "--no-mcp", "-e", fixture, "-e", guard,
      "--guard-file", "result.json", "--provider", "ollama", "--model", id,
      ...(cutoff ? ["--guard-recover-length"] : []),
      ...(short ? ["--system-prompt", instructions] : []),
      "--tools", "write", "--mode", "json", "--print", prompt,
    ], {
      cwd: dir, encoding: "utf8", timeout: 330000, maxBuffer: 8 * 1024 * 1024,
      env: {
        HOME: dir, PATH: process.env.PATH, TERM: "dumb", PI_OFFLINE: "1",
        PI_PROGRESS_GUARD_LANGC: process.env.PI_PROGRESS_GUARD_LANGC,
        PI_CODING_AGENT_DIR: agentDir, PI_TEST_OUTPUT_ROOT: dir,
        PI_TEST_CASE: cutoff ? "cutoff" : "withhold",
      },
    })
    const events = result.stdout.trim().split("\n").filter(line => line.startsWith("{") && line.endsWith("}")).map(line => JSON.parse(line))
    const results = events.filter(e => e.type === "message_end" && e.message.role === "toolResult")
    const evidence = result.stderr.split("\n").filter(line => /^\[(fixture|progress-guard)\]/.test(line))
    t.diagnostic(evidence.join(" "))
    const assistants = events.filter(e => e.type === "message_end" && e.message.role === "assistant")
    const usage = assistants[0]?.message.usage
    if (usage) t.diagnostic("First input including cache " + (usage.input + usage.cacheRead + usage.cacheWrite))
    t.diagnostic("Assistant stops " + JSON.stringify(assistants.map(e => e.message.stopReason)))
    if (result.error) t.diagnostic(result.error.message)
    if (cutoff) {
      assert.deepEqual(assistants.map(e => e.message.stopReason), ["length", "toolUse", "stop"],
        "Expected a real token cutoff followed by a successful write and final response")
      assert.doesNotMatch(evidence.join(" "), /Withheld first output/)
    } else {
      assert.equal(evidence.filter(line => line.includes("Withheld first output")).length, 1,
        "The initial file never reached the test fixture's settlement hook")
    }
    for (const file of cutoff ? ["result.json"] : ["first.json", "result.json"]) {
      assert.deepEqual(JSON.parse(readFileSync(join(dir, file), "utf8")), { sum: 42 })
      t.diagnostic(file + " matched expected JSON")
    }
    assert.ifError(result.error)
    assert.match(evidence.join(" "), /Confirmed max_tokens=512/)
    assert.doesNotMatch(evidence.join(" "), /Unexpected model output limit/)
    assert.equal(result.status, 0)
    const expected = cutoff ? [["write", false]] : [["write", false], ["write", false]]
    assert.deepEqual(results.map(e => [e.message.toolName, e.message.isError]), expected)
    assert.equal(evidence.filter(line => line.includes("Requesting one correction")).length, 1)
    assert.match(evidence.at(-1) ?? "", /Verified the requested evidence/)
  })
}
