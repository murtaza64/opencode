import { describe, expect, test } from "bun:test"
import { Umbrella } from "@opencode/core/fork/umbrella"

const single = { name: "dotfiles", root: "/home/u/dotfiles" }
const multi = { name: "api", root: "/home/u/editspaces/api/" }

describe("Umbrella.find", () => {
  test("matches the root and anything under it, but not a sibling sharing the prefix", () => {
    expect(Umbrella.find([single], "/home/u/dotfiles")).toBe(single)
    expect(Umbrella.find([single], "/home/u/dotfiles/nvim")).toBe(single)
    expect(Umbrella.find([single], "/home/u/dotfiles-old")).toBeUndefined()
  })

  test("prefers the innermost umbrella when roots nest", () => {
    const inner = { name: "inner", root: "/home/u/dotfiles/vendor/x" }
    expect(Umbrella.find([single, inner], "/home/u/dotfiles/vendor/x/src")).toBe(inner)
    expect(Umbrella.find([inner, single], "/home/u/dotfiles/vendor")).toBe(single)
  })
})

describe("Umbrella.memberFor", () => {
  test("single-repo sidecar layout", () => {
    expect(Umbrella.memberFor(single, "/home/u/dotfiles/nvim")).toEqual({
      directory: "/home/u/dotfiles",
      label: "repo root",
      kind: "root",
    })
    expect(Umbrella.memberFor(single, "/home/u/dotfiles/.editspace/issues")).toEqual({
      directory: "/home/u/dotfiles/.editspace",
      label: "sidecar",
      kind: "sidecar",
    })
    expect(Umbrella.memberFor(single, "/home/u/dotfiles/.editspace/lanes/sync/repos/a/b")).toEqual({
      directory: "/home/u/dotfiles/.editspace/lanes/sync",
      label: "sync",
      kind: "lane",
    })
  })

  test("a repo's own lanes/ and repos/ directories under a sidecar-less path follow the multi-repo layout", () => {
    expect(Umbrella.memberFor(multi, "/home/u/editspaces/api/lanes/fix/repos/x")).toEqual({
      directory: "/home/u/editspaces/api/lanes/fix",
      label: "fix",
      kind: "lane",
    })
    expect(Umbrella.memberFor(multi, "/home/u/editspaces/api/repos/x")).toEqual({
      directory: "/home/u/editspaces/api/repos",
      label: "mirror",
      kind: "mirror",
    })
    expect(Umbrella.memberFor(multi, "/home/u/editspaces/api/lanes")?.kind).toBe("root")
  })

  test("outside the umbrella is undefined", () => {
    expect(Umbrella.memberFor(single, "/home/u/other")).toBeUndefined()
  })
})
