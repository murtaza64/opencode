// fork(session-umbrella): the merged session universe across all members of a
// directory's umbrella, each session tagged with its member. See prds/session-umbrella.md.
import { Umbrella } from "@opencode/schema/umbrella"
import { AbsolutePath } from "@opencode/schema/schema"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { PublicSessionInfo } from "./session.js"

export const UmbrellaSession = Schema.Struct({
  ...PublicSessionInfo.fields,
  umbrella: Schema.String,
  member: Umbrella.Member,
}).annotate({ identifier: "UmbrellaSession" })

export const UmbrellaGroup = HttpApiGroup.make("server.umbrella")
  .add(
    HttpApiEndpoint.get("umbrella.session.list", "/api/umbrella/session", {
      query: Schema.Struct({
        directory: AbsolutePath.annotateKey({
          description: "Any directory inside the umbrella. Where it sits never changes which sessions are returned.",
        }),
      }),
      success: Schema.Struct({ data: Schema.Array(UmbrellaSession) }),
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "umbrella.session.list",
        summary: "List sessions across the umbrella",
        description:
          "List unarchived sessions across every member directory of the umbrella containing the given directory, newest first. Returns an empty list when the directory belongs to no umbrella.",
      }),
    ),
  )
  .annotateMerge(OpenApi.annotations({ title: "umbrella", description: "Fork: es-declared logical project grouping." }))
