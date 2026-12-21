import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { EventEmitter, once } from "node:events"
import { setImmediate as nextTurn } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import test from "node:test"
import * as runtime from "./runtime.mjs"
import { readConfig } from "./config.mjs"
import { consumeSSE, createSSEWriter, NativeMessageState, SSEDecoder } from "./sse.mjs"
import { responseHeaders } from "./upstream.mjs"

const proxy = { ...runtime, readConfig, SSEDecoder }

function exported(name) {
  assert.equal(typeof proxy[name], "function", `production ${name} is required`)
  return proxy[name]
}

test("configuration keeps unlimited inference as default and rejects invalid numbers", () => {
  const readConfig = exported("readConfig")
  const defaults = readConfig({})
  assert.equal(defaults.maxConcurrentRequests, 0)
  assert.equal(defaults.host, "127.0.0.1")
  assert.equal(defaults.maxBodyBytes, 32 * 1024 * 1024)
  assert.equal(defaults.maxRetries, 3)
  for (const value of ["NaN", "-1", "1.2", "3oops", "Infinity"]) {
    assert.throws(() => readConfig({ COPILOT_MAX_RETRIES: value }), /COPILOT_MAX_RETRIES/)
  }
  assert.throws(() => readConfig({ WEB_SEARCH_MAX_USES_CAP: "0" }), /WEB_SEARCH_MAX_USES_CAP/)
  assert.throws(() => readConfig({ COPILOT_TRANSPORT: "guess" }), /COPILOT_TRANSPORT/)
})

test("hosted web search configuration defaults to GPT-6 Luna and validates its settings", () => {
  const readConfig = exported("readConfig")
  const defaults = readConfig({})
  assert.equal(defaults.webSearchMode, "hosted")
  assert.equal(defaults.webSearchModel, "gpt-6-luna")
  assert.equal(defaults.webSearchContextSize, "low")
  assert.equal(defaults.webSearchReasoningEffort, "low")
  assert.equal(readConfig({ WEB_SEARCH_MODE: "providers" }).webSearchMode, "providers")
  assert.equal(readConfig({ WEBSEARCH_PROVIDER: "github" }).websearchProvider, "github")
  assert.equal(readConfig({ WEB_SEARCH_MODEL: "gpt-6.1-terra" }).webSearchModel, "gpt-6.1-terra")
  assert.throws(() => readConfig({ WEB_SEARCH_MODE: "bing" }), /WEB_SEARCH_MODE/)
  assert.throws(() => readConfig({ WEB_SEARCH_MODEL: "bad model" }), /WEB_SEARCH_MODEL/)
  assert.throws(() => readConfig({ WEB_SEARCH_MODEL: "" }), /WEB_SEARCH_MODEL/)
  assert.throws(() => readConfig({ WEB_SEARCH_CONTEXT_SIZE: "huge" }), /WEB_SEARCH_CONTEXT_SIZE/)
  assert.throws(() => readConfig({ WEB_SEARCH_REASONING_EFFORT: "max" }), /WEB_SEARCH_REASONING_EFFORT/)
  assert.throws(() => readConfig({ WEBSEARCH_PROVIDER: "bing" }), /WEBSEARCH_PROVIDER/)
})

test("WEB_SEARCH_THIRD_PARTY defaults to on, and turning it off rules out a third-party preferred provider", () => {
  const readConfig = exported("readConfig")
  assert.equal(readConfig({}).webSearchThirdParty, true)
  assert.equal(readConfig({ WEB_SEARCH_THIRD_PARTY: "0" }).webSearchThirdParty, false)
  assert.equal(readConfig({ WEB_SEARCH_THIRD_PARTY: "0", WEBSEARCH_PROVIDER: "github" }).websearchProvider, "github")
  for (const provider of ["exa", "parallel"]) {
    assert.throws(() => readConfig({ WEB_SEARCH_THIRD_PARTY: "0", WEBSEARCH_PROVIDER: provider }), /WEB_SEARCH_THIRD_PARTY=0/)
  }
})

