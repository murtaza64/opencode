import { createDriver, type Driver } from "./driver"
import { createFront } from "./front"
import { createReports, type Send } from "./mail"
import { serveTools } from "./porter"
import { open } from "./store"

/** Everything in one process: the session API on a loopback port, Codex on a local socket, mail through `es`. */
export const serve = (options: { port: number; upstream: string; database: string; socket: string; launch: () => void; send: (origin: () => string) => Send; desk: string; log?: (line: string) => void }) => {
  const place: { origin: string; front?: ReturnType<typeof createFront>; driver?: Driver } = { origin: "" }
  const log = options.log ?? console.log
  const reports = createReports({ send: options.send(() => place.origin), driver: () => place.driver!, editspace: options.desk })
  const store = open(options.database)
  const driver = createDriver({
    store,
    socket: options.socket,
    launch: options.launch,
    origin: () => place.origin,
    emit: (directory, payload) => place.front?.emit(directory, payload),
    ended: (outcome) => void reports.ended(outcome).catch((error) => log(`report from ${outcome.session.info.id} not sent: ${error instanceof Error ? error.message : error}`)),
  })
  place.driver = driver
  const front = createFront({ upstream: options.upstream, driver, tools: serveTools({ session: store.byToken, call: reports.call }) })
  place.front = front
  const server = Bun.serve({ hostname: "127.0.0.1", port: options.port, idleTimeout: 0, maxRequestBodySize: 256 * 1024 * 1024, fetch: front.fetch })
  place.origin = `http://127.0.0.1:${server.port}`
  void driver.resume()
  return {
    origin: place.origin,
    driver,
    stop: async () => {
      await driver.stop()
      await server.stop(true)
      store.close()
    },
  }
}
