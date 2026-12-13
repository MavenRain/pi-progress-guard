import { strict as assert } from "node:assert"
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import attach from "../index.ts"
import { startWorker } from "../src/worker.ts"

type Args = Record<string, unknown>

// Minimal host for deterministic boundary tests. The CLI suite also runs real Pi.
function host(t: TestContext, flags: Record<string, string | boolean> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "progress-test-"))
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  const messages: string[] = []
  const hooks = new Map<string, (event: Args, ctx: unknown) => any>()
  const ctx = {
    cwd: dir, hasUI: true,
    ui: { notify: (text: string) => messages.push(text) },
  }
  attach({
    on: (name: string, fn: (event: Args, ctx: unknown) => any) => hooks.set(name, fn),
    registerFlag() {},
    getFlag: (name: string) => flags[name],
  } as unknown as Parameters<typeof attach>[0])
  let nextId = 0
  const emit = (type: string, data: Args = {}) => hooks.get(type)?.({ type, ...data }, ctx)
  t.after(async () => { await emit("session_shutdown") })
  const begin = () => emit("before_agent_start", { prompt: "task", messageType: "user" })
  const finish = (extra: Args = {}) => emit("agent_before_settle", {
    outcome: "completed", entries: [], continue: false,
    context: { canContinue: false, pendingMessages: [], llmMessages: [{ role: "assistant", stopReason: "stop" }] },
    ...extra,
  })
  async function tool(toolName: string, input: Args, failed = false, text = "ok") {
    const id = { toolName, toolCallId: String(nextId++) }
    const decision = await emit("tool_call", { ...id, input })
    if (!decision?.block) await emit("tool_execution_start", { ...id, args: input })
    await emit("tool_execution_end", {
      ...id, isError: failed || !!decision?.block, durationMs: decision?.block ? undefined : 1,
      result: { content: [{ type: "text", text }] },
    })
    return decision
  }
  return { begin, finish, tool, messages, emit, dir }
}

test("six equivalent reads in twelve block a repeat, without banning a different range", async t => {
  const h = host(t)
  await h.begin()
  for (let i = 0; i < 6; i++) {
    assert.equal(await h.tool("read", { path: "a", offset: 1 }), undefined)
    assert.equal(await h.tool("read", { path: "b", offset: i + 1 }), undefined)
  }
  const blocked = await h.tool("read", { offset: 1, path: "a" })
  assert.equal(blocked.block, true)
  assert.ok(!blocked.terminate)
  assert.equal(await h.tool("read", { path: "a", offset: 2 }), undefined)
})

test("alternating two reads stops both, but progress reopens them", async t => {
  const h = host(t)
  await h.begin()
  for (let i = 0; i < 10; i++) {
    assert.equal(await h.tool("read", { path: String(i % 2) }), undefined)
  }
  assert.equal((await h.tool("read", { path: "0" })).block, true)
  assert.equal((await h.tool("read", { path: "1" })).terminate, true)
  await h.tool("edit", { path: "0" })
  assert.equal(await h.tool("read", { path: "0" }), undefined)
})

test("blocked attempts do not count as executions, failures survive intervening reads", async t => {
  const h = host(t)
  await h.begin()
  const args = { command: "check private-value" }
  for (let i = 0; i < 3; i++) {
    assert.equal(await h.tool("bash", args, true), undefined)
    await h.tool("read", { path: String(i) })
  }
  const blocked = await h.tool("bash", args, true)
  assert.equal(blocked.block, true)
  assert.doesNotMatch(blocked.reason, /private-value/)
  assert.equal((await h.tool("bash", args)).terminate, true)
  await h.emit("agent_settled", { aborted: false })
  await h.begin()
  assert.equal(await h.tool("bash", args), undefined)
})

