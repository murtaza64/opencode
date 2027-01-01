import type { Json } from "./protocol"
import type { Row } from "./store"

// The three tools every session gets for reaching Porter, as a stateless MCP server over HTTP. The token in the
// session's own settings says who is calling; the caller never names itself.

export type Call = { tool: "report_progress" | "ask_porter" | "hand_over"; text: string; id: string }

const text = (description: string) => ({ type: "object", properties: { text: { type: "string", description } }, required: ["text"], additionalProperties: false })
const TOOL_LIST = [
  {
    name: "report_progress",
    description: "Tell Porter how the work is going, in a sentence or two. Porter reads it later; nobody is interrupted and nothing comes back.",
    inputSchema: text("What changed since the last report"),
  },
  {
    name: "ask_porter",
    description:
      "Ask Porter something you cannot go on without. Porter is woken. The answer does not come back from this call: end your turn, and it arrives as your next message. Porter cannot approve commands or spending for the person.",
    inputSchema: text("One question, with the choices if there are any"),
  },
  {
    name: "hand_over",
    description: "Give the finished result to whoever asked for the work: what was done, where it is, and anything left open. Call it once, when the work is done or cannot be.",
    inputSchema: text("The result, short and complete"),
  },
]
const INSTRUCTIONS =
  "You run inside Electric Sheep. Porter is the agent that looks after the person's work there. Use these tools to reach Porter; your chat replies are only read by someone who opens this session."

type Message = { jsonrpc: "2.0"; id?: number | string; method?: string; params?: { name?: string; arguments?: { text?: unknown }; protocolVersion?: string; _meta?: { [key: string]: Json } } }

export const serveTools = (options: { session: (token: string) => Row | undefined; call: (row: Row, call: Call) => Promise<string> }) => async (request: Request) => {
  const row = options.session(request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "")
  if (!row) return new Response("Unauthorized", { status: 401 })
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 })
  const message = (await request.json().catch(() => undefined)) as Message | undefined
  if (!message?.method) return new Response("Bad request", { status: 400 })
  if (message.id === undefined) return new Response(null, { status: 202 })
  const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: message.id, result })
  if (message.method === "initialize")
    return reply({
      protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "porter", version: "0.1.0" },
      instructions: INSTRUCTIONS,
    })
  if (message.method === "ping") return reply({})
  if (message.method === "tools/list") return reply({ tools: TOOL_LIST })
  if (message.method !== "tools/call") return Response.json({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } })
  const tool = TOOL_LIST.find((item) => item.name === message.params?.name)?.name as Call["tool"] | undefined
  const body = typeof message.params?.arguments?.text === "string" ? message.params.arguments.text.trim() : ""
  const result = (value: string, isError = false) => reply({ content: [{ type: "text", text: value }], ...(isError ? { isError } : {}) })
  if (!tool) return result("No such tool", true)
  if (!body) return result("Say something in `text`", true)
  // Codex and Claude Code both name the call, so a retried request stays one piece of mail.
  const id = message.params?._meta?.callId ?? message.params?._meta?.["claudecode/toolUseId"]
  return options.call(row, { tool, text: body, id: typeof id === "string" ? id : crypto.randomUUID() }).then(
    (value) => result(value),
    (error) => result(error instanceof Error ? error.message : String(error), true),
  )
}
