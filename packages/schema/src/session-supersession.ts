// fork(session-supersession): wire shapes for the handoff fence.
export * as SessionSupersession from "./session-supersession.js"

import { Schema } from "effect"
import { SessionID } from "./session-id.js"

export const Receipt = Schema.Struct({
  sessionID: SessionID,
  successor: SessionID,
  state: Schema.Literals(["pending", "committed"]).annotate({
    description:
      "pending while an execution that was already running settles; committed once the session is closed for good.",
  }),
}).annotate({ identifier: "Session.Supersession" })
export type Receipt = typeof Receipt.Type

export const Scope = Schema.Literals(["same-directory", "cross-directory"]).annotate({
  identifier: "Session.SupersessionScope",
  description:
    "same-directory requires a successor in the same project and directory. cross-directory is an explicit owner handoff to any unarchived top-level session.",
})
export type Scope = typeof Scope.Type
