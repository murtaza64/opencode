// fork(session-umbrella): the umbrella — an es-authored declaration that one
// directory tree is ONE semantic project. Every session whose directory sits
// anywhere under the umbrella root belongs to it, regardless of project
// identity: the root working copy, the embedded .editspace sidecar, and lane
// workspaces all reunify.
//
// Membership is a pure directory-prefix test, and member labels are derived
// from the editspace-canonical path shape under the root:
//
// single-repo embedded sidecar (<root> is an on-disk repo):
//   <root>/.editspace/lanes/<lane>/...  -> { label: <lane>, kind: lane }
//   <root>/.editspace/...               -> { label: sidecar, kind: sidecar }
//
// multi-repo editspace (<root> is the umbrella itself):
//   <root>/lanes/<lane>/...             -> { label: <lane>, kind: lane }
//   <root>/repos/...                    -> { label: mirror, kind: mirror }
//
// everything else:
//   <root>/...                          -> { label: repo root, kind: root }
//
// .editspace/ patterns win over bare lanes/ and repos/, because a repo root may
// legitimately contain directories with those names.
//
// Mapping file: <config-dir>/umbrellas.json (JSONC accepted), overridable via
// OPENCODE_UMBRELLA_CONFIG. See prds/session-umbrella.md.
export * as Umbrella from "./umbrella.js"

import { Effect, Schema } from "effect"
import { parse } from "jsonc-parser"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { Umbrella as UmbrellaSchema } from "@opencode/schema/umbrella"

export const Info = UmbrellaSchema.Info
export type Info = UmbrellaSchema.Info
export const Member = UmbrellaSchema.Member
export type Member = UmbrellaSchema.Member

const File = Schema.Struct({ umbrellas: Schema.Array(Info) })
const decodeFile = Schema.decodeUnknownSync(File)

const normalize = (dir: string) => (dir.length > 1 ? dir.replace(/\/+$/, "") : dir)

/** true when `dir` is at or under `parent` */
const contains = (parent: string, dir: string) => {
  const p = normalize(parent)
  const d = normalize(dir)
  return d === p || d.startsWith(p === "/" ? p : p + "/")
}

export const configPath = (configDirectory: string) =>
  process.env["OPENCODE_UMBRELLA_CONFIG"] ?? path.join(configDirectory, "umbrellas.json")

/** Load the mapping. A missing or broken file degrades to "no umbrellas". */
export const load = Effect.fn("Umbrella.load")(function* (configDirectory: string) {
  const file = configPath(configDirectory)
  const text = yield* Effect.tryPromise(() => readFile(file, "utf8")).pipe(
    Effect.catchCause(() => Effect.succeed(undefined)),
  )
  if (!text) return [] as ReadonlyArray<Info>
  return yield* Effect.try(() => decodeFile(parse(text)).umbrellas).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("failed to parse umbrella config", { path: file, cause }).pipe(
        Effect.as([] as ReadonlyArray<Info>),
      ),
    ),
  )
})

/** The umbrella (if any) that a directory belongs to. The longest root wins. */
export const find = (umbrellas: ReadonlyArray<Info>, directory: string) =>
  umbrellas
    .filter((umbrella) => contains(umbrella.root, directory))
    .toSorted((a, b) => normalize(b.root).length - normalize(a.root).length)[0]

const SIDECAR = ".editspace"

/** The member a directory belongs to, or undefined when it is outside the umbrella. */
export const memberFor = (umbrella: Info, directory: string): Member | undefined => {
  const root = normalize(umbrella.root)
  if (!contains(root, directory)) return undefined
  const relative = normalize(directory).slice(root.length).replace(/^\//, "")
  const segments = relative === "" ? [] : relative.split("/")
  if (segments[0] === SIDECAR) {
    if (segments[1] === "lanes" && segments[2])
      return { directory: [root, SIDECAR, "lanes", segments[2]].join("/"), label: segments[2], kind: "lane" }
    return { directory: [root, SIDECAR].join("/"), label: "sidecar", kind: "sidecar" }
  }
  if (segments[0] === "lanes" && segments[1])
    return { directory: [root, "lanes", segments[1]].join("/"), label: segments[1], kind: "lane" }
  if (segments[0] === "repos") return { directory: [root, "repos"].join("/"), label: "mirror", kind: "mirror" }
  return { directory: root, label: "repo root", kind: "root" }
}
