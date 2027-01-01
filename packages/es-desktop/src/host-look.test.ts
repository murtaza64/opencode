import { expect, test } from "bun:test"
import { hostLook, remoteHosts } from "../../es-app/remote-host"

// Which look each host's tab shows (main.ts lookFor): its own when the entry names one, else the rules from before.
const ssh = { destination: "sampo", corePort: 4098, dashboardPort: 7777 }

test("a host entry may name its own look; an SSH host without one shows this machine's look", () => {
  const [themed, plain, bridged, work] = remoteHosts([
    { id: "sampo", mode: "ssh-host", ssh, look: "sampo" },
    { id: "excalibur", mode: "ssh-host", ssh },
    { id: "personal", mode: "bridged", origin: "https://es.example.com", access: { keychain: "es-access" } },
    { id: "mini", origin: "https://mini.tail1.ts.net" },
  ])
  expect(themed!.look).toBe("sampo")
  expect(hostLook(themed!)).toEqual({ kind: "host", name: "sampo" })
  expect(hostLook(plain!)).toEqual({ kind: "local" })
  // The gaming PC's bridged Personal tab keeps the Personal profile's look.
  expect(hostLook(bridged!)).toEqual({ kind: "personal" })
  expect(hostLook(work!)).toEqual({ kind: "local" })
})

test("a bridged or Work host can name a look too", () => {
  const [bridged, work] = remoteHosts([
    { id: "personal", mode: "bridged", origin: "https://es.example.com", access: { keychain: "es-access" }, look: "pc" },
    { id: "mini", origin: "https://mini.tail1.ts.net", look: "mini-look" },
  ])
  expect(hostLook(bridged!)).toEqual({ kind: "host", name: "pc" })
  expect(hostLook(work!)).toEqual({ kind: "host", name: "mini-look" })
})

test("a look is a host id, never a path", () => {
  for (const look of ["../wal", "/Users/x/.cache/wal", "Sampo", "", 3, "a/b"])
    expect(() => remoteHosts([{ id: "sampo", mode: "ssh-host", ssh, look }])).toThrow("Invalid remote host look")
})
