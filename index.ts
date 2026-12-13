import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { digest, snapshot } from "./src/evidence.ts"
import { startWorker } from "./src/worker.ts"

const tracked = new Set(["read", "grep", "find", "ls", "edit", "write", "bash"])

interface Call {
  name: string
  key: string
  stamp: Promise<string | undefined>
  command: string
}

interface Task {
  worker: ReturnType<typeof startWorker>
  pending: Map<string, Call>
  file?: string
  label?: string
  check: string
}

function report(ctx: ExtensionContext, text: string, warning = false) {
  const message = "[progress-guard] " + text
  if (ctx.hasUI) ctx.ui.notify(message, warning ? "warning" : "info")
  else console.error(message)
}

function renderSettlement(ctx: ExtensionContext, action: string, label?: string) {
  if (action === "ok") return
  if (action === "verified") return report(ctx, "Verified the requested evidence.")
  if (action === "aborted") return report(ctx, "Unverified. The run did not complete.", true)
  if (action === "invalid") return report(ctx, "Unverified. Invalid requirement or inaccessible output file.", true)

  const [step, need] = action.split("-")
  const missing: string[] = []
  if (need !== "check") missing.push("a changed nonempty output file" + (label ? " (" + label + ")" : ""))
  if (need !== "file") missing.push("a successful run of the requested check after the latest change")
  const reason = "Missing " + missing.join(" and ") + "."
  if (step === "missing") return report(ctx, "Unverified. " + reason, true)
  report(ctx, reason + " Requesting one correction.", true)
  return reason + (step === "recover"
    ? " Response cut short. Skip the explanation. Use the authorized tool now or state one blocker."
    : " Recheck the user's task. Use the authorized tool now or report the blocker briefly.")
}

export default function progressGuard(pi: ExtensionAPI) {
  pi.registerFlag("guard-observe", {
    type: "boolean", description: "Report decisions without blocking or requesting another response",
  })
  pi.registerFlag("guard-recover-length", {
    type: "boolean", description: "Allow one evidence correction after a truncated answer with no tool call",
  })
  pi.registerFlag("guard-file", {
    type: "string", description: "First task must change this nonempty workspace file",
  })
  pi.registerFlag("guard-check", {
    type: "string", description: "First task must pass this exact bash tool command after edits",
  })

  let current: Task | undefined
  let armed = true
  function close() {
    current?.worker.close()
    current = undefined
  }
  pi.on("agent_settled", close)
  pi.on("session_shutdown", close)

  pi.on("before_agent_start", async (event, ctx) => {
    close()
    // Invocation flags belong to the first user request, regardless of how it ends.
    const first = armed && event.messageType === "user"
    if (first) armed = false
    const path = first && pi.getFlag("guard-file")
    const file = typeof path === "string" ? path : undefined
    const label = first && file && /^[a-zA-Z0-9._/-]{1,160}$/.test(file) && event.prompt.includes(file) ? file : undefined
    const command = first && pi.getFlag("guard-check")
    const check = typeof command !== "string" ? "-" : command.trim() ? digest(command) : "!"
    const worker = startWorker(reason => report(ctx, "Unverified. " + reason + " Guard inactive for this task.", true))
    current = { worker, file, label, check, pending: new Map() }
    await worker.send("begin", snapshot(ctx.cwd, file), check,
      pi.getFlag("guard-observe") === true ? "yes" : "no",
      pi.getFlag("guard-recover-length") === true ? "yes" : "no")
  })

  pi.on("tool_call", async ({ toolName, input }, ctx) => {
    const run = current
    if (!run || !tracked.has(toolName)) return
    const action = await run.worker.send("call", toolName, digest([toolName, input]))
    if (!action || run !== current || action === "ok") return
    if (action === "observe") return report(ctx, "Would block repeated " + toolName + ".", true)
    const terminate = action.startsWith("stop-")
    report(ctx, "Blocked repeated " + toolName +
      (terminate ? ". Requested a stop." : ". Requested a different approach."), true)
    const issue = action.endsWith("-failure") ? "Repeated failure." : "Repeated result."
    return {
      block: true, terminate,
      reason: issue + " Use the previous evidence, try a different approach, or report the blocker.",
    }
  })

  pi.on("tool_execution_start", async ({ toolCallId, toolName, args }) => {
    const run = current
    if (!run || !tracked.has(toolName)) return
    const stamp = run.worker.send("start")
    run.pending.set(toolCallId, {
      name: toolName, key: digest([toolName, args]), stamp,
      command: toolName === "bash" && typeof args?.command === "string" ? digest(args.command) : "-",
    })
    await stamp
  })

  pi.on("tool_execution_end", async (event, ctx) => {
    const run = current
    const call = run?.pending.get(event.toolCallId)
    if (!run || !call) return
    run.pending.delete(event.toolCallId)
    if (event.durationMs === undefined) return
    const stamp = await call.stamp
    if (!stamp || run !== current) return
    const after = call.command !== "-" && call.command === run.check ? snapshot(ctx.cwd, run.file) : "-"
    await run.worker.send("end", call.name, call.key, stamp, event.isError ? "failed" : "ok",
      digest(event.result?.content), call.command, after)
  })

  // Pi can omit a truncated assistant response from its projected conversation.
  pi.on("message_end", async ({ message }) => {
    if (!current) return
    let status = "other"
    if (message.role === "assistant") {
      if (message.stopReason === "length") {
        status = message.content.some(part => part.type === "toolCall") ? "partial" : "length"
      } else if (message.stopReason === "error" || message.stopReason === "aborted") {
        status = message.stopReason
      }
    }
    await current.worker.send("message", status)
  })

  pi.on("agent_before_settle", async (event, ctx) => {
    const run = current
    if (!run) return
    const pending = event.continue || event.context.pendingMessages.length
    const last = pending ? undefined : event.context.llmMessages.at(-1)
    const action = await run.worker.send("settle", pending ? "pending" : event.outcome,
      last?.role === "assistant" && last.stopReason === "stop" ? "stop" : "other",
      pending ? "-" : snapshot(ctx.cwd, run.file))
    if (!action || current !== run) return
    const content = renderSettlement(ctx, action, run.label)
    if (content) return {
      entries: [...event.entries, {
        type: "custom_message" as const, customType: "progress-guard", display: false, content,
      }],
      continue: true,
    }
  })
}
