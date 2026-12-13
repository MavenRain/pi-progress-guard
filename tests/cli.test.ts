import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { fileURLToPath } from "node:url"

const extension = fileURLToPath(new URL("../index.ts", import.meta.url))
const provider = fileURLToPath(new URL("./offline-provider.ts", import.meta.url))

function run(t: TestContext, scenario: string, flags: string[], entry = extension) {
  const cwd = mkdtempSync(join(tmpdir(), "pi-guard-cli-"))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  writeFileSync(join(cwd, "source.txt"), "input")
  const result = spawnSync("pi", [
    "--offline", "--no-extensions", "--no-skills", "--no-themes", "--no-prompt-templates",
    "--no-context-files", "--no-session", "--no-mcp", "-e", entry, "-e", provider,
    "--provider", "guard-fixture", "--model", "local", "--mode", "json",
    "--tools", "read,write,bash", ...flags, "--print",
    "Offline fixture. Write report.txt and verify with wc -c report.txt if requested.",
  ], {
    cwd, encoding: "utf8", timeout: 45000, maxBuffer: 2000000,
    env: {
      PATH: process.env.PATH, HOME: cwd, TERM: "dumb", PI_OFFLINE: "1",
      PI_PROGRESS_GUARD_LANGC: process.env.PI_PROGRESS_GUARD_LANGC,
      PI_CODING_AGENT_DIR: join(cwd, "agent"), GUARD_CASE: scenario,
    },
  })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr.slice(0, 1200))
  const events = result.stdout.trim().split("\n").filter(Boolean).map(line => JSON.parse(line))
  const messages = events.filter(event => event.type === "message_end").map(event => event.message)
  const responses = messages.filter(message => message.role === "assistant")
  assert.ok(responses.length, "Missing assistant responses. " + result.stderr.slice(0, 600))
  for (const message of responses) {
    assert.equal(message.provider, "guard-fixture")
    assert.notEqual(message.stopReason, "error", message.errorMessage)
  }
  const results = messages.filter(message => message.role === "toolResult")
  return { cwd, results, responses, diagnostics: result.stderr }
}

test("Pi actually continues, changes a file and runs the requested check", t => {
  const r = run(t, "recover", ["--guard-file", "report.txt", "--guard-check", "wc -c report.txt"])
  assert.equal(r.responses.length, 4, r.diagnostics)
  assert.deepEqual(r.results.map(m => [m.toolName, m.isError]), [["write", false], ["bash", false]])
  assert.equal(readFileSync(join(r.cwd, "report.txt"), "utf8"), "finished")
  assert.match(r.diagnostics, /Verified the requested evidence/)
})

test("the package directory loads the guard and excludes the trial extensions", t => {
  const root = fileURLToPath(new URL("../", import.meta.url))
  const r = run(t, "recover", ["--guard-file", "report.txt", "--guard-check", "wc -c report.txt"], root)
  assert.equal(readFileSync(join(r.cwd, "report.txt"), "utf8"), "finished")
  assert.match(r.diagnostics, /Verified the requested evidence/)
  assert.doesNotMatch(r.diagnostics, /isolated trial directory|\[fixture\]|failed to load/i)
})

test("a fresh claim cannot satisfy a missing file or buy another continuation", t => {
  const r = run(t, "stubborn", ["--guard-file", "report.txt"])
  assert.equal(r.responses.length, 2)
  assert.equal(existsSync(join(r.cwd, "report.txt")), false)
  assert.match(r.diagnostics, /Unverified/)
})

test("a real nonzero exit overrides a positive claim until the exact check succeeds", t => {
  const r = run(t, "failed-check", ["--guard-check", "wc -c report.txt"])
  assert.equal(r.responses.length, 5, r.diagnostics)
  assert.deepEqual(r.results.map(m => [m.toolName, m.isError]), [
    ["bash", true], ["write", false], ["bash", false],
  ])
  assert.equal(readFileSync(join(r.cwd, "report.txt"), "utf8"), "fixed")
  assert.match(r.diagnostics, /Requesting one correction/)
  assert.match(r.diagnostics, /Verified the requested evidence/)
})

test("a real Pi loop executes six reads and stops after two refused attempts", t => {
  const r = run(t, "loop", ["--guard-file", "report.txt"])
  assert.equal(r.responses.length, 8, r.diagnostics)
  assert.deepEqual(r.results.map(m => m.isError), [false, false, false, false, false, false, true, true])
  assert.match(r.diagnostics, /Requested a stop/)
  assert.match(r.diagnostics, /Unverified/)
})

test("ordinary questions use just one model response", t => {
  const r = run(t, "plain", [])
  assert.equal(r.responses.length, 1)
  assert.equal(r.results.length, 0)
  assert.doesNotMatch(r.diagnostics, /progress-guard/)
})

test("a token cutoff gets one recovery only if explicitly requested with evidence", t => {
  const ordinary = run(t, "cutoff", ["--guard-file", "report.txt"])
  assert.equal(ordinary.responses.length, 1)
  assert.match(ordinary.diagnostics, /Unverified/)
  const r = run(t, "cutoff", ["--guard-file", "report.txt", "--guard-recover-length"])
  assert.equal(r.responses.length, 3, r.diagnostics)
  assert.equal(readFileSync(join(r.cwd, "report.txt"), "utf8"), "resumed")
  assert.match(r.diagnostics, /Verified the requested evidence/)
})

test("two truncations never trigger a third attempt", t => {
  const r = run(t, "cutoff-twice", ["--guard-file", "report.txt", "--guard-recover-length"])
  assert.equal(r.responses.length, 2, r.diagnostics)
  assert.match(r.diagnostics, /Unverified/)
})

test("observation mode preserves every requested tool call and the original ending", t => {
  const r = run(t, "loop", ["--guard-observe", "--guard-file", "report.txt"])
  assert.equal(r.responses.length, 11)
  assert.equal(r.results.length, 10)
  assert.ok(r.results.every(m => !m.isError))
  assert.match(r.diagnostics, /Would block/)
  assert.match(r.diagnostics, /Unverified/)
  assert.doesNotMatch(r.diagnostics, /Requesting one correction/)
})
