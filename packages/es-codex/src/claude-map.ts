import path from "node:path"
import type { Part, ToolPart } from "@opencode-ai/sdk/v2"
import type { Place } from "./map"

// Claude Code's tools as message parts, in the shapes opencode's own tools use, so every client renders them as is.

export type Hunk = { oldStart: number; oldLines: number; newStart: number; newLines: number; lines: string[] }
type Input = Record<string, unknown>
type Shown = { tool: string; input: Input; title: string; metadata?: Record<string, unknown> }

const text = (value: unknown) => (typeof value === "string" ? value : "")
const near = (directory: string, file: string) => {
  const relative = path.relative(directory, file)
  return relative && !relative.startsWith("..") ? relative : file
}
const lines = (value: string) => (value ? value.replace(/\n$/, "").split("\n") : [])

/** One changed file, as the apply_patch tool describes it. */
export const changed = (directory: string, tool: string, input: Input, result?: { structuredPatch?: Hunk[]; type?: string; content?: string }) => {
  const file = text(input.file_path) || text(input.notebook_path)
  const made = tool === "Write" && (result ? result.type === "create" : false)
  const hunks = result?.structuredPatch ?? []
  const patch = hunks.length
    ? hunks.flatMap((hunk) => [`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`, ...hunk.lines]).join("\n")
    : tool === "Write"
      ? made ? text(input.content) : lines(text(input.content)).map((line) => `+${line}`).join("\n")
      : [...lines(text(input.old_string)).map((line) => `-${line}`), ...lines(text(input.new_string) || text(input.new_source)).map((line) => `+${line}`)].join("\n")
  const count = (sign: string) => (made ? (sign === "+" ? lines(patch).length : 0) : patch.split("\n").filter((line) => line.startsWith(sign)).length)
  return { filePath: file, relativePath: near(directory, file), type: made ? "add" : "update", patch, additions: count("+"), deletions: count("-") }
}

export const EDITS = ["Edit", "Write", "NotebookEdit"]

const show = (name: string, input: Input, directory: string, result?: Record<string, unknown>): Shown => {
  if (EDITS.includes(name)) {
    const file = changed(directory, name, input, result)
    return {
      tool: "apply_patch",
      input: { patchText: `*** ${file.type === "add" ? "Add" : "Update"} File: ${file.relativePath}` },
      title: file.relativePath,
      metadata: { files: [file], diff: file.patch },
    }
  }
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name)
  if (mcp) return { tool: `${mcp[1]}_${mcp[2]}`, input, title: mcp[2]! }
  switch (name) {
    case "Bash":
      return { tool: "bash", input: { command: text(input.command), ...(input.description ? { description: input.description } : {}) }, title: text(input.description) || text(input.command) }
    case "Read":
      return { tool: "read", input: { filePath: text(input.file_path), ...(input.offset ? { offset: input.offset } : {}), ...(input.limit ? { limit: input.limit } : {}) }, title: near(directory, text(input.file_path)) }
    case "Glob":
    case "Grep":
      return { tool: name.toLowerCase(), input, title: text(input.pattern) }
    case "WebFetch":
      return { tool: "webfetch", input, title: text(input.url) }
    case "WebSearch":
      return { tool: "websearch", input, title: text(input.query) }
    case "Task":
    case "Agent":
      return { tool: "claude_agent", input: { description: text(input.description), prompt: text(input.prompt) }, title: text(input.description) || "Helper" }
    case "TodoWrite":
      return { tool: "todowrite", input, title: "To-dos" }
    case "AskUserQuestion":
      return { tool: "question", input, title: "Question" }
    case "ExitPlanMode":
      return { tool: "plan", input, title: "Plan" }
    default:
      return { tool: name.toLowerCase(), input, title: text(input.description) || text(input.subject) || text(input.skill) || name }
  }
}

export type Result = { output: string; error: boolean; data?: Record<string, unknown> }

export const toolPart = (place: Place, callID: string, name: string, input: Input, result?: Result): ToolPart => {
  const shown = show(name, input, place.directory, result?.data)
  const base = { id: place.id, sessionID: place.sessionID, messageID: place.messageID, type: "tool" as const, callID, tool: shown.tool }
  const metadata = { ...shown.metadata, claude: { tool: name, input } }
  if (!result) return { ...base, state: { status: "running", input: shown.input, title: shown.title, metadata, time: { start: place.start } } }
  const time = { start: place.start, end: Date.now() }
  // What the person sees is the change itself, not the note Claude gets about it.
  const output = EDITS.includes(name) ? shown.title : result.output
  const full = { ...metadata, ...(name === "Bash" ? { output } : {}) }
  if (result.error) return { ...base, state: { status: "error", input: shown.input, error: result.output || "The tool failed", metadata: full, time } }
  return { ...base, state: { status: "completed", input: shown.input, title: shown.title, output, metadata: full, time } }
}

/** The tool call a part was made from, so its result can be added later, by another process if need be. */
export const calledBy = (part: Part | undefined) => {
  if (part?.type !== "tool" || !("metadata" in part.state)) return
  return part.state.metadata?.claude as { tool: string; input: Input } | undefined
}

/** A tool result is a string or a list of blocks; only its words are kept. */
export const words = (content: unknown): string =>
  typeof content === "string" ? content : Array.isArray(content) ? content.flatMap((block: { type?: string; text?: string }) => (block.type === "text" && block.text ? [block.text] : [])).join("\n") : ""