test("admission transfers a permit to the FIFO waiter before a new arrival", async () => {
  const gate = exported("createAdmissionGate")({ limit: 1, maxQueued: 5, maxQueueBytes: 100, queueTimeoutMs: 1000 })
  const releaseA = await gate.acquire()
  const order = []
  const b = gate.acquire().then((release) => { order.push("b"); return release })
  releaseA()
  const c = gate.acquire().then((release) => { order.push("c"); return release })
  const releaseB = await b
  assert.deepEqual(order, ["b"])
  releaseB()
  releaseB()
  const releaseC = await c
  assert.deepEqual(order, ["b", "c"])
  releaseC()
  gate.close()
})

test("cancelled admission removes its queue count and byte reservation", async () => {
  const gate = exported("createAdmissionGate")({ limit: 1, maxQueued: 1, maxQueueBytes: 20, queueTimeoutMs: 1000 })
  const release = await gate.acquire()
  const controller = new AbortController()
  const queued = gate.acquire({ signal: controller.signal, bytes: 20 })
  const aborted = assert.rejects(queued, { name: "AbortError" })
  await assert.rejects(gate.acquire({ bytes: 1 }), (error) => error.status === 503)
  controller.abort()
  await aborted
  const replacement = gate.acquire({ bytes: 20 })
  release()
  const releaseReplacement = await replacement
  releaseReplacement()
  gate.close()
})

test("admission rejects byte overflow even when a count slot is available", async () => {
  const gate = exported("createAdmissionGate")({ limit: 1, maxQueued: 10, maxQueueBytes: 4, queueTimeoutMs: 1000 })
  const release = await gate.acquire()
  await assert.rejects(gate.acquire({ bytes: 5 }), (error) => error.status === 503)
  release()
  gate.close()
})

test("a queue deadline does not leave an abandoned waiter holding the next permit", async () => {
  const gate = exported("createAdmissionGate")({ limit: 1, maxQueued: 5, maxQueueBytes: 100, queueTimeoutMs: 20 })
  const release = await gate.acquire()
  await assert.rejects(gate.acquire(), (error) => error.status === 503)
  release()
  const finalRelease = await gate.acquire()
  finalRelease()
  gate.close()
})

test("a shared cooldown longer than the queue budget returns the remaining retry hint", async () => {
  const gate = exported("createAdmissionGate")({ limit: 0, maxQueued: 5, maxQueueBytes: 100, queueTimeoutMs: 10 })
  gate.cooldown(90000)
  await assert.rejects(gate.acquire(), (error) => {
    assert.equal(error.status, 429)
    assert.equal(error.headers["retry-after"], "90")
    return true
  })
  gate.close()
})

test("single-flight work survives one subscriber cancelling but not its last subscriber", async () => {
  const shared = exported("createSharedTasks")()
  let calls = 0
  let underlyingSignal
  let finish
  const work = (signal) => {
    calls++
    underlyingSignal = signal
    return new Promise((resolve) => { finish = resolve })
  }
  const a = new AbortController()
  const b = new AbortController()
  const first = shared.run("same", a.signal, work)
  const firstRejected = assert.rejects(first, { name: "AbortError" })
  const second = shared.run("same", b.signal, work)
  await nextTurn()
  a.abort()
  await firstRejected
  assert.equal(calls, 1)
  assert.equal(underlyingSignal.aborted, false)
  finish("shared result")
  assert.equal(await second, "shared result")

  const c = new AbortController()
  const last = shared.run("different", c.signal, work)
  const lastRejected = assert.rejects(last, { name: "AbortError" })
  await nextTurn()
  c.abort()
  await lastRejected
  assert.equal(underlyingSignal.aborted, true)
  shared.close()
})

test("write backpressure blocks progress until drain and removes its listeners", async () => {
  const writeResponse = exported("writeResponse")
  const response = new EventEmitter()
  response.write = () => false
  let complete = false
  const pending = writeResponse(response, "data", { timeoutMs: 1000 }).then(() => { complete = true })
  await nextTurn()
  assert.equal(complete, false)
  response.emit("drain")
  await pending
  assert.equal(complete, true)
  assert.equal(response.listenerCount("drain"), 0)
  assert.equal(response.listenerCount("close"), 0)
  assert.equal(response.listenerCount("error"), 0)
})

