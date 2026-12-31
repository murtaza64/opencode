import { expect } from "bun:test"
import { Effect, Exit } from "effect"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { ProjectTable } from "@opencode/core/project/sql"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionStore } from "@opencode/core/session/store"
import { SessionSupersession } from "@opencode/core/session/supersession"
import { Project } from "@opencode/schema/project"
import { AbsolutePath } from "@opencode/schema/schema"
import { Session } from "@opencode/schema/session"
import { SessionEvent } from "@opencode/schema/session-event"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { testEffect } from "./lib/effect"

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node, SessionProjector.node, SessionStore.node]), [
    Bus.node.replace(Bus.configured({ persist: true })),
  ]),
)

const a = Session.ID.make("ses_a")
const b = Session.ID.make("ses_b")
const elsewhere = Session.ID.make("ses_elsewhere")

const setup = Effect.gen(function* () {
  const { db } = yield* Database.Service
  const bus = yield* Bus.Service
  const store = yield* SessionStore.Service
  yield* db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
    .run()
  const create = (sessionID: Session.ID, directory: string) =>
    bus.publish(SessionEvent.Created, {
      sessionID,
      projectID: Project.ID.global,
      location: { directory: AbsolutePath.make(directory) },
      slug: "fence-test",
      version: "test",
    })
  yield* create(a, "/project")
  yield* create(b, "/project")
  yield* create(elsewhere, "/other")
  const active = new Set<Session.ID>()
  const supersede = (input: Parameters<typeof SessionSupersession.request>[2]) =>
    SessionSupersession.supersede(db, store.get, (id) => Effect.succeed(active.has(id)), input)
  return { db, active, supersede }
})

it.effect("a fence requested while an execution runs stays pending until it settles", () =>
  Effect.gen(function* () {
    const { db, active, supersede } = yield* setup
    active.add(a)

    expect(yield* supersede({ sessionID: a, successor: b })).toEqual({ sessionID: a, successor: b, state: "pending" })
    // Closed to new work from the moment it is requested.
    expect(Exit.isFailure(yield* SessionSupersession.assertOpen(db, a).pipe(Effect.exit))).toBe(true)
    expect(Exit.isSuccess(yield* SessionSupersession.assertOpen(db, b).pipe(Effect.exit))).toBe(true)

    // What the execution's settled hook does.
    yield* SessionSupersession.commitPending(db, a)
    expect((yield* SessionSupersession.get(db, a))?.state).toBe("committed")
    expect(yield* SessionSupersession.predecessorOf(db, b)).toBe(a)
  }),
)

it.effect("a pending fence can be cancelled and the session reopens; a committed one cannot", () =>
  Effect.gen(function* () {
    const { db, active, supersede } = yield* setup
    active.add(a)
    yield* supersede({ sessionID: a, successor: b })

    expect((yield* SessionSupersession.cancel(db, a))?.state).toBe("pending")
    expect(yield* SessionSupersession.get(db, a)).toBeUndefined()
    expect(Exit.isSuccess(yield* SessionSupersession.assertOpen(db, a).pipe(Effect.exit))).toBe(true)

    active.clear()
    expect((yield* supersede({ sessionID: a, successor: b })).state).toBe("committed")
    expect(Exit.isFailure(yield* SessionSupersession.cancel(db, a).pipe(Effect.exit))).toBe(true)
  }),
)

it.effect("a successor in another directory needs the cross-directory scope", () =>
  Effect.gen(function* () {
    const { supersede } = yield* setup
    expect(Exit.isFailure(yield* supersede({ sessionID: a, successor: elsewhere }).pipe(Effect.exit))).toBe(true)
    expect((yield* supersede({ sessionID: a, successor: elsewhere, scope: "cross-directory" })).successor).toBe(
      elsewhere,
    )
  }),
)
