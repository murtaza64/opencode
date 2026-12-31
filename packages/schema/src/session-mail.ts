// fork(agent-mail): wire shapes for peer agent mail. Mail is an ordinary user prompt whose
// metadata carries its source under METADATA_KEY, so it rides v2's inbox, delivery and
// idempotency unchanged.
export * as SessionMail from "./session-mail.js"

import { Schema } from "effect"
import { optional } from "./schema.js"
import { SessionMessage } from "./session-message.js"

export const METADATA_KEY = "editspace_mail"

export interface Source extends Schema.Schema.Type<typeof Source> {}
export const Source = Schema.Struct({
  type: Schema.Literal("editspace-mail"),
  id: Schema.String,
  sender: Schema.String,
  senderSession: Schema.String.pipe(optional),
  recipient: Schema.String,
  relationship: Schema.String.pipe(optional),
  originRun: Schema.String.pipe(optional),
  kind: Schema.String.pipe(optional),
  in_reply_to: Schema.String.pipe(optional),
  supersedes: Schema.String.pipe(optional),
}).annotate({ identifier: "Session.MailSource" })

export const Disposition = Schema.Literals(["acknowledged", "replied"])
export type Disposition = typeof Disposition.Type

export const State = Schema.Literals(["pending", "promoted", "presented", "handled"]).annotate({
  description:
    "pending: waiting in the inbox. promoted: in the transcript, not yet sent to the model. presented: included in a model request. handled: the recipient's owner acknowledged or replied.",
})
export type State = typeof State.Type

export interface Item extends Schema.Schema.Type<typeof Item> {}
export const Item = Schema.Struct({
  messageID: SessionMessage.ID,
  source: Source,
  state: State,
  timePresented: Schema.Finite.pipe(optional),
  timeHandled: Schema.Finite.pipe(optional),
  disposition: Disposition.pipe(optional),
  replyID: Schema.String.pipe(optional),
}).annotate({ identifier: "Session.MailItem" })
