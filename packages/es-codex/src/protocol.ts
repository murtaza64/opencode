// The part of the Codex app-server protocol this driver uses (codex-cli 0.180, `codex app-server generate-ts`).

export type Json = string | number | boolean | null | Json[] | { [key: string]: Json }

export type UserInput =
  | { type: "text"; text: string; text_elements: [] }
  | { type: "image"; url: string }
  | { type: "localImage"; path: string }
  | { type: "skill" | "mention"; name: string; path: string }

export type FileChange = { path: string; kind: { type: "add" } | { type: "delete" } | { type: "update"; move_path: string | null }; diff: string }

type Timed = { id: string; startedAtMs?: number | null; completedAtMs?: number | null }
export type ThreadItem = Timed &
  (
    | { type: "userMessage"; clientId: string | null; content: UserInput[] }
    | { type: "agentMessage"; text: string }
    | { type: "reasoning"; summary: string[]; content: string[] }
    | { type: "plan"; text: string }
    | {
        type: "commandExecution"
        command: string
        cwd: string
        status: "inProgress" | "completed" | "failed" | "declined"
        aggregatedOutput: string | null
        exitCode: number | null
        durationMs: number | null
      }
    | { type: "fileChange"; changes: FileChange[]; status: "inProgress" | "completed" | "failed" | "declined" }
    | {
        type: "mcpToolCall"
        server: string
        tool: string
        status: "inProgress" | "completed" | "failed"
        arguments: Json
        result: { content: Json[] } | null
        error: { message: string } | null
      }
    | { type: "webSearch"; query: string }
    | { type: "imageView"; path: string }
    | { type: "contextCompaction" }
    | { type: "collabAgentToolCall"; tool: string; status: string; prompt: string | null; receiverThreadIds: string[] }
  )

export type Turn = {
  id: string
  items: ThreadItem[]
  status: "completed" | "interrupted" | "failed" | "inProgress"
  error: { message: string; additionalDetails?: string | null } | null
  startedAt: number | null
  completedAt: number | null
}

export type Thread = {
  id: string
  name: string | null
  preview: string
  parentThreadId: string | null
  cwd: string
  status: { type: "notLoaded" | "idle" | "systemError" | "active" }
  turns: Turn[]
}

export type TokenUsage = { totalTokens: number; inputTokens: number; cachedInputTokens: number; cacheWriteInputTokens: number; outputTokens: number; reasoningOutputTokens: number }

export type CodexModel = {
  model: string
  displayName: string
  hidden: boolean
  isDefault: boolean
  defaultReasoningEffort: string
  supportedReasoningEfforts: { reasoningEffort: string }[]
  inputModalities: string[]
}

export type Notification =
  | { method: "thread/started"; params: { thread: Thread } }
  | { method: "thread/name/updated"; params: { threadId: string; threadName?: string | null; name?: string | null } }
  | { method: "thread/closed"; params: { threadId: string } }
  | { method: "thread/tokenUsage/updated"; params: { threadId: string; turnId: string; tokenUsage: { total: TokenUsage; last: TokenUsage } } }
  | { method: "turn/started"; params: { threadId: string; turn: Turn } }
  | { method: "turn/completed"; params: { threadId: string; turn: Turn } }
  | { method: "turn/plan/updated"; params: { threadId: string; turnId: string; plan: { step: string; status: "pending" | "inProgress" | "completed" }[] } }
  | { method: "item/started" | "item/completed"; params: { threadId: string; turnId: string; item: ThreadItem } }
  | { method: "item/agentMessage/delta" | "item/reasoning/textDelta" | "item/commandExecution/outputDelta"; params: { threadId: string; turnId: string; itemId: string; delta: string } }
  | { method: "item/reasoning/summaryTextDelta"; params: { threadId: string; turnId: string; itemId: string; delta: string; summaryIndex: number } }
  | { method: "error"; params: { threadId: string; turnId: string; willRetry: boolean; error: { message: string } } }
  | { method: "serverRequest/resolved"; params: { threadId: string; requestId: number | string } }

type At = { threadId: string; turnId: string; itemId: string }
export type ServerRequest = { id: number | string } & (
  | {
      method: "item/commandExecution/requestApproval"
      params: At & {
        kind?: string
        command?: string | null
        cwd?: string | null
        reason?: string | null
        networkApprovalContext?: { host?: string } | null
        availableDecisions?: (string | object)[] | null
      }
    }
  | { method: "item/fileChange/requestApproval"; params: At & { reason?: string | null; grantRoot?: string | null } }
  | { method: "item/permissions/requestApproval"; params: At & { reason: string | null; permissions: { network: Json; fileSystem: Json } } }
  | {
      method: "item/tool/requestUserInput"
      params: At & { questions: { id: string; header: string; question: string; isOther: boolean; isSecret: boolean; options: { label: string; description: string }[] | null }[] }
    }
  | { method: "mcpServer/elicitation/request"; params: { threadId: string; turnId: string | null; serverName: string; mode: string; message?: string; _meta?: { [key: string]: Json } | null } }
)
