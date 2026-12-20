// Runs one connection-renewal scenario against Node's real fetch, in its own
// process so that the global dispatcher is the one its environment sets up.
// `configured`, `composed`, `factory` and `closeless` first install a global
// dispatcher with settings of its own: a CA, an interceptor, a factory named
// like undici's, or a class of its own called Agent without close().
// Prints { warnings, dispatcher, kept } as JSON.
import assert from "node:assert/strict"
import { once } from "node:events"
import { createServer } from "node:http"
import { createUpstreamConnections, openResponse } from "../runtime.mjs"

const scenario = process.argv[2]
const symbol = Symbol.for(Number.parseInt(process.versions.undici, 10) >= 8 ? "undici.globalDispatcher.2" : "undici.globalDispatcher.1")
const served = new Map()
const arrivals = new Map()
const server = createServer((req, res) => {
  served.set(req.url, { socket: req.socket, res })
  if (req.url.startsWith("/ok")) res.end("ok")
  arrivals.get(req.url)?.()
})
// Idle connections then stay open for a minute, unless their pool is closed.
server.keepAliveTimeout = 60000
server.listen(0, "127.0.0.1")
await once(server, "listening")
const base = `http://127.0.0.1:${server.address().port}`

if (["configured", "composed", "factory", "closeless"].includes(scenario)) {
  await (await fetch(`${base}/ok-setup`)).text()
  const NodeAgent = globalThis[symbol].constructor
  const factoryOf = (agent) => agent[Object.getOwnPropertySymbols(agent).find((key) => key.description === "factory")]
  const undiciFactory = factoryOf(globalThis[symbol])
  const inner = globalThis[symbol]
  // A dispatcher of its own that happens to be called Agent and has no close().
  class Agent {
    dispatch(options, handler) { return inner.dispatch(options, handler) }
  }
  globalThis[symbol] = {
    configured: () => new NodeAgent({ connect: { ca: [] } }),
    composed: () => new NodeAgent().compose((dispatch) => (options, handler) => dispatch(options, handler)),
    factory: () => new NodeAgent({ factory: function defaultFactory(origin, options) { return undiciFactory(origin, options) } }),
    closeless: () => new Agent(),
  }[scenario]()
}
const installed = globalThis[symbol]
const warnings = []
const connections = createUpstreamConnections(globalThis.fetch, { logger: { warn: (line) => warnings.push(line) } })
const open = (path, timeoutMs = 5000) => openResponse(connections.fetch, `${base}${path}`, {}, { timeoutMs })
const stall = (path) => assert.rejects(open(path, 100), (error) => error.status === 504)

await stall("/stall")
if (scenario === "default") {
  const arrival = new Promise((resolve) => arrivals.set("/slow", resolve))
  const slow = open("/slow")
  await arrival
  await stall("/stall2")
  const { socket, res } = served.get("/slow")
  const closed = once(socket, "close")
  res.end("slow")
  assert.equal(await (await slow).text(), "slow")
  await closed
}
assert.equal(await (await open("/ok")).text(), "ok")
connections.close()
server.closeAllConnections()
server.close()
const dispatcher = globalThis[symbol]
console.log(JSON.stringify({ warnings, dispatcher: dispatcher?.constructor?.name, kept: installed === undefined ? null : dispatcher === installed }))