test("a closed backpressured response rejects instead of hanging", async () => {
  const writeResponse = exported("writeResponse")
  const response = new EventEmitter()
  response.write = () => false
  const pending = writeResponse(response, "data", { timeoutMs: 1000 })
  const rejected = assert.rejects(pending, /closed|disconnect/i)
  response.emit("close")
  await rejected
  assert.equal(response.listenerCount("drain"), 0)
})

test("the SSE writer queues for a slow client only up to its byte budget", async () => {
  const response = new EventEmitter()
  const written = []
  response.write = (data) => { written.push(data); return false }
  response.destroy = () => {}
  const writer = createSSEWriter(response, { timeoutMs: 1000, heartbeatMs: 0, maxQueuedBytes: 10 })
  await writer.write("12345")
  let waiting = true
  const overBudget = writer.write("678901").then(() => { waiting = false })
  await nextTurn()
  assert.equal(waiting, true, "a write beyond the budget waits for the client")
  response.emit("drain")
  await nextTurn()
  response.emit("drain")
  await overBudget
  assert.deepEqual(written, ["12345", "678901"])
  await writer.close()
})

test("Retry-After seconds and dates are not truncated to thirty seconds", () => {
  const parseRetryAfterMs = exported("parseRetryAfterMs")
  assert.equal(parseRetryAfterMs("90"), 90000)
  assert.equal(parseRetryAfterMs("0"), 0)
  assert.equal(parseRetryAfterMs("not a date"), null)
  assert.equal(parseRetryAfterMs("-1"), null)
  assert.equal(parseRetryAfterMs("Wed, 21 Oct 2015 07:28:00 GMT", Date.parse("Wed, 21 Oct 2015 07:27:00 GMT")), 60000)
})

test("SSE decoder handles CRLF, comments, multiline data and an unterminated final frame", () => {
  const Decoder = exported("SSEDecoder")
  const decoder = new Decoder({ maxEventBytes: 1024 })
  const bytes = new TextEncoder().encode(': comment\r\nevent: value\r\ndata: {"text":\r\ndata: "\u263a"}\r\n\r\ndata:[DONE]')
  const frames = []
  for (const byte of bytes) frames.push(...decoder.push(new Uint8Array([byte])))
  frames.push(...decoder.finish())
  assert.equal(frames.length, 2)
  assert.equal(frames[0].event, "value")
  assert.deepEqual(JSON.parse(frames[0].data), { text: "\u263a" })
  assert.equal(frames[1].data, "[DONE]")
})

test("SSE decoder bounds a single unbroken upstream event", () => {
  const Decoder = exported("SSEDecoder")
  const decoder = new Decoder({ maxEventBytes: 16 })
  assert.throws(() => decoder.push(new TextEncoder().encode(`data: ${"x".repeat(100)}`)), /large|limit|size/i)
})

test("malformed upstream UTF-8 is a protocol error rather than an internal server failure", async () => {
  const decoder = new SSEDecoder()
  assert.throws(() => decoder.push(new Uint8Array([255])), (error) => error.status === 502)
  const upstream = await runtime.openResponse(async () => new Response(new Uint8Array([255])), "https://fixture.invalid", {}, { timeoutMs: 100 })
  await assert.rejects(upstream.text(), (error) => error.status === 502)
  upstream.dispose()
})

test("a header timeout aborts the fetch and cancels a late ignored response", async () => {
  let finishFetch
  let signal
  let cancelled = false
  const pending = runtime.openResponse((url, init) => {
    signal = init.signal
    return new Promise((resolve) => { finishFetch = resolve })
  }, "https://fixture.invalid", {}, { timeoutMs: 20 })
  await assert.rejects(pending, (error) => error.status === 504)
  assert.equal(signal.aborted, true)
  finishFetch(new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array([1])) },
    cancel() { cancelled = true },
  })))
  await nextTurn()
  assert.equal(cancelled, true)
})

