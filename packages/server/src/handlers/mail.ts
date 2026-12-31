// fork(agent-mail): peer mail receipt handlers.
import { Database } from "@opencode/core/database/database"
import { Session } from "@opencode/core/session"
import { SessionMail } from "@opencode/core/session/mail"
import { ConflictError, MessageNotFoundError, SessionNotFoundError } from "@opencode/protocol/errors"
import type { Session as SessionSchema } from "@opencode/schema/session"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"

export const MailHandler = HttpApiBuilder.group(Api, "server.mail", (handlers) =>
  Effect.gen(function* () {
    const session = yield* Session.Service
    const { db } = yield* Database.Service
    const existing = (sessionID: SessionSchema.ID) =>
      session
        .get(sessionID)
        .pipe(
          Effect.catchTag(
            "Session.NotFoundError",
            () => new SessionNotFoundError({ sessionID, message: `Session not found: ${sessionID}` }),
          ),
        )

    return handlers
      .handle(
        "session.mail.list",
        Effect.fnUntraced(function* (ctx) {
          yield* existing(ctx.params.sessionID)
          return { data: yield* SessionMail.list(db, ctx.params.sessionID) }
        }),
      )
      .handle(
        "session.mail.handle",
        Effect.fnUntraced(function* (ctx) {
          yield* existing(ctx.params.sessionID)
          return {
            data: yield* SessionMail.handle(db, { ...ctx.params, ...ctx.payload }).pipe(
              Effect.catchTag(
                "Session.MailNotFoundError",
                (error) =>
                  new MessageNotFoundError({
                    sessionID: ctx.params.sessionID,
                    messageID: ctx.params.messageID,
                    message: error.message,
                  }),
              ),
              Effect.catchTag(
                "Session.MailHandledError",
                (error) => new ConflictError({ resource: ctx.params.messageID, message: error.message }),
              ),
            ),
          }
        }),
      )
  }),
)
