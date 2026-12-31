// fork(session-supersession): the handoff fence. A fenced session accepts no new input and starts
// no new execution; its successor carries the work on.
import { Session } from "@opencode/schema/session"
import { SessionSupersession } from "@opencode/schema/session-supersession"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api"
import { ConflictError, InvalidRequestError, SessionNotFoundError } from "../errors.js"

const path = "/api/session/:sessionID/supersede"

export const SupersessionGroup = HttpApiGroup.make("server.supersession")
  .add(
    HttpApiEndpoint.get("session.supersession.get", path, {
      params: { sessionID: Session.ID },
      success: Schema.Struct({ data: Schema.NullOr(SessionSupersession.Receipt) }),
      error: SessionNotFoundError,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "session.supersession.get",
        summary: "Get handoff fence",
        description: "The session's handoff fence, or null when it has none.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("session.supersession.request", path, {
      params: { sessionID: Session.ID },
      payload: Schema.Struct({
        successor: Session.ID,
        scope: SessionSupersession.Scope.pipe(Schema.optional),
      }),
      success: Schema.Struct({ data: SessionSupersession.Receipt }),
      error: [SessionNotFoundError, InvalidRequestError, ConflictError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "session.supersession.request",
        summary: "Fence session for handoff",
        description:
          "Close the session in favour of a successor. From then on prompts, commands, shell runs, compaction and resume fail with 409, and nothing new starts. The fence is committed at once when the session is idle; otherwise it is pending until the running execution settles. Repeating the call with the same successor returns the same fence; a different successor fails with 409.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.delete("session.supersession.cancel", path, {
      params: { sessionID: Session.ID },
      success: HttpApiSchema.NoContent,
      error: [SessionNotFoundError, ConflictError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "session.supersession.cancel",
        summary: "Cancel pending handoff fence",
        description:
          "Reopen a session whose fence is still pending. A committed fence is final and fails with 409. Succeeds when there is no fence.",
      }),
    ),
  )
  .annotateMerge(
    OpenApi.annotations({ title: "supersession", description: "Fork: session handoff fence." }),
  )
