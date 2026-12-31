// fork(agent-mail): receipts for peer agent mail. Mail itself is sent with POST
// /api/session/:sessionID/prompt, with its source under metadata.editspace_mail.
import { Session } from "@opencode/schema/session"
import { SessionMail } from "@opencode/schema/session-mail"
import { SessionMessage } from "@opencode/schema/session-message"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { ConflictError, MessageNotFoundError, SessionNotFoundError } from "../errors.js"

const root = "/api/session/:sessionID/mail"

export const MailGroup = HttpApiGroup.make("server.mail")
  .add(
    HttpApiEndpoint.get("session.mail.list", root, {
      params: { sessionID: Session.ID },
      success: Schema.Struct({ data: Schema.Array(SessionMail.Item) }),
      error: SessionNotFoundError,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "session.mail.list",
        summary: "List peer mail",
        description:
          "Every peer mail sent to the session with its delivery state: mail already in the transcript in order, then mail still waiting in the inbox. A fenced session keeps its pending mail here for the successor's owner to re-send.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("session.mail.handle", `${root}/:messageID/handle`, {
      params: { sessionID: Session.ID, messageID: SessionMessage.ID },
      payload: Schema.Struct({
        disposition: SessionMail.Disposition,
        replyID: Schema.String.check(Schema.isMinLength(1)).pipe(Schema.optional),
      }),
      success: Schema.Struct({ data: SessionMail.Item }),
      error: [SessionNotFoundError, MessageNotFoundError, ConflictError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "session.mail.handle",
        summary: "Record how peer mail was handled",
        description:
          "Record that the recipient acknowledged or replied to a mail in its transcript. Repeating the same answer returns the same receipt; a different answer fails with 409. Mail still waiting in the inbox cannot be handled.",
      }),
    ),
  )
  .annotateMerge(OpenApi.annotations({ title: "mail", description: "Fork: peer agent mail receipts." }))