test("the header wait has its own deadline, while each body read keeps the idle timeout", async () => {
  const upstream = await runtime.openResponse(async () => {
    await new Promise((resolve) => setTimeout(resolve, 60))
    return new Response(new ReadableStream({ start() {} }))
  }, "https://fixture.invalid", {}, { timeoutMs: 20, headersTimeoutMs: 5000 })
  await assert.rejects(upstream.text(), (error) => error.status === 504 && /body read timed out after 20ms/.test(error.message))
})

test("a Copilot timeout moves later requests to new connections, once for each stalled pool", async () => {
  const agents = []
  class Agent {
    constructor() { this.closed = false; agents.push(this) }
    async close() { this.closed = true }
  }
  const dispatchers = []
  const warnings = []
  const connections = runtime.createUpstreamConnections((url, init) => {
    dispatchers.push(init.dispatcher)
    return new Promise(() => {})
  }, { logger: { warn: (line) => warnings.push(line) }, agentClass: () => Agent })
  const open = (options) => runtime.openResponse(connections.fetch, "https://fixture.invalid", {}, options)
  const timedOut = (error) => error.status === 504
  const client = new AbortController()
  const abandoned = open({ timeoutMs: 1000, signal: client.signal })
  await nextTurn()
  client.abort()
  await assert.rejects(abandoned, (error) => error.name === "AbortError")
  assert.equal(agents.length, 0)
  await Promise.all([
    assert.rejects(open({ timeoutMs: 20 }), timedOut),
    assert.rejects(open({ timeoutMs: 40 }), timedOut),
  ])
  assert.equal(agents.length, 1)
  await assert.rejects(open({ timeoutMs: 20 }), timedOut)
  assert.deepEqual(dispatchers, [undefined, undefined, undefined, agents[0]])
  assert.deepEqual(agents.map((agent) => agent.closed), [true, false])
  assert.equal(warnings.length, 2)
})

test("a Copilot body that stops mid-stream also moves later requests to a new connection", async () => {
  const agents = []
  class Agent {
    constructor() { agents.push(this) }
    async close() {}
  }
  const dispatchers = []
  const connections = runtime.createUpstreamConnections((url, init) => {
    dispatchers.push(init.dispatcher)
    // The first reply's headers and first event arrive, then nothing more.
    return new Response(dispatchers.length > 1 ? "ok" : new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode("event: ping\ndata: {}\n\n")) },
    }))
  }, { logger: { warn() {} }, agentClass: () => Agent })
  const open = () => runtime.openResponse(connections.fetch, "https://fixture.invalid", {}, { timeoutMs: 20, headersTimeoutMs: 5000 })
  const stalled = await open()
  await assert.rejects(stalled.text(), (error) => error.status === 504 && /body read timed out/.test(error.message))
  assert.equal(await (await open()).text(), "ok")
  assert.equal(agents.length, 1)
  assert.deepEqual(dispatchers, [undefined, agents[0]])
})

test("once the global dispatcher can no longer be renewed, a stalled pool of the proxy's own is closed and the global one is used", async () => {
  const agents = []
  class Agent {
    constructor() { this.closed = false; agents.push(this) }
    async close() { this.closed = true }
  }
  let renewable = true
  const dispatchers = []
  const connections = runtime.createUpstreamConnections((url, init) => {
    dispatchers.push(init.dispatcher)
    return new Promise(() => {})
  }, { logger: { warn() {} }, agentClass: () => renewable ? Agent : null })
  const stall = () => assert.rejects(runtime.openResponse(connections.fetch, "https://fixture.invalid", {}, { timeoutMs: 20 }), (error) => error.status === 504)
  await stall()
  renewable = false
  await stall()
  await stall()
  assert.deepEqual(dispatchers, [undefined, agents[0], undefined])
  assert.deepEqual(agents.map((agent) => agent.closed), [true])
})

const keptWarning = (name) => `Copilot did not answer in time; the configured dispatcher (${name}) is kept, so restart the proxy if requests keep timing out`