test("edit-test cycles and changing shell output make progress", async t => {
  const h = host(t)
  await h.begin()
  for (let i = 0; i < 15; i++) {
    assert.equal(await h.tool("bash", { command: "poll" }, false, String(i)), undefined)
  }
  for (let i = 0; i < 8; i++) {
    await h.tool("write", { path: "a", content: String(i) })
    assert.equal(await h.tool("bash", { command: "test" }, true), undefined)
  }
  assert.equal(await h.finish(), undefined)
  assert.deepEqual(h.messages, [])
})

test("an unchanged or empty file fails, one correction preserves other handler entries", async t => {
  const h = host(t, { "guard-file": "answer.txt" })
  const target = join(h.dir, "answer.txt")
  writeFileSync(target, "old")
  await h.begin()
  writeFileSync(target, "old")
  const original = { type: "custom", customType: "other" }
  const action = await h.finish({ entries: [original] })
  assert.equal(action.continue, true)
  assert.equal(action.entries[0], original)
  assert.equal(action.entries[1].type, "custom_message")
  assert.equal(action.entries[1].display, false)
  writeFileSync(target, "")
  assert.ok(!(await h.finish())?.continue)
  assert.match(h.messages.join(" "), /unverified/i)
})

test("success requires a changed file and the exact successful check after the last edit", async t => {
  const h = host(t, { "guard-file": "new.txt", "guard-check": "npm test" })
  await h.begin()
  await h.tool("bash", { command: "npm test" })
  writeFileSync(join(h.dir, "new.txt"), "done")
  await h.tool("write", { path: "new.txt" })
  await h.tool("bash", { command: "npm test --dry-run" })
  assert.equal((await h.finish()).continue, true)
  await h.tool("bash", { command: "npm test" })
  assert.ok(!(await h.finish())?.continue)
  assert.match(h.messages.join(" "), /\bverified\b/i)
})

test("a failing recheck cancels a pass and a correction never renews its own budget", async t => {
  const h = host(t, { "guard-check": "verify" })
  await h.begin()
  await h.tool("bash", { command: "verify" })
  await h.tool("bash", { command: "verify" }, true)
  assert.equal((await h.finish()).continue, true)
  assert.ok(!(await h.finish())?.continue)
  assert.match(h.messages.join(" "), /unverified/i)
})

test("a blocked check, a tool that never ran and a stale result cannot provide proof", async t => {
  const h = host(t, { "guard-check": "check" })
  await h.begin()
  const id = { toolCallId: "f", toolName: "bash" }
  await h.emit("tool_call", { ...id, input: { command: "check" } })
  await h.emit("tool_execution_end", { ...id, isError: false })
  assert.equal((await h.finish()).continue, true)
})

test("errors, aborts, pending work and other continuations never trigger an extra request", async t => {
  for (const condition of [
    { outcome: "error" }, { outcome: "aborted" }, { continue: true },
    { context: { canContinue: false, pendingMessages: [], llmMessages: [] } },
    { context: { canContinue: true, pendingMessages: [], llmMessages: [{ role: "toolResult" }] } },
    { context: { canContinue: false, pendingMessages: [], llmMessages: [{ role: "assistant", stopReason: "length" }] } },
    { context: { canContinue: true, pendingMessages: [{}] } },
  ]) {
    const h = host(t, { "guard-file": "out" })
    await h.begin()
    assert.ok(!(await h.finish(condition))?.continue)
  }
})

test("symlinks, absolute paths and traversal never become file proof", async t => {
  for (const file of ["link", "../escape", "/outside", "nested/file"]) {
    const h = host(t, { "guard-file": file })
    symlinkSync(h.dir, join(h.dir, "nested"))
    await h.begin()
    writeFileSync(join(h.dir, "file"), "text")
    symlinkSync("file", join(h.dir, "link"))
    assert.ok(!(await h.finish())?.continue)
    assert.match(h.messages.join(" "), /unverified/i)
  }
})

test("completion flags are single use and do not affect a later conversation", async t => {
  const h = host(t, { "guard-file": "answer.txt" })
  await h.begin()
  assert.equal((await h.finish()).continue, true)
  await h.emit("agent_settled", { aborted: false })
  await h.begin()
  assert.equal(await h.finish(), undefined)
})

