import type { Call } from "./porter"
import type { Driver, Outcome } from "./driver"
import type { Row } from "./store"

// Reports go out as ordinary Electric Sheep mail, written by `es mail send` as the session itself: es reads the
// session's record from this server, so the sender is verified the same way as for any opencode session.

export type Send = (row: Row, args: string[], text: string) => Promise<void>

/** Runs the real `es`. */
export const esMail =
  (options: { bin: string; origin: () => string }): Send =>
  async (row, args, text) => {
    const child = Bun.spawn([options.bin, "mail", "send", ...args, "-"], {
      cwd: row.info.directory,
      env: { ...process.env, EDITSPACE_AGENT_ID: `opencode:${row.info.id}`, OPENCODE_URL: options.origin() },
      stdin: new Blob([text]),
      stdout: "ignore",
      stderr: "pipe",
      timeout: 45_000,
    })
    const error = await new Response(child.stderr).text()
    if ((await child.exited) !== 0) throw new Error(`The mail was not sent: ${error.trim().split("\n").at(-1) ?? "es mail failed"}`)
  }

export const createReports = (options: { send: Send; driver: () => Driver; editspace: string }) => {
  const label = (row: Row) => options.driver().runtime(row.info.model?.providerID ?? "")?.label ?? "A"
  const desk = ["--editspace", options.editspace, "--to", "desk"]
  /** To whoever asked, when somebody did; else to Porter, who is only woken by sessions an agent started. */
  const result = async (row: Row, text: string, id: string) => {
    const request = row.origin?.request
    const porter = (kind: string, note: string) => options.send(row, [...desk, "--kind", kind, "--request-id", id], `${label(row)} session "${row.info.title}" (${row.info.id}) finished${note}:\n${text}`)
    if (!request) return porter(row.origin?.kind === "agent" ? "task" : "notice", "")
    return options
      .send(row, [...(request.editspace ? ["--editspace", request.editspace] : []), "--reply-to", request.mail, "--kind", "answer", "--request-id", id], text)
      // A result is never dropped because its request cannot be answered from here: Porter can pass it on.
      .catch((error) => porter("task", ` the work asked for in ${request.mail}, which could not be answered directly (${error instanceof Error ? error.message : error})`))
  }
  return {
    call: async (row: Row, call: Call) => {
      const id = `codex-${row.info.id}-${call.id}`
      if (call.tool === "report_progress") {
        await options.send(row, [...desk, "--kind", "notice", "--request-id", id], call.text)
        return "Porter will see it."
      }
      if (call.tool === "ask_porter") {
        await options.send(row, [...desk, "--kind", "question", "--request-id", id], call.text)
        options.driver().reported(row, false)
        return "Porter has the question. End your turn now; the answer arrives as your next message."
      }
      await result(row, call.text, id)
      options.driver().reported(row, true)
      return "Handed over."
    },
    /** A turn another agent asked for ended without a report. */
    ended: async (outcome: Outcome) => {
      const text = outcome.failed ? `The work stopped with an error: ${outcome.text}` : outcome.text || "The turn ended with no message."
      await result(outcome.session, text, `codex-${outcome.session.info.id}-${outcome.session.turns.at(-1)}`)
      options.driver().reported(outcome.session, true)
    },
  }
}
