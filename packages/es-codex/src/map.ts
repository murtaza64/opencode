import path from "node:path"
import type { Part, ToolState } from "@opencode-ai/sdk/v2"
import type { Json, ThreadItem } from "./protocol"

// One Codex item becomes one message part, in the shapes opencode's own tools use, so every client renders it as is.

export type Place = { id: string; sessionID: string; messageID: string; directory: string; start: number }

/** Codex wraps commands in the login shell; the person should read the command itself. */
export const plainCommand = (command: string) => {
  const wrapped = /^(?:\S*\/)?(?:ba|z|da)?sh -l?c (['"]?)([\s\S]*)\1$/.exec(command.trim())
  if (!wrapped) return command
  return wrapped[1] === "'" ? wrapped[2]!.replaceAll(`'\\''`, "'").replaceAll(`'"'"'`, "'") : wrapped[1] === '"' ? wrapped[2]!.replace(/\\(["\\$`])/g, "$1") : wrapped[2]!
}

const lines = (text: string) => text.replace(/\n$/, "").split("\n").length
const count = (diff: string, sign: string) => diff.split("\n").filter((line) => line.startsWith(sign) && !line.startsWith(sign.repeat(3))).length

export const toPart = (item: ThreadItem, place: Place, done: boolean): Part | undefined => {
  const base = { id: place.id, sessionID: place.sessionID, messageID: place.messageID }
  const start = item.startedAtMs ?? place.start
  const end = item.completedAtMs ?? Date.now()
  const tool = (name: string, input: Record<string, unknown>, result: { title: string; output?: string; error?: string; metadata?: Record<string, unknown> }): Part => {
    const metadata = result.metadata ?? {}
    const state: ToolState = !done
      ? { status: "running", input, title: result.title, metadata: { ...metadata, output: result.output ?? "" }, time: { start } }
      : result.error !== undefined
        ? { status: "error", input, error: result.error, metadata: { ...metadata, output: result.output ?? "" }, time: { start, end } }
        : { status: "completed", input, title: result.title, output: result.output ?? "", metadata, time: { start, end } }
    return { ...base, type: "tool", callID: item.id, tool: name, state }
  }
  switch (item.type) {
    case "agentMessage":
      return { ...base, type: "text", text: item.text, time: { start, ...(done ? { end } : {}) } }
    case "plan":
      return { ...base, type: "text", text: item.text, time: { start, ...(done ? { end } : {}) } }
    case "reasoning": {
      const text = (item.summary.length ? item.summary : item.content).join("\n\n")
      // Codex reports an empty item when the model hides its reasoning.
      if (done && !text) return
      return { ...base, type: "reasoning", text, time: { start, ...(done ? { end } : {}) } }
    }
    case "commandExecution": {
      const command = plainCommand(item.command)
      const output = item.aggregatedOutput ?? ""
      return tool("bash", { command, ...(item.cwd === place.directory ? {} : { workdir: item.cwd }) }, {
        title: command,
        output,
        metadata: { output, exit: item.exitCode },
        ...(item.status === "declined" ? { error: "Not allowed" } : {}),
      })
    }
    case "fileChange": {
      const files = item.changes.map((change) => ({
        filePath: change.path,
        relativePath: path.relative(place.directory, change.path) || change.path,
        type: change.kind.type,
        patch: change.diff,
        // An added or deleted file arrives as its contents, not as a diff.
        additions: change.kind.type === "add" ? lines(change.diff) : count(change.diff, "+"),
        deletions: change.kind.type === "delete" ? lines(change.diff) : count(change.diff, "-"),
        ...(change.kind.type === "update" && change.kind.move_path ? { movePath: change.kind.move_path } : {}),
      }))
      const names = files.map((file) => file.relativePath).join(", ")
      const verbs = { add: "Add", update: "Update", delete: "Delete" }
      return tool("apply_patch", { patchText: files.map((file) => `*** ${verbs[file.type]} File: ${file.relativePath}`).join("\n") }, {
        title: names,
        output: names,
        metadata: { files, diff: item.changes.map((change) => change.diff).join("\n") },
        ...(item.status === "declined" ? { error: "Not allowed" } : item.status === "failed" ? { error: "The change could not be applied" } : {}),
      })
    }
    case "mcpToolCall": {
      const output = (item.result?.content ?? []).flatMap((entry) => (typeof record(entry).text === "string" ? [String(record(entry).text)] : [])).join("\n")
      return tool(`${item.server}_${item.tool}`, record(item.arguments), {
        title: item.tool,
        output,
        ...(item.status === "failed" ? { error: item.error?.message ?? (output || "The tool failed") } : {}),
      })
    }
    case "webSearch":
      return tool("websearch", { query: item.query }, { title: item.query })
    case "imageView":
      return tool("read", { filePath: item.path }, { title: path.basename(item.path) })
    case "collabAgentToolCall":
      return tool("codex_agent", { action: item.tool, ...(item.prompt ? { prompt: item.prompt } : {}) }, {
        title: item.prompt ? item.prompt.slice(0, 80) : item.tool,
        ...(item.status === "failed" ? { error: "The helper failed" } : {}),
      })
    case "contextCompaction":
      return { ...base, type: "compaction", auto: true }
    default:
      return
  }
}

const record = (value: Json | undefined): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? value : {})
