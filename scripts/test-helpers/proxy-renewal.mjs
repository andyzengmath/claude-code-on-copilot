// Runs the proxy with Node's real fetch against a local Copilot, in its own
// process so that the global dispatcher is the one its environment sets up.
// In `proxy`, Copilot never answers a message; in `proxy-search`, it answers
// both rounds of a provider web search but never GitHub's search at /mcp/.
// Prints { warnings, requests } as JSON, where requests lists each Copilot
// request's path and the connection it came on.
import assert from "node:assert/strict"
import { once } from "node:events"
import { createServer } from "node:http"
import { createProxyServer } from "../proxy.mjs"
import { key, message, models, nativeFrames, token } from "./gateway.mjs"

const search = process.argv[2] === "proxy-search"
const connections = new Map()
const requests = []
// The first token count waits until the test answers it.
let hold
const held = new Promise((resolve) => { hold = resolve })
let searchArrived
const searching = new Promise((resolve) => { searchArrived = resolve })
let rounds = 0
const upstream = createServer((req, res) => {
  req.resume()
  requests.push({ path: req.url, connection: connections.get(req.socket) })
  if (req.url === "/models") res.end(JSON.stringify({ data: models }))
  else if (req.url === "/v1/messages/count_tokens" && hold) { hold(res); hold = null }
  else if (req.url === "/v1/messages/count_tokens") res.end(JSON.stringify({ input_tokens: 3 }))
  else if (req.url === "/mcp/") searchArrived()
  else if (req.url === "/v1/messages" && search) {
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.end(nativeFrames(++rounds === 1
      ? message([{ type: "tool_use", id: "toolu_search", name: "web_search", input: { query: "node lts" } }], "tool_use")
      : message()))
  }
})
upstream.on("connection", (socket) => connections.set(socket, connections.size + 1))
// Idle connections then stay open for a minute, unless their pool is closed.
upstream.keepAliveTimeout = 60000
upstream.listen(0, "127.0.0.1")
await once(upstream, "listening")

const warnings = []
const proxy = createProxyServer({
  token, proxyKey: key, upstreamBaseUrl: `http://127.0.0.1:${upstream.address().port}`,
  logger: { log() {}, warn: (line) => warnings.push(line), error() {} },
  // Copilot has 300 ms to answer a message or GitHub's search, and as long as
  // it needs otherwise. Web searches go only to GitHub's, which stays offline.
  config: {
    maxRetries: 0, heartbeatMs: 0, nonStreamingTimeoutMs: 300, requestTimeoutMs: 60000, modelRequestTimeoutMs: 60000,
    webSearchMode: "providers", webSearchThirdParty: false, searchTimeoutMs: 300,
  },
})
proxy.listen(0, "127.0.0.1")
await once(proxy, "listening")
const send = async (path, { method = "POST", ...fields } = {}) => {
  const response = await fetch(`http://127.0.0.1:${proxy.address().port}${path}`, {
    method, headers: { "x-api-key": key, "content-type": "application/json" },
    body: method === "POST" ? JSON.stringify({ model: "claude-sonnet-5", max_tokens: 16, messages: [{ role: "user", content: "Hello" }], ...fields }) : undefined,
  })
  await response.text()
  return response.status
}

assert.equal(await send("/v1/models", { method: "GET" }), 200)
// The catalog came on the first connection. A count that Copilot answers only
// once the request that times out has been sent keeps it busy, so that request
// goes on another. A request not moved to a new pool would then reuse the first.
const count = send("/v1/messages/count_tokens")
const countResponse = await held
if (search) {
  const searched = send("/v1/messages", { tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 1 }] })
  await searching
  countResponse.end(JSON.stringify({ input_tokens: 3 }))
  assert.equal(await count, 200)
  assert.equal(await searched, 200)
} else {
  assert.equal(await send("/v1/messages"), 504)
  countResponse.end(JSON.stringify({ input_tokens: 3 }))
  assert.equal(await count, 200)
  assert.equal(await send("/v1/messages/count_tokens"), 200)
}
proxy.closeAllConnections()
proxy.close()
upstream.closeAllConnections()
upstream.close()
console.log(JSON.stringify({ warnings, requests }))
