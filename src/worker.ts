import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"

const program = fileURLToPath(new URL("../guard.lang", import.meta.url))

// Each request has exactly one short, ordered reply. Pi can issue parallel tools.
const protocol = {
  begin: /^ready-v1$/,
  call: /^(ok|observe|(block|stop)-(failure|repeat))$/,
  start: /^\d+$/,
  end: /^ok$/,
  message: /^ok$/,
  settle: /^(ok|aborted|invalid|verified|(retry|recover|missing)-(file|check|both))$/,
}

interface Pending {
  expected: RegExp
  resolve: (line?: string) => void
  timer: NodeJS.Timeout
}

export function startWorker(warn: (reason: string) => void) {
  const compiler = process.env.PI_PROGRESS_GUARD_LANGC || "langc"
  const child = spawn(compiler, ["run", program, "main"], { stdio: ["pipe", "pipe", "ignore"] })
  const queue: Pending[] = []
  let buffer = ""
  let closed = false

  function close(reason?: string) {
    if (closed) return
    closed = true
    for (const item of queue.splice(0)) {
      clearTimeout(item.timer)
      item.resolve()
    }
    child.stdin.end()
    if (child.exitCode === null && child.signalCode === null) child.kill()
    if (reason) warn(reason)
  }

  child.on("error", () => close("Cannot start langc. Check PATH or PI_PROGRESS_GUARD_LANGC."))
  child.once("close", () => close("The errand-lang worker exited unexpectedly."))
  child.stdin.on("error", () => close("Cannot write to the errand-lang worker."))
  child.stdout.on("error", () => close("Cannot read from the errand-lang worker."))
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    buffer += chunk
    let boundary: number
    while ((boundary = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, boundary)
      buffer = buffer.slice(boundary + 1)
      const next = queue[0]
      if (!next?.expected.test(line)) return close("Invalid reply from the errand-lang worker.")
      queue.shift()
      clearTimeout(next.timer)
      next.resolve(line)
    }
    if (buffer.length > 64) close("Oversized reply from the errand-lang worker.")
  })

  function send(op: keyof typeof protocol, ...fields: string[]): Promise<string | undefined> {
    if (closed) return Promise.resolve(undefined)
    return new Promise(resolve => {
      const timer = setTimeout(() => close("The errand-lang worker timed out."), 5000)
      queue.push({ expected: protocol[op], resolve, timer })
      child.stdin.write([op, ...fields].join(" ") + "\n")
    })
  }

  return { send, close: () => close() }
}
