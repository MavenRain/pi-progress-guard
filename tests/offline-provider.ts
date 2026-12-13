import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { fauxAssistantMessage as say, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai"

// Loaded explicitly by cli.test.ts only. No network, keys, model download or external service.
export default function offline(pi: ExtensionAPI) {
  const source = fauxProvider({
    provider: "guard-fixture", api: "guard-fixture-api",
    models: [{ id: "local", contextWindow: 32768, maxTokens: 2048 }],
    tokensPerSecond: 100000,
  })
  let id = 0
  const call = (name: string, input: Parameters<typeof fauxToolCall>[1]) =>
    say(fauxToolCall(name, input, { id: "call-" + ++id }), { stopReason: "toolUse" })

  switch (process.env.GUARD_CASE) {
    case "cutoff":
      source.setResponses([
        say("An unfinished sentence", { stopReason: "length" }),
        call("write", { path: "report.txt", content: "resumed" }),
        say("Recovered."),
      ])
      break
    case "cutoff-twice":
      source.setResponses([
        say("Incomplete", { stopReason: "length" }),
        say("Incomplete again", { stopReason: "length" }),
        say("Should never be requested."),
      ])
      break
    case "failed-check":
      source.setResponses([
        call("bash", { command: "wc -c report.txt" }),
        say("Passed."),
        call("write", { path: "report.txt", content: "fixed" }),
        call("bash", { command: "wc -c report.txt" }),
        say("Retested."),
      ])
      break
    case "recover":
      source.setResponses([
        say("Done already."),
        context => {
          if (!JSON.stringify(context.messages).includes("Recheck the user's task")) {
            throw new Error("The provider did not receive the correction")
          }
          return call("write", { path: "report.txt", content: "finished" })
        },
        call("bash", { command: "wc -c report.txt" }),
        say("Corrected."),
      ])
      break
    case "loop":
      source.setResponses([
        ...Array.from({ length: 10 }, () => call("read", { path: "source.txt" })),
        say("Loop escaped."),
      ])
      break
    case "stubborn":
      source.setResponses([say("Done."), say("Still done."), say("Budget exceeded.")])
      break
    case "plain":
      source.setResponses([say("Just an answer.")])
      break
    default:
      throw new Error("The offline provider is only for the CLI tests.")
  }
  pi.registerProvider(source.provider)
}
