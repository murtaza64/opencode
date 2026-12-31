// fork(session-supersession): handoff fence handlers.
import { Database } from "@opencode/core/database/database"
import { Session } from "@opencode/core/session"
import { SessionSupersession } from "@opencode/core/session/supersession"
import { ConflictError, InvalidRequestError, SessionNotFoundError } from "@opencode/protocol/errors"
import type { Session as SessionSchema } from "@opencode/schema/session"
import { Effect } from "effect"
import { HttpApiBuilder, HttpApiSchema } from "effect/http-api"
import { Api } from "../api"

export const SupersessionHandler = HttpApiBuilder.group(Api, "server.supersession", (handlers) =>
  Effect.gen(function* () {
    const session = yield* Session.Service
    const { db } = yield* Database.Service
    const lookup = (sessionID: SessionSchema.ID) =>
      session.get(sessionID).pipe(Effect.catchTag("Session.NotFoundError", () => Effect.succeed(undefined)))
    const isActive = (sessionID: SessionSchema.ID) => session.active.pipe(Effect.map((active) => active.has(sessionID)))

    const existing = (sessionID: SessionSchema.ID) =>
      session
        .get(sessionID)
        .pipe(
          Effect.catchTag(
            "Session.NotFoundError",
            () => new SessionNotFoundError({ sessionID, message: `Session not found: ${sessionID}` }),
          ),
        )
    const fenced = (error: SessionSupersession.FencedError) =>
      new ConflictError({ resource: error.successor, message: error.message })

    return handlers
      .handle(
        "session.supersession.get",
        Effect.fnUntraced(function* (ctx) {
          yield* existing(ctx.params.sessionID)
          return { data: (yield* SessionSupersession.get(db, ctx.params.sessionID)) ?? null }
        }),
      )
      .handle(
        "session.supersession.request",
        Effect.fnUntraced(function* (ctx) {
          yield* existing(ctx.params.sessionID)
          return {
            data: yield* SessionSupersession.supersede(db, lookup, isActive, {
              sessionID: ctx.params.sessionID,
              successor: ctx.payload.successor,
              scope: ctx.payload.scope,
            }).pipe(
              Effect.catchTag("Session.SupersessionFencedError", fenced),
              Effect.catchTag(
                "Session.SupersessionInvalidError",
                (error) => new InvalidRequestError({ message: error.message, field: "successor" }),
              ),
            ),
          }
        }),
      )
      .handle(
        "session.supersession.cancel",
        Effect.fnUntraced(function* (ctx) {
          yield* existing(ctx.params.sessionID)
          yield* SessionSupersession.cancel(db, ctx.params.sessionID).pipe(
            Effect.catchTag("Session.SupersessionFencedError", fenced),
          )
          return HttpApiSchema.NoContent.make()
        }),
      )
  }),
)
