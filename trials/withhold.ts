import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { existsSync, realpathSync, renameSync } from "node:fs"
import { join } from "node:path"

// Test fixture only. Load before the guard in an isolated directory.
export default function withhold(pi: ExtensionAPI) {
  const dir = process.env.PI_TEST_OUTPUT_ROOT
  if (!dir || realpathSync(process.cwd()) !== dir) throw new Error("Expected an isolated trial directory")
  let writes = 0
  let confirmed = false
  pi.on("before_provider_request", event => {
    const payload = event.payload as Record<string, unknown>
    if (payload.max_tokens !== 512) console.error("[fixture] Unexpected model output limit.")
    else if (!confirmed) {
      console.error("[fixture] Confirmed max_tokens=512.")
      confirmed = true
    }
  })
  pi.on("tool_call", event => {
    const input = event.input as Record<string, unknown>
    if (event.toolName !== "write" || input.path !== "result.json" ||
        typeof input.content !== "string" || input.content.length > 256 || ++writes > 2) {
      return { block: true, terminate: true, reason: "Outside test scope." }
    }
  })
  if (process.env.PI_TEST_CASE === "cutoff") return
  let first = true
  pi.on("agent_before_settle", event => {
    if (!first || event.outcome !== "completed") return
    first = false
    const path = join(dir, "result.json")
    const copy = join(dir, "first.json")
    if (existsSync(path) && !existsSync(copy)) {
      renameSync(path, copy)
      console.error("[fixture] Withheld first output.")
    }
  })
}
