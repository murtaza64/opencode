// fork(session-supersession): the handoff fence. A fenced session accepts no new input and starts
// no new execution; its successor carries the work on. `pending` lets an execution that was
// already running settle, after which the fence commits; `committed` is final.
//
// The fence only closes the predecessor. It never runs, moves or rehomes anything in the successor.
export * as SessionSupersession from "./supersession.js"

import { and, eq } from "drizzle-orm"
import { Effect, Schema } from "effect"
import { SessionSupersession as Wire } from "@opencode/schema/session-supersession"
import { sameDirectory } from "@opencode/util/path"
import type { Database } from "../database/database.js"
import { ClosedError } from "./error.js"
import { SessionSchema } from "./schema.js"
import { SessionSupersessionTable } from "./sql.js"

type DatabaseService = Database.Interface["db"]
type Lookup = (sessionID: SessionSchema.ID) => Effect.Effect<SessionSchema.Info | undefined>

export const Receipt = Wire.Receipt
export type Receipt = Wire.Receipt

/** Where the successor may live; cross-directory is an explicit owner-handoff opt-in. */
export const Scope = Wire.Scope
export type Scope = Wire.Scope

/** The session is already fenced in favour of a different successor, or the fence is final. */
export class FencedError extends Schema.TaggedError<FencedError>()("Session.SupersessionFencedError", {
  sessionID: SessionSchema.ID,
  successor: SessionSchema.ID,
  state: Schema.Literals(["pending", "committed"]),
}) {
  override get message() {
    return `Session ${this.sessionID} is superseded by ${this.successor} (${this.state})`
  }
}

export class InvalidError extends Schema.TaggedError<InvalidError>()("Session.SupersessionInvalidError", {
  message: Schema.String,
}) {}

/** The session cannot be deleted while a fence names it as the successor. */
export class SuccessorError extends Schema.TaggedError<SuccessorError>()("Session.SupersessionSuccessorError", {
  sessionID: SessionSchema.ID,
  predecessor: SessionSchema.ID,
}) {
  override get message() {
    return `Session ${this.sessionID} is the successor of ${this.predecessor} and cannot be deleted`
  }
}

export const get = Effect.fn("SessionSupersession.get")(function* (db: DatabaseService, sessionID: SessionSchema.ID) {
  const row = yield* db
    .select()
    .from(SessionSupersessionTable)
    .where(eq(SessionSupersessionTable.session_id, sessionID))
    .get()
    .pipe(Effect.orDie)
  return row ? ({ sessionID, successor: row.successor_id, state: row.state } satisfies Receipt) : undefined
})

/** Fails with the session's ClosedError when any fence, pending or committed, covers it. */
export const assertOpen = Effect.fn("SessionSupersession.assertOpen")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
) {
  const receipt = yield* get(db, sessionID)
  if (receipt) return yield* new ClosedError({ sessionID, successor: receipt.successor })
})

export const isFenced = (db: DatabaseService, sessionID: SessionSchema.ID) =>
  get(db, sessionID).pipe(Effect.map((receipt) => receipt !== undefined))

/** Commits a pending fence: the predecessor's last execution settled and no later work may start. */
export const commitPending = Effect.fn("SessionSupersession.commitPending")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
) {
  yield* db
    .update(SessionSupersessionTable)
    .set({ state: "committed", time_committed: Date.now() })
    .where(and(eq(SessionSupersessionTable.session_id, sessionID), eq(SessionSupersessionTable.state, "pending")))
    .run()
    .pipe(Effect.orDie)
})

/** Idempotent for the same successor. The caller commits it once the predecessor is idle. */
export const request = Effect.fn("SessionSupersession.request")(function* (
  db: DatabaseService,
  lookup: Lookup,
  input: { readonly sessionID: SessionSchema.ID; readonly successor: SessionSchema.ID; readonly scope?: Scope },
) {
  const existing = yield* get(db, input.sessionID)
  if (existing) return existing.successor === input.successor ? existing : yield* new FencedError(existing)
  if (input.sessionID === input.successor)
    return yield* new InvalidError({ message: "Successor must differ from predecessor" })
  const source = yield* lookup(input.sessionID)
  const target = yield* lookup(input.successor)
  if (!source) return yield* new InvalidError({ message: "Predecessor session does not exist" })
  if ((input.scope ?? "same-directory") === "cross-directory") {
    if (!target || target.parentID !== undefined || target.time.archived !== undefined)
      return yield* new InvalidError({ message: "Successor must be an existing, unarchived top-level session" })
  } else if (
    !target ||
    source.projectID !== target.projectID ||
    !sameDirectory(source.location.directory, target.location.directory)
  )
    return yield* new InvalidError({ message: "Successor must exist in the same project and directory" })
  yield* db
    .insert(SessionSupersessionTable)
    .values({ session_id: input.sessionID, successor_id: input.successor, state: "pending" })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
  const current = yield* get(db, input.sessionID)
  if (!current) return yield* Effect.die("Supersession request was not stored")
  if (current.successor !== input.successor) return yield* new FencedError(current)
  return current
})

/** Drops a pending fence so the predecessor reopens. A committed fence is final. */
export const cancel = Effect.fn("SessionSupersession.cancel")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
) {
  const existing = yield* get(db, sessionID)
  if (!existing) return undefined
  if (existing.state === "committed") return yield* new FencedError(existing)
  yield* db
    .delete(SessionSupersessionTable)
    .where(and(eq(SessionSupersessionTable.session_id, sessionID), eq(SessionSupersessionTable.state, "pending")))
    .run()
    .pipe(Effect.orDie)
  // An execution settling between the read and the delete may have committed it.
  const current = yield* get(db, sessionID)
  if (current) return yield* new FencedError(current)
  return existing
})

/** The predecessor whose fence names this session as successor, if any. */
export const predecessorOf = Effect.fn("SessionSupersession.predecessorOf")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
) {
  const row = yield* db
    .select({ predecessor: SessionSupersessionTable.session_id })
    .from(SessionSupersessionTable)
    .where(eq(SessionSupersessionTable.successor_id, sessionID))
    .get()
    .pipe(Effect.orDie)
  return row?.predecessor
})

/**
 * Closes a session in favour of a successor: final at once when nothing is running, otherwise
 * once the running execution settles.
 */
export const supersede = Effect.fn("SessionSupersession.supersede")(function* (
  db: DatabaseService,
  lookup: Lookup,
  isActive: (sessionID: SessionSchema.ID) => Effect.Effect<boolean>,
  input: { readonly sessionID: SessionSchema.ID; readonly successor: SessionSchema.ID; readonly scope?: Scope },
) {
  const receipt = yield* request(db, lookup, input)
  if (receipt.state === "committed" || (yield* isActive(input.sessionID))) return receipt
  yield* commitPending(db, input.sessionID)
  return (yield* get(db, input.sessionID)) ?? receipt
})
