// fork(session-umbrella): wire shapes for the es-declared project grouping. See prds/session-umbrella.md.
export * as Umbrella from "./umbrella.js"

import { Schema } from "effect"

export const Info = Schema.Struct({
  name: Schema.String,
  root: Schema.String,
}).annotate({ identifier: "Umbrella" })
export type Info = typeof Info.Type

export const Member = Schema.Struct({
  directory: Schema.String,
  label: Schema.String,
  kind: Schema.Literals(["root", "sidecar", "lane", "mirror"]),
}).annotate({ identifier: "UmbrellaMember" })
export type Member = typeof Member.Type
