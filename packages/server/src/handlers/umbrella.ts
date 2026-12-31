// fork(session-umbrella): umbrella listing handler.
import { Umbrella } from "@opencode/core/fork/umbrella"
import { Session } from "@opencode/core/session"
import { Global } from "@opencode/util/global"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"

export const UmbrellaHandler = HttpApiBuilder.group(Api, "server.umbrella", (handlers) =>
  Effect.gen(function* () {
    const session = yield* Session.Service
    const global = yield* Global.Service
    return handlers.handle(
      "umbrella.session.list",
      Effect.fnUntraced(function* (ctx) {
        const umbrella = Umbrella.find(yield* Umbrella.load(global.config), ctx.query.directory)
        if (!umbrella) return { data: [] }
        return {
          data: (yield* session.listUnder(umbrella.root)).flatMap((info) => {
            const member = Umbrella.memberFor(umbrella, info.location.directory)
            return member ? [{ ...info, umbrella: umbrella.name, member }] : []
          }),
        }
      }),
    )
  }),
)