test("observe mode reports a loop and missing evidence without blocking or continuing", async t => {
  const h = host(t, { "guard-observe": true, "guard-file": "missing.txt" })
  await h.begin()
  for (let i = 0; i < 9; i++) assert.equal(await h.tool("read", { path: "log" }), undefined)
  assert.ok(!(await h.finish())?.continue)
  assert.match(h.messages.join(" "), /would block/i)
  assert.match(h.messages.join(" "), /unverified/i)
})

test("a live log with changing output and an actual new edit remain usable", async t => {
  const h = host(t)
  await h.begin()
  for (let i = 0; i < 15; i++) {
    assert.equal(await h.tool("read", { path: "changing.log" }, false, "frame " + i), undefined)
  }
  for (let i = 0; i < 3; i++) await h.tool("bash", { command: "status" })
  assert.equal((await h.tool("bash", { command: "status" })).block, true)
  await h.tool("edit", { path: "report" })
  assert.equal(await h.tool("bash", { command: "status" }), undefined)
})

test("a check that finishes after a concurrent edit cannot verify that edit", async t => {
  const h = host(t, { "guard-check": "tests" })
  await h.begin()
  const id = { toolName: "bash", toolCallId: "parallel" }
  await h.emit("tool_execution_start", { ...id, args: { command: "tests" } })
  await h.tool("edit", { path: "file" })
  await h.emit("tool_execution_end", { ...id, durationMs: 3, isError: false })
  assert.equal((await h.finish()).continue, true)
})

test("unobserved changes to the required file invalidate an earlier check", async t => {
  const h = host(t, { "guard-check": "tests", "guard-file": "out" })
  await h.begin()
  const file = join(h.dir, "out")
  writeFileSync(file, "first")
  await h.tool("bash", { command: "tests" })
  writeFileSync(file, "second")
  assert.equal((await h.finish()).continue, true)
})

test("the same write payload cannot masquerade as progress indefinitely", async t => {
  const h = host(t)
  await h.begin()
  const input = { path: "a", content: "same" }
  for (let i = 0; i < 3; i++) assert.equal(await h.tool("write", input), undefined)
  assert.equal((await h.tool("write", input)).block, true)
  assert.equal(await h.tool("write", { ...input, content: "new" }), undefined)
})

test("an aborted task consumes its evidence request and leaves no history", async t => {
  const h = host(t, { "guard-file": "missing" })
  await h.begin()
  for (let i = 0; i < 6; i++) await h.tool("read", { path: "log" })
  await h.emit("agent_settled", { aborted: true })
  await h.begin()
  assert.equal(await h.tool("read", { path: "log" }), undefined)
  assert.equal(await h.finish(), undefined)
})

test("the short correction names only an output already requested by the user", async t => {
  const h = host(t, { "guard-file": "result.json", "guard-check": "private-argument" })
  await h.emit("before_agent_start", { messageType: "user", prompt: "Write result.json" })
  const action = await h.finish()
  assert.match(action.entries[0].content, /result\.json/)
  assert.doesNotMatch(action.entries[0].content, /private-argument/)
})

test("length recovery never replays a partial tool call, cancellation or provider failure", async t => {
  const flags = { "guard-recover-length": true, "guard-file": "missing.txt" }
  for (const ending of [
    { role: "assistant", stopReason: "length", content: [{ type: "toolCall" }] },
    { role: "assistant", stopReason: "aborted", content: [] },
    { role: "assistant", stopReason: "error", content: [] },
  ]) {
    const h = host(t, flags)
    await h.begin()
    await h.emit("message_end", { message: ending })
    const context = { canContinue: false, pendingMessages: [], llmMessages: [ending] }
    assert.ok(!(await h.finish({ context }))?.continue)
  }
})

