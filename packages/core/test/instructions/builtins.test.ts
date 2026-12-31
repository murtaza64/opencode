import { describe, expect } from "bun:test"
import os from "os"
import { join } from "path"
import { withEnv } from "../fixture/env"
import { tmpdirScoped } from "../fixture/tmpdir"
import { Effect, Layer } from "effect"
import { TestClock } from "effect/testing"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Location } from "@opencode/core/location"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { AbsolutePath } from "@opencode/core/schema"
import { InstructionBuiltIns } from "@opencode/core/instructions/builtins"
import { location } from "../fixture/location"
import { testEffect } from "../lib/effect"
import { readInitial, readUpdate } from "../lib/instructions"

const directory = AbsolutePath.make(FSUtil.resolve("/repo/packages/core"))
const projectDirectory = AbsolutePath.make(FSUtil.resolve("/repo"))
const timestamp = Date.parse("2026-06-03T12:00:00.000Z")
const temporary = os.tmpdir()
const localDate = (time: number) => new Date(time).toDateString()
const locationLayer = Layer.succeed(
  Location.Service,
  Location.Service.of(
    location(
      { directory },
      { projectDirectory, vcs: { type: "git", store: AbsolutePath.make(FSUtil.resolve("/repo/.git")) } },
    ),
  ),
)
const it = testEffect(
  AppNodeBuilder.build(InstructionBuiltIns.node, [
    Location.node.replace(locationLayer),
    Global.node.replace(Global.layerWith({ config: temporary, tmp: temporary })),
  ]),
)

describe("InstructionBuiltIns", () => {
  it.live("tracks palette context by scheme, ignoring revisions and colours", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const context = yield* InstructionBuiltIns.Service
      const sources = yield* withEnv({ PYWAL_CACHE_DIR: tmp.path }, () => context.load())
      const palette = sources.filter((source) => source.key === "palette/artifacts")
      const write = (text: string) => Effect.promise(() => Bun.write(join(tmp.path, "palette.json"), text))
      const contract = (scheme: string, revision: number, bg: string) =>
        JSON.stringify({ schema: "wal-palette/1", scheme, revision, roles: { bg } })

      expect((yield* readInitial(palette)).text).toBe("")
      yield* write("{")
      expect((yield* readInitial(palette)).text).toBe("")
      yield* write(contract("dark", 1, "#000001"))
      const initial = yield* readInitial(palette)
      expect(initial.text).toContain("wal-palette/1, dark scheme")
      expect(initial.text).toContain("--wal-accent")
      expect(initial.text).toContain('src="http://127.0.0.1:4790/palette/live.js" defer')
      expect(initial.values["palette/artifacts"]).toEqual({ schema: "wal-palette/1", scheme: "dark" })

      yield* write(contract("dark", 2, "#000002"))
      expect((yield* readUpdate(palette, initial)).changed).toBe(false)
      yield* write(contract("light", 3, "#eeeeee"))
      const light = yield* readUpdate(palette, initial)
      expect(light.text).toContain("light scheme")
      yield* write(contract("unknown", 4, "#ffffff"))
      expect((yield* readUpdate(palette, light)).text).toContain("no longer applies")
    }),
  )

  it.effect("loads location-scoped environment and host-local date instructions", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(timestamp)
      const context = yield* InstructionBuiltIns.Service
      const initialized = yield* readInitial(yield* context.load())

      expect(initialized.text).toBe(
        [
          `Today's date: ${localDate(timestamp)}`,
          "",
          "Here is some useful information about the environment you are running in:",
          "<env>",
          `  Working directory: ${directory}`,
          `  Workspace root folder: ${projectDirectory}`,
          "  Is directory a git repo: yes",
          `  Platform: ${process.platform}`,
          "</env>",
          "",
          `Prefer ${temporary} over generic system temporary directories such as /tmp; it is pre-created and approved for external access.`,
        ].join("\n"),
      )
    }),
  )

  it.effect("omits and removes the server temporary directory when running on a paired machine", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(timestamp)
      const context = yield* InstructionBuiltIns.Service

      const remote = yield* readInitial(yield* context.load({ cwd: { path: "gpu:/work/app", machine: "gpu" } }))
      expect(remote.values["core/temp-dir"]).toBeUndefined()
      expect(remote.text).not.toContain(temporary)

      const local = yield* readInitial(yield* context.load())
      expect(local.values["core/temp-dir"]).toBe(temporary)

      const movedToRemote = yield* readUpdate(
        yield* context.load({ cwd: { path: "gpu:/work/app", machine: "gpu" } }),
        local,
      )
      expect(movedToRemote.values["core/temp-dir"]).toBeUndefined()
      expect(movedToRemote.text).toContain(
        `The server temporary directory ${temporary} no longer applies while running on another machine.`,
      )

      const movedBack = yield* readUpdate(yield* context.load(), movedToRemote)
      expect(movedBack.values["core/temp-dir"]).toBe(temporary)
      expect(movedBack.text).toContain(
        `Prefer ${temporary} over generic system temporary directories such as /tmp; it is pre-created and approved for external access.`,
      )
    }),
  )

  it.effect("updates the date without repeating unchanged environment instructions", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(timestamp)
      const context = yield* InstructionBuiltIns.Service
      const initialized = yield* readInitial(yield* context.load())

      yield* TestClock.setTime(timestamp + 24 * 60 * 60 * 1000)
      const refreshed = yield* readUpdate(yield* context.load(), initialized)

      expect(refreshed.text).toBe(`Today's date is now: ${localDate(timestamp + 24 * 60 * 60 * 1000)}`)
    }),
  )

  it.effect("does not update again within the same local calendar day", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(timestamp)
      const context = yield* InstructionBuiltIns.Service
      const initialized = yield* readInitial(yield* context.load())

      yield* TestClock.setTime(timestamp + 60 * 60 * 1000)
      expect((yield* readUpdate(yield* context.load(), initialized)).changed).toBe(false)
    }),
  )
})