test("a global dispatcher that cannot be renewed is reported once after a Copilot timeout", async () => {
  class EnvHttpProxyAgent {}
  class ProxyAgent {}
  let dispatcher = new EnvHttpProxyAgent()
  const warnings = []
  const connections = runtime.createUpstreamConnections(() => new Promise(() => {}), {
    logger: { warn: (line) => warnings.push(line) }, agentClass: () => null, globalDispatcher: () => dispatcher,
  })
  const stall = () => assert.rejects(runtime.openResponse(connections.fetch, "https://fixture.invalid", {}, { timeoutMs: 20 }), (error) => error.status === 504)
  await stall()
  await stall()
  dispatcher = new ProxyAgent()
  await stall()
  assert.deepEqual(warnings, [keptWarning("EnvHttpProxyAgent"), keptWarning("ProxyAgent")])
})

// Node's fetch uses one global dispatcher per process, which proxy variables
// in the environment replace, so each case runs in a process of its own.
// The `proxy` scenarios run the proxy server; the others, its connections alone.
const proxyVariables = /^(node_use_env_proxy|https?_proxy|no_proxy|all_proxy)$/i
// The child is stopped when its test ends or times out, so a hung scenario cannot keep the runner alive.
async function renewalScenario(t, scenario, extraEnv = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !proxyVariables.test(name)))
  const helper = scenario.startsWith("proxy") ? "proxy-renewal.mjs" : "upstream-connections.mjs"
  const child = spawn(process.execPath, [fileURLToPath(new URL(`./test-helpers/${helper}`, import.meta.url)), scenario], {
    env: { ...env, ...extraEnv }, stdio: ["ignore", "pipe", "pipe"], signal: t.signal,
  })
  child.on("error", () => {})
  t.after(() => child.kill())
  let stdout = ""
  let stderr = ""
  child.stdout.on("data", (chunk) => { stdout += chunk })
  child.stderr.on("data", (chunk) => { stderr += chunk })
  const [code] = await once(child, "close")
  assert.equal(code, 0, stderr)
  return JSON.parse(stdout)
}

test("after a Copilot timeout, Node's fetch uses a new connection pool, and the replaced pool closes once its requests finish", { timeout: 15000 }, async (t) => {
  const result = await renewalScenario(t, "default")
  assert.equal(result.warnings.length, 2)
})