test("a missing langc warns once and never claims evidence or requests work", async t => {
  const before = process.env.PI_PROGRESS_GUARD_LANGC
  const h = host(t, { "guard-file": "report.txt" })
  process.env.PI_PROGRESS_GUARD_LANGC = join(h.dir, "missing-langc")
  try {
    await h.begin()
  } finally {
    if (before === undefined) delete process.env.PI_PROGRESS_GUARD_LANGC
    else process.env.PI_PROGRESS_GUARD_LANGC = before
  }
  writeFileSync(join(h.dir, "report.txt"), "ok")
  assert.equal(await h.tool("read", { path: "report.txt" }), undefined)
  assert.equal(await h.finish(), undefined)
  assert.equal(h.messages.length, 1)
  assert.match(h.messages[0], /unverified/i)
  assert.match(h.messages[0], /langc/)
})

test("session shutdown detaches outstanding tools and the next task starts clean", async t => {
  const h = host(t, { "guard-check": "tests" })
  await h.begin()
  const id = { toolName: "bash", toolCallId: "orphan" }
  await h.emit("tool_execution_start", { ...id, args: { command: "tests" } })
  await h.emit("session_shutdown")
  await h.emit("tool_execution_end", { ...id, durationMs: 1, isError: false })
  assert.equal(await h.finish(), undefined)
  assert.deepEqual(h.messages, [])
  await h.begin()
  for (let i = 0; i < 3; i++) assert.equal(await h.tool("bash", { command: "tests" }), undefined)
  assert.equal((await h.tool("bash", { command: "tests" })).block, true)
})

test("an earlier projected stop cannot turn a partial tool call into a retry", async t => {
  const h = host(t, { "guard-file": "report.txt", "guard-recover-length": true })
  await h.begin()
  await h.emit("message_end", { message: {
    role: "assistant", stopReason: "length", content: [{ type: "toolCall" }],
  } })
  assert.equal(await h.finish(), undefined)
  assert.match(h.messages.join(" "), /unverified/i)
})

test("when a projection still ends in stop, an interrupted response cannot start a retry", async t => {
  for (const stopReason of ["aborted", "error"]) {
    const h = host(t, { "guard-file": "report.txt", "guard-recover-length": true })
    await h.begin()
    await h.emit("message_end", { message: { role: "assistant", stopReason, content: [] } })
    assert.equal(await h.finish(), undefined)
    assert.match(h.messages.join(" "), /unverified/i)
  }
})

test("overlapping requests preserve reply order and isolate the next task", async t => {
  const h = host(t)
  await h.begin()
  await Promise.all(Array.from({ length: 6 }, () => h.tool("read", { path: "same" })))
  const actions = await Promise.all(["same", "other", "same"].map(path => h.tool("read", { path })))
  assert.deepEqual(actions.map(action => action?.terminate), [false, undefined, true])
  await h.begin()
  assert.equal(await h.tool("read", { path: "same" }), undefined)
})

test("unexpected worker output resolves every queued request and warns once", async t => {
  const warnings: string[] = []
  const worker = startWorker(message => warnings.push(message))
  t.after(worker.close)
  // Deliberately truncate the handshake. The service sends an error frame.
  const replies = await Promise.all([worker.send("begin"), worker.send("start"), worker.send("start")])
  assert.deepEqual(replies, [undefined, undefined, undefined])
  assert.equal(await worker.send("start"), undefined)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /Invalid reply/)
})

test("a compiler process that exits early settles pending requests without a verdict", async t => {
  const warnings: string[] = []
  const before = process.env.PI_PROGRESS_GUARD_LANGC
  try {
    // The POSIX true utility exits immediately without reading the request.
    process.env.PI_PROGRESS_GUARD_LANGC = "true"
    const worker = startWorker(message => warnings.push(message))
    t.after(worker.close)
    const replies = await Promise.all([worker.send("begin", "-", "-", "no", "no"), worker.send("start")])
    assert.deepEqual(replies, [undefined, undefined])
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /exited unexpectedly|Cannot write/)
  } finally {
    if (before === undefined) delete process.env.PI_PROGRESS_GUARD_LANGC
    else process.env.PI_PROGRESS_GUARD_LANGC = before
  }
})
