// Fixture Porter for press-and-talk journeys: a Front Desk pointer (dashboard side) and Porter's
// Core session (input with Core's requestID dedupe, messages with parentID, status). Scenarios are
// switched over POST /__control; every write is logged at GET /__control. Nothing real is touched.
import http from "node:http"

export const PORTER = "ses_porter_fixture"
export const DIRECTORY = "/fixture/dotfiles/.editspace"
const fresh = () => ({
  scenario: { pointer: true, replyDelayMs: 1500, lose: false, interleave: false, replyText: null, down: false },
  writes: [],
  receipts: [],
  messages: [
    { info: { id: "msg_old_user", sessionID: PORTER, role: "user", time: { created: Date.now() - 600_000 } }, parts: [{ id: "p1", type: "text", text: "Morning, anything urgent?" }] },
    { info: { id: "msg_old_reply", sessionID: PORTER, role: "assistant", parentID: "msg_old_user", finish: "stop", time: { created: Date.now() - 598_000, completed: Date.now() - 597_000 } }, parts: [{ id: "p2", type: "text", text: "Nothing urgent overnight." }] },
  ],
  busy: false,
  timers: [],
})
let state = fresh()
const text = (id, value) => ({ id, type: "text", text: value, time: { start: Date.now(), end: Date.now() } })
const assistant = (id, parentID, finish, value, created, completed) => ({ info: { id, sessionID: PORTER, role: "assistant", agent: "front-desk", parentID, finish, time: { created, ...(completed ? { completed } : {}) } }, parts: value ? [text(`p_${id}`, value)] : [{ id: `t_${id}`, type: "tool", tool: "bash", state: { status: "completed", title: "es status" } }] })
const later = (ms, run) => state.timers.push(setTimeout(run, ms))

// Porter works on one request: a tool step, then the answer (finish "stop").
const answer = (userID, words, delay, replyText) => {
  state.busy = true
  later(delay * 0.4, () => state.messages.push(assistant(`msg_step_${userID}`, userID, "tool-calls", null, Date.now(), Date.now())))
  later(delay, () => {
    state.messages.push(assistant(`msg_reply_${userID}`, userID, "stop", replyText ?? `Porter here. You said: "${words}". The nightly build is green.`, Date.now() - 200, Date.now()))
    state.busy = false
  })
}

export const createPorterFixture = () => new Promise((resolve) => {
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, "http://127.0.0.1")
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const raw = Buffer.concat(chunks).toString()
    const body = raw && request.headers["content-type"]?.includes("json") ? JSON.parse(raw) : undefined
    const json = (value, status = 200) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(value)) }
    if (url.pathname === "/__control") {
      if (request.method === "POST") {
        for (const t of state.timers) clearTimeout(t)
        state = fresh()
        Object.assign(state.scenario, body ?? {})
        return json({ ok: true, scenario: state.scenario })
      }
      return json({ scenario: state.scenario, writes: state.writes, receipts: state.receipts, messages: state.messages.map((m) => ({ id: m.info.id, role: m.info.role, parentID: m.info.parentID, finish: m.info.finish })) })
    }
    if (state.scenario.down) { response.writeHead(503, { "content-type": "application/json" }); return response.end(JSON.stringify({ error: "fixture: host down" })) }
    const path = url.pathname
    if (request.method !== "GET" && request.method !== "HEAD") state.writes.push({ method: request.method, path, query: Object.fromEntries(url.searchParams), body })

    // dashboard
    if (path === "/api/notification-events") {
      // Three events 400 ms apart, then the stream ends: proves streaming survives each hop.
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
      let n = 0
      const tick = () => { n += 1; response.write(`data: {"n":${n},"at":${Date.now()}}\n\n`); if (n < 3) state.timers.push(setTimeout(tick, 400)); else response.end() }
      tick()
      return
    }
    if (path === "/api/frontdesk/pointer" && request.method === "GET")
      return json(state.scenario.pointer
        ? { format: "front-desk-pointer/1", revision: 3, session: PORTER, directory: DIRECTORY, reason: "successor", changed_at: Date.now() - 3_600_000, predecessors: [], home: true }
        : { format: "front-desk-pointer/1", revision: 0, none: true, predecessors: [], home: true })
    if (path === "/api/host" || path === "/api/editspaces") return json(path === "/api/host" ? { id: "ygnium", label: "Ygnium" } : { editspaces: [] })

    // core
    if (path === "/session/status") return json(state.busy ? { [PORTER]: { type: "busy" } } : {})
    if (path === "/session" && request.method === "POST") return json({ error: "fixture: press and talk must not create sessions" }, 403)
    const ses = /^\/session\/([\w-]+)(.*)$/.exec(path)
    if (ses && ses[1] === PORTER) {
      const rest = ses[2]
      if (rest === "/message") return json(state.messages.slice(-Number(url.searchParams.get("limit") ?? 40)))
      if (rest === "/input" && request.method === "GET") return json({ items: state.receipts, next: null })
      if (rest === "/input" && request.method === "POST") {
        const existing = state.receipts.find((r) => r.requestID === body.requestID)
        if (existing) return json(existing) // Core: the same requestID never admits twice
        const messageID = `msg_${body.requestID.replace(/[^A-Za-z0-9]/g, "").slice(0, 12)}`
        const receipt = { requestID: body.requestID, state: "admitted", delivery: body.delivery, text: body.text, sessionID: PORTER, messageID, timeCreated: Date.now() }
        state.receipts.push(receipt)
        if (state.scenario.interleave) {
          // Another client's request lands and is answered first: its reply must not be taken for ours.
          state.messages.push({ info: { id: "msg_other_user", sessionID: PORTER, role: "user", time: { created: Date.now() } }, parts: [text("po", "What's on my calendar?")] })
          state.messages.push(assistant("msg_other_reply", "msg_other_user", "stop", "OTHER REQUEST'S REPLY: two meetings today.", Date.now() + 1, Date.now() + 2))
        }
        state.messages.push({ info: { id: messageID, sessionID: PORTER, role: "user", time: { created: Date.now() + 3 } }, parts: [text(`p_${messageID}`, body.text)] })
        answer(messageID, body.text, state.scenario.replyDelayMs, state.scenario.replyText)
        if (state.scenario.lose && state.writes.filter((w) => w.path.endsWith("/input")).length === 1) return json({ error: "fixture: response lost after admit" }, 500)
        return json(receipt)
      }
    }
    json({ error: "fixture: unknown route" }, 404)
  })
  server.listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((done) => { server.closeAllConnections(); server.close(done) }) }))
})
