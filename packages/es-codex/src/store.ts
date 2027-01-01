import { Database } from "bun:sqlite"
import { chmodSync, mkdirSync } from "node:fs"
import path from "node:path"
import type { Message, Part, ProjectSummary, Session, SessionV1InputReceipt, Todo } from "@opencode-ai/sdk/v2"

// Codex keeps the conversation; this keeps what the session API needs on top of it: the ids clients hold, the record
// each list shows, and the mail receipts es reads back. One JSON document per row, keyed by the ids in the API.

export type Receipt = SessionV1InputReceipt
export type Origin = { kind: "person" | "agent"; request?: { mail: string; editspace?: string; input: string } }
export type Row = {
  info: Session
  project: ProjectSummary | null
  /** The program's own name for the conversation. */
  thread?: string
  /** Claude Code only: the conversation exists on disk, so it is resumed rather than started. */
  begun?: boolean
  /** The process id of a terminal that has the conversation to itself. */
  terminal?: number
  /** Proves to the Porter tools which session is calling. */
  token: string
  origin?: Origin
  todos: Todo[]
  /** Newest turn already turned into messages, so history read back from Codex is not added twice. */
  turns: string[]
}

export type Store = ReturnType<typeof open>

export const open = (file: string) => {
  if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const db = new Database(file, { create: true })
  if (file !== ":memory:") chmodSync(file, 0o600)
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000;
    CREATE TABLE IF NOT EXISTS session(id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS message(id TEXT PRIMARY KEY, session TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS part(id TEXT PRIMARY KEY, session TEXT NOT NULL, message TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS item(session TEXT NOT NULL, id TEXT NOT NULL, message TEXT NOT NULL, part TEXT NOT NULL, PRIMARY KEY(session, id));
    CREATE TABLE IF NOT EXISTS input(session TEXT NOT NULL, id TEXT NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(session, id));
    CREATE INDEX IF NOT EXISTS message_session ON message(session, id);
    CREATE INDEX IF NOT EXISTS part_message ON part(message, id);
    CREATE INDEX IF NOT EXISTS input_session ON input(session, seq);`)
  const rows = new Map(
    (db.query("SELECT id, data FROM session").all() as { id: string; data: string }[]).map((row) => [row.id, JSON.parse(row.data) as Row]),
  )
  const read = <T>(sql: string, ...args: (string | number)[]) =>
    (db.query(sql).all(...args) as { data: string }[]).map((row) => JSON.parse(row.data) as T)
  const parts = (message: string) => read<Part>("SELECT data FROM part WHERE message=? ORDER BY id", message)
  const save = (row: Row) => {
    rows.set(row.info.id, row)
    db.query("INSERT OR REPLACE INTO session(id, data) VALUES(?, ?)").run(row.info.id, JSON.stringify(row))
  }
  return {
    get: (id: string) => rows.get(id),
    all: () => [...rows.values()],
    byThread: (thread: string) => [...rows.values()].find((row) => row.thread === thread),
    byToken: (token: string) => [...rows.values()].find((row) => row.token === token),
    save,
    remove: (id: string) => {
      rows.delete(id)
      for (const table of ["message", "part", "item", "input"]) db.query(`DELETE FROM ${table} WHERE session=?`).run(id)
      db.query("DELETE FROM session WHERE id=?").run(id)
    },
    message: (id: string) => read<Message>("SELECT data FROM message WHERE id=?", id)[0],
    saveMessage: (info: Message) => db.query("INSERT OR REPLACE INTO message(id, session, data) VALUES(?, ?, ?)").run(info.id, info.sessionID, JSON.stringify(info)),
    parts,
    part: (id: string) => read<Part>("SELECT data FROM part WHERE id=?", id)[0],
    savePart: (part: Part) =>
      db.query("INSERT OR REPLACE INTO part(id, session, message, data) VALUES(?, ?, ?, ?)").run(part.id, part.sessionID, part.messageID, JSON.stringify(part)),
    /** Newest `limit` messages before `before`, oldest first, with the cursor of the next older page. */
    page: (session: string, limit?: number, before?: string) => {
      const found = read<Message>("SELECT data FROM message WHERE session=? AND id<? ORDER BY id DESC LIMIT ?", session, before ?? "~", limit ? limit + 1 : -1)
      const items = (limit ? found.slice(0, limit) : found).reverse()
      return { items: items.map((info) => ({ info, parts: parts(info.id) })), cursor: limit && found.length > limit ? items[0]!.id : undefined }
    },
    item: (session: string, id: string) => db.query("SELECT message, part FROM item WHERE session=? AND id=?").get(session, id) as { message: string; part: string } | null,
    saveItem: (session: string, id: string, message: string, part: string) =>
      db.query("INSERT OR REPLACE INTO item(session, id, message, part) VALUES(?, ?, ?, ?)").run(session, id, message, part),
    input: (session: string, id: string) => read<Receipt>("SELECT data FROM input WHERE session=? AND id=?", session, id)[0],
    inputs: (session: string) => read<Receipt>("SELECT data FROM input WHERE session=? ORDER BY seq", session),
    saveInput: (receipt: Receipt) =>
      db.query("INSERT OR REPLACE INTO input(session, id, seq, data) VALUES(?, ?, ?, ?)").run(receipt.sessionID, receipt.requestID, receipt.admittedSeq, JSON.stringify(receipt)),
    nextSeq: (session: string) => (db.query("SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM input WHERE session=?").get(session) as { seq: number }).seq,
    close: () => db.close(),
  }
}
