import { randomBytes } from "node:crypto"

// Same shape as packages/opencode/src/id/id.ts: clients sort messages by id and match `ses_` ids with strict patterns.
const ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
const clock = { last: 0, counter: 0 }

const create = (prefix: string, descending: boolean) => {
  // Never step back: an id made later must sort later even if the wall clock moved.
  const now = Math.max(Date.now(), clock.last)
  clock.counter = now === clock.last ? clock.counter + 1 : 1
  clock.last = now
  const value = BigInt(now) * 0x1000n + BigInt(clock.counter)
  const time = (BigInt.asUintN(48, descending ? ~value : value)).toString(16).padStart(12, "0")
  return `${prefix}_${time}${[...randomBytes(14)].map((byte) => ALPHABET[byte % 62]).join("")}`
}

export const sessionID = () => create("ses", true)
export const messageID = () => create("msg", false)
export const partID = () => create("prt", false)
export const permissionID = () => create("per", false)
export const questionID = () => create("que", false)
export const eventID = () => create("evt", false)