// The proxy adds the request's ID to the lines it writes during that request.
const withoutRequestId = (line) => line.replace(/ \(#[0-9a-z]{6}\)$/, "")

test("after a Copilot timeout, the proxy sends its next request over a new connection", { timeout: 15000 }, async (t) => {
  const { warnings, requests } = await renewalScenario(t, "proxy")
  assert.deepEqual(warnings.map(withoutRequestId), ["Copilot did not answer in time; new requests use a new connection"])
  const next = requests.at(-1)
  assert.equal(next.path, "/v1/messages/count_tokens")
  assert.ok(requests.slice(0, -1).every(({ connection }) => connection !== next.connection), JSON.stringify(requests))
})

// Provider search must use the proxy's connections to Copilot, or a GitHub search timeout could not renew them.
test("after a GitHub search timeout, the proxy sends its next Copilot request over a new connection", { timeout: 15000 }, async (t) => {
  const { warnings, requests } = await renewalScenario(t, "proxy-search")
  assert.deepEqual(warnings.filter((line) => line.startsWith("Copilot")).map(withoutRequestId), ["Copilot did not answer in time; new requests use a new connection"])
  assert.ok(requests.some(({ path }) => path === "/mcp/"), JSON.stringify(requests))
  const next = requests.at(-1)
  assert.equal(next.path, "/v1/messages")
  assert.ok(requests.slice(0, -1).every(({ connection }) => connection !== next.connection), JSON.stringify(requests))
})

for (const [scenario, settings] of [
  ["configured", "its own CA"], ["composed", "an interceptor"], ["factory", "a factory named like undici's"],
  ["closeless", "a class of its own called Agent, without close(),"],
]) {
  test(`a global Agent with ${settings} is kept after a Copilot timeout, and the log says so`, { timeout: 15000 }, async (t) => {
    const { warnings, dispatcher, kept } = await renewalScenario(t, scenario)
    assert.deepEqual({ warnings, kept }, { warnings: [keptWarning(dispatcher)], kept: true })
  })
}

test("the dispatcher that proxy variables set up is kept after a Copilot timeout, and the log says so", { timeout: 15000 }, async (t) => {
  const result = await renewalScenario(t, "env", {
    NODE_USE_ENV_PROXY: "1", HTTP_PROXY: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9", NO_PROXY: "127.0.0.1",
  })
  if (result.dispatcher === undefined || result.dispatcher === "Agent") return t.skip("this Node version ignores NODE_USE_ENV_PROXY")
  assert.deepEqual(result.warnings, [keptWarning(result.dispatcher)])
  assert.equal(result.kept, true)
})

test("relay headers discard decompression lengths and connection-nominated hop headers", () => {
  const headers = responseHeaders(new Headers({
    "content-type": "application/json", "content-encoding": "gzip", "content-length": "42",
    connection: "x-hop, keep-alive", "x-hop": "remove", "keep-alive": "timeout=5",
    "request-id": "req_fixture", "retry-after": "90",
  }))
  assert.deepEqual(headers, { "content-type": "application/json", "request-id": "req_fixture", "retry-after": "90" })
})

test("the SSE driver does not read another upstream chunk while the response is backpressured", async () => {
  let reads = 0
  const response = new EventEmitter()
  response.write = () => reads !== 1
  const upstream = {
    async *chunks() {
      reads++
      yield new TextEncoder().encode("data: first\n\n")
      reads++
      yield new TextEncoder().encode("data: second\n\n")
    },
  }
  const relay = consumeSSE(upstream, async (frame) => {
    await runtime.writeResponse(response, frame.raw, { timeoutMs: 1000 })
    return frame.data === "second"
  }, 1024)
  await nextTurn()
  assert.equal(reads, 1)
  response.emit("drain")
  await relay
  assert.equal(reads, 2)
})

test("native stream validation rejects malformed block headers before forwarding a successful stop", () => {
  const state = new NativeMessageState()
  state.accept({ type: "message_start", message: { type: "message", content: [], usage: {} } })
  assert.throws(() => state.accept({ type: "content_block_start", index: 0, content_block: "not a block" }), (error) => error.status === 502)
})

const nativeStart = { type: "message_start", message: { type: "message", content: [], usage: {} } }
const blockStart = (index) => ({ type: "content_block_start", index, content_block: { type: "text", text: "" } })
const blockDelta = (index) => ({ type: "content_block_delta", index, delta: { type: "text_delta", text: "x" } })
const blockStop = (index) => ({ type: "content_block_stop", index })
const outputUsage = { type: "message_delta", delta: {}, usage: { output_tokens: 1 } }
const finish = { type: "message_delta", delta: { stop_reason: "end_turn" } }
const messageStop = { type: "message_stop" }

test("native stream validation accepts and assembles a complete message", () => {
  const state = new NativeMessageState({ collect: true })
  for (const data of [nativeStart, blockStart(0), blockDelta(0), blockStop(0), outputUsage, finish]) assert.equal(state.accept(data), false)
  assert.equal(state.accept(messageStop), true)
  assert.deepEqual(state.message.content, [{ type: "text", text: "x" }])
})

// `collect`: search emulation, which also needs the final output usage.
for (const [name, events, collect = false] of [
  ["a repeated block index", [nativeStart, blockStart(0), blockStop(0), blockStart(0)]],
  ["a delta after its block stopped", [nativeStart, blockStart(0), blockStop(0), blockDelta(0)]],
  ["message_stop while a block is open", [nativeStart, blockStart(0), outputUsage, finish, messageStop]],
  ["message_stop without a stop_reason", [nativeStart, blockStart(0), blockStop(0), outputUsage, messageStop]],
  ["output usage reported before the last block closed", [nativeStart, blockStart(0), outputUsage, blockStop(0), finish, messageStop], true],
  ["output usage reported before a later block", [nativeStart, blockStart(0), blockStop(0), outputUsage, blockStart(1), blockStop(1), finish, messageStop], true],
]) {
  test(`native stream validation rejects ${name}`, () => {
    const state = new NativeMessageState({ collect })
    for (const data of events.slice(0, -1)) state.accept(data)
    assert.throws(() => state.accept(events.at(-1)), (error) => error.status === 502)
  })
}
