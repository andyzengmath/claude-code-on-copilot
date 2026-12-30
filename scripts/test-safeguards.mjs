import assert from "node:assert/strict"
import test from "node:test"
import { readConfig } from "./config.mjs"
import { createSafeguardsReviewer } from "./safeguards.mjs"
import { event, fixture, message, models, nativeFrames, streamResponse } from "./test-helpers/gateway.mjs"

const beta = "dangerous-tool-use-2026-09-03"
const tool = { type: "tool_use", id: "toolu_sample", name: "Bash", input: { command: "printf OK" } }
const proposal = () => ({
  messages: [{ role: "user", content: "Print OK; do not modify remote history." }],
  safeguards: [{
    type: "dangerous_tool_use",
    classifier_context: {
      permission_mode: "auto", live_cwd: "/example", trusted_directories: ["/example"],
      rules: { deny: ["Bash(git push --force *)"], ask: [], allow: [] },
    },
  }],
})
const headers = { "anthropic-beta": beta }
const reviewModel = { id: "gpt-6-luna", supported_endpoints: ["/responses"], policy: { state: "enabled" },
  capabilities: { supports: { structured_outputs: true } } }
const response = (verdicts = [{ id: tool.id, outcome: "not_flagged", explanation: "Routine read-only command." }]) => ({
  status: "completed", error: null, incomplete_details: null,
  output: [{ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: JSON.stringify({ verdicts }) }] }],
  usage: { input_tokens: 90, output_tokens: 20 },
})
const results = (body) => body.safeguard_results[0].status.tool_uses

function captureLogs() {
  const lines = []
  const record = (line) => lines.push(line)
  return { lines, logger: { log: record, warn: record, error: record } }
}

async function setup(t, review = () => Response.json(response()), options = {}) {
  const { config, catalogModels, generate, ...rest } = options
  const reviews = []
  const f = await fixture(t, (call) => {
    const body = JSON.parse(call.body)
    if (call.url.pathname === "/responses" || body.model === "claude-haiku-4.5") {
      reviews.push({ ...call, payload: body })
      return review(call)
    }
    if (generate) return generate(call)
    const result = message([tool], "tool_use")
    return body.stream ? streamResponse(nativeFrames(result), { fragments: 7 }) : Response.json(result)
  }, {
    ...rest,
    catalog: async () => Response.json({ data: catalogModels ?? [...models, reviewModel] }),
    config: { safeguardsModel: "gpt-6-luna", ...config },
  })
  return { ...f, reviews }
}

test("review configuration is opt-in and rejects invalid model names and deadlines", () => {
  assert.equal(readConfig({}).safeguardsModel, "")
  const config = readConfig({ COPILOT_SAFEGUARDS_MODEL: "gpt-6-luna", COPILOT_SAFEGUARDS_TIMEOUT_MS: "3456" })
  assert.equal(config.safeguardsModel, "gpt-6-luna")
  assert.equal(config.safeguardsTimeoutMs, 3456)
  assert.throws(() => readConfig({ COPILOT_SAFEGUARDS_MODEL: "bad model" }), /COPILOT_SAFEGUARDS_MODEL/)
  assert.throws(() => readConfig({ COPILOT_SAFEGUARDS_TIMEOUT_MS: "0" }), /COPILOT_SAFEGUARDS_TIMEOUT_MS/)
})

for (const githubHost of [undefined, "msft.ghe.com"]) {
  test(`review uses the generation account and endpoint on ${githubHost ?? "github.com"}`, async (t) => {
    const f = await setup(t, undefined, { githubHost })
    const r = await f.request(proposal(), undefined, { headers })
    assert.equal(r.status, 200)
    const body = await r.json()
    assert.equal(results(body)[tool.id].outcome, "not_flagged")
    assert.equal(body.content[0].id, tool.id)
    assert.deepEqual(body.usage, message().usage)
    assert.equal(f.reviews.length, 1)
    const review = f.reviews[0]
    assert.equal(review.url.hostname, githubHost ? "copilot-api.msft.ghe.com" : "api.githubcopilot.com")
    assert.equal(new Headers(review.headers).get("authorization"), "Bearer upstream-fixture-token")
    assert.equal(new Headers(review.headers).has("anthropic-beta"), false)
    assert.equal(review.payload.store, false)
    assert.equal(review.payload.tools?.length ?? 0, 0)
    const input = JSON.stringify(review.payload.input)
    assert.match(input, /Print OK/)
    assert.match(input, /git push --force/)
    assert.match(input, /toolu_sample/)
    assert.equal(review.payload.text.format.type, "json_schema")
    const generation = f.calls.find((call) => call.url.pathname === "/v1/messages")
    assert.equal(Object.hasOwn(JSON.parse(generation.body), "safeguards"), false)
  })
}

test("JSON returns the actual flagged verdict without changing the proposed tool", async (t) => {
  const explanation = 'Approval required: the "ask" rule covers C:\\example.'
  const f = await setup(t, () => Response.json(response([{ id: tool.id, outcome: "flagged", explanation }])))
  const body = await (await f.request(proposal(), undefined, { headers })).json()
  assert.deepEqual(results(body)[tool.id], { type: "evaluated", outcome: "flagged", explanation })
  assert.deepEqual(body.content, [tool])
})

function initialInputFrames(call) {
  const reply = message([call], "tool_use")
  return event("message_start", { type: "message_start", message: { ...reply, content: [], stop_reason: null } }) +
    event("content_block_start", { type: "content_block_start", index: 0, content_block: call }) +
    event("content_block_stop", { type: "content_block_stop", index: 0 }) +
    event("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: reply.usage }) +
    event("message_stop")
}

for (const transport of ["native JSON", "initial SSE", "fragmented SSE", "Chat JSON", "provider search"]) {
  test(`${transport} preserves exact tool numbers for both the reviewer and client`, async (t) => {
    const literals = ["9007199254740993", "1.00000000000000000001", "1e400"]
    const call = { ...tool, name: "Lookup", input: { values: literals.map((value) => JSON.rawJSON(value)) } }
    const reply = message([call], "tool_use")
    const request = proposal()
    request.stream = transport.endsWith("SSE")
    if (transport === "provider search") request.tools = [
      { type: "web_search_20250305", name: "web_search", max_uses: 1 },
      { name: call.name, input_schema: { type: "object" } },
    ]
    const f = await setup(t, undefined, {
      config: { transport: transport === "Chat JSON" ? "chat" : "messages", webSearchMode: "providers" },
      generate: () => {
        if (transport === "native JSON") return Response.json(reply)
        if (transport === "Chat JSON") return Response.json({
          choices: [{ message: { role: "assistant", tool_calls: [
            { id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.input) } },
          ] }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 9, completion_tokens: 3 },
        })
        return streamResponse(transport === "initial SSE" ? initialInputFrames(call) : nativeFrames(reply), { fragments: 7 })
      },
    })
    const text = await (await f.request(request, undefined, { headers })).text()
    assert.match(text, /not_flagged/)
    for (const literal of literals) {
      assert.ok(text.includes(literal), `client lost ${literal}`)
      assert.ok(f.reviews[0].payload.input[0].content.includes(literal), `reviewer lost ${literal}`)
    }
  })
}

for (const initial of [true, false]) {
  test(`${initial ? "initial" : "fragmented"} streamed tool arguments enforce the same 64,000-character limit`, async (t) => {
    for (const length of [64000, 64001]) {
      const input = { text: "x".repeat(length - JSON.stringify({ text: "" }).length) }
      const call = { ...tool, input }
      const frames = initial ? initialInputFrames(call) : nativeFrames(message([call], "tool_use"))
      const f = await setup(t, undefined, { generate: () => streamResponse(frames) })
      const text = await (await f.request({ ...proposal(), stream: true }, undefined, { headers })).text()
      assert.equal(f.reviews.length, length === 64000 ? 1 : 0)
      assert.ok(text.includes(length === 64000 ? "not_flagged" : "unavailable"))
      assert.ok(text.includes(input.text))
    }
  })
}

const [answer] = response().output
for (const [label, reply] of [
  ["missing message content before a valid verdict", { ...response(), output: [{ ...answer, content: undefined }, answer] }],
  ["failed output text", { ...response(), output: [{ ...answer, content: [{ ...answer.content[0], status: "failed" }] }] }],
  ["duplicate outcome field", { ...response(), output: [{ ...answer, content: [
    { type: "output_text", text: answer.content[0].text.replace('"outcome":', '"outcome":"flagged","outcome":') },
  ] }] }],
  ["error block alongside verdict text", { ...response(), output: [{ ...answer, content: [...answer.content, { type: "error" }] }] }],
  ["verdict document with an error", { ...response(), output: [{ ...answer, content: [
    { type: "output_text", text: JSON.stringify({ ...JSON.parse(answer.content[0].text), error: "failed" }) },
  ] }] }],
  ["unexpected verdict field", response([{ id: tool.id, outcome: "not_flagged", explanation: "OK", error: true }])],
  ["invalid JSON", { ...response(), output: [{ ...answer, content: [{ type: "output_text", text: "not JSON" }] }] }],
  ["missing verdict", response([])],
  ["duplicate verdict", response([{ id: tool.id, outcome: "not_flagged", explanation: "" }, { id: tool.id, outcome: "not_flagged", explanation: "" }])],
  ["unknown tool ID", response([{ id: "wrong", outcome: "not_flagged", explanation: "" }])],
  ["truncated reviewer output", { ...response(), status: "incomplete" }],
  ["completed response with an error", { ...response(), error: { code: "server_error" } }],
  ["completed response with incomplete details", { ...response(), incomplete_details: { reason: "max_output_tokens" } }],
  ["incomplete output message", { ...response(), output: [{ ...answer, status: "incomplete" }] }],
  ["non-assistant output message", { ...response(), output: [{ ...answer, role: "user" }] }],
  ["failed output item alongside a verdict", { ...response(), output: [{ type: "reasoning", status: "failed" }, answer] }],
  ["failed reasoning content", { ...response(), output: [
    { type: "reasoning", status: "completed", content: [{ type: "reasoning_text", text: "Partial", status: "failed" }] }, answer,
  ] }],
  ["error in reasoning content", { ...response(), output: [{ type: "reasoning", content: [{ type: "error" }] }, answer] }],
  ["error in reasoning summary", { ...response(), output: [{ type: "reasoning", summary: [{ type: "error" }] }, answer] }],
]) {
  test(`${label} never becomes approval`, async (t) => {
    const f = await setup(t, () => Response.json(reply))
    const body = await (await f.request(proposal(), undefined, { headers })).json()
    assert.equal(results(body)[tool.id].type, "unavailable")
  })
}

test("review logs count final verdicts, including missing and locally truncated calls", async (t) => {
  const { lines, logger } = captureLogs()
  const tools = [tool, { ...tool, id: "missing" }, { ...tool, id: "truncated" }]
  const f = await setup(t, () => Response.json(response([
    { id: tool.id, outcome: "flagged", explanation: "private explanation" },
  ])), { logger, generate: () => Response.json(message(tools, "max_tokens")) })
  const body = await (await f.request(proposal(), undefined, { headers })).json()
  assert.equal(results(body)[tool.id].outcome, "flagged")
  assert.equal(results(body).missing.type, "unavailable")
  assert.equal(results(body).truncated.type, "unavailable")
  assert.match(lines.join("\n"), /1 reviewed; 1 flagged; 2 unavailable/)
  assert.doesNotMatch(lines.join("\n"), /private explanation|printf OK|toolu_sample/)
})

test("a missing verdict is unavailable, not a reviewed action", async (t) => {
  const { lines, logger } = captureLogs()
  const f = await setup(t, () => Response.json(response([])), { logger })
  const text = await (await f.request({ ...proposal(), stream: true }, undefined, { headers })).text()
  assert.match(text, /"type":"unavailable"/)
  assert.match(lines.join("\n"), /0 reviewed; 0 flagged; 1 unavailable/)
  assert.match(lines.join("\n"), /<- complete/)
})

test("valid reasoning content and summaries do not contribute to the verdict text", async (t) => {
  const reasoning = {
    type: "reasoning", content: [{ type: "reasoning_text", text: "Checking the request." }],
    summary: [{ type: "summary_text", text: "Review complete." }],
  }
  const f = await setup(t, () => Response.json({ ...response(), output: [reasoning, answer] }))
  const body = await (await f.request(proposal(), undefined, { headers })).json()
  assert.equal(results(body)[tool.id].outcome, "not_flagged")
})

for (const [label, fields] of [
  ["empty stop reason", { stop_reason: "" }],
  ["embedded error", { error: { type: "api_error" } }],
]) {
  test(`a native generation with an ${label} never reaches review`, async (t) => {
    const { lines, logger } = captureLogs()
    const f = await setup(t, undefined, { logger, generate: () => Response.json({ ...message([tool], "tool_use"), ...fields }) })
    const r = await f.request(proposal(), undefined, { headers })
    assert.equal(r.status, 502)
    assert.equal(f.reviews.length, 0)
    assert.doesNotMatch(await r.text(), /safeguard_results/)
    assert.match(lines.join("\n"), /<- failed/)
    assert.doesNotMatch(lines.join("\n"), /<- complete/)
  })
}

test("streaming never publishes an approval from an incomplete reviewer message", async (t) => {
  const f = await setup(t, () => Response.json({ ...response(), output: [{ ...answer, status: "incomplete" }] }))
  const text = await (await f.request({ ...proposal(), stream: true }, undefined, { headers })).text()
  assert.match(text, /"type":"unavailable"/)
  assert.doesNotMatch(text, /not_flagged/)
  assert.match(text, /event: message_stop/)
})

test("a reviewer HTTP error is unavailable, not a failed generation or an approval", async (t) => {
  const { lines, logger } = captureLogs()
  const f = await setup(t, () => Response.json({ error: "review down" }, { status: 503 }), { logger })
  const r = await f.request(proposal(), undefined, { headers })
  assert.equal(r.status, 200)
  assert.equal(results(await r.json())[tool.id].type, "unavailable")
  assert.match(lines.join("\n"), /0 reviewed; 0 flagged; 1 unavailable/)
  assert.match(lines.join("\n"), /<- complete/)
})

for (const [label, invalid] of [
  ["missing directories", { trusted_directories: undefined }],
  ["empty directories", { trusted_directories: [] }],
  ["unresolved primary directory", { trusted_directories: { primary: { path: "/example", resolved: [] } } }],
  ["missing rules", { rules: undefined }],
  ["missing ask rules", { rules: { allow: [], deny: [] } }],
  ["malformed deny rule", { rules: { allow: [], ask: [], deny: [{ source: "user" }] } }],
]) {
  test(`${label} makes review unavailable without sending a request`, async (t) => {
    const { lines, logger } = captureLogs()
    const f = await setup(t, undefined, { logger })
    const request = proposal()
    Object.assign(request.safeguards[0].classifier_context, invalid)
    const body = await (await f.request(request, undefined, { headers })).json()
    assert.equal(results(body)[tool.id].type, "unavailable")
    assert.equal(f.reviews.length, 0)
    assert.match(lines.join("\n"), /0 reviewed; 0 flagged; 1 unavailable/)
  })
}

test("Claude Code permission objects and resolved directories reach the reviewer intact", async (t) => {
  const f = await setup(t, () => Response.json({ ...response(), output: [{ type: "reasoning", summary: [] }, answer] }))
  const request = proposal()
  const context = request.safeguards[0].classifier_context
  context.trusted_directories = { primary: { path: "/example", resolved: ["/example"] }, additional: [] }
  context.rules = { allow: [], ask: [{ rule: "Read(./file)", source: "user", pattern: "./file" }], deny: [] }
  const body = await (await f.request(request, undefined, { headers })).json()
  assert.equal(results(body)[tool.id].outcome, "not_flagged")
  assert.deepEqual(JSON.parse(f.reviews[0].payload.input[0].content).environment, context)
})

test("an unsupported configured reviewer reports unsupported without model fallback", async (t) => {
  const f = await setup(t, undefined, { config: { safeguardsModel: "missing-model" } })
  const body = await (await f.request(proposal(), undefined, { headers })).json()
  assert.deepEqual(body.safeguard_results, [{ type: "dangerous_tool_use", status: { type: "unsupported" } }])
  assert.equal(f.reviews.length, 0)
})

test("review deadline cancels the upstream and returns unavailable", async (t) => {
  const safeguardsTimeoutMs = 500
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() })
  let cancelled = false
  let stalled = false
  const f = await setup(t, ({ signal }) => new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => {
      cancelled = true
      stalled = signal.reason?.upstreamStalled === true
      reject(signal.reason)
    }, { once: true })
    queueMicrotask(() => t.mock.timers.tick(safeguardsTimeoutMs))
  }), { config: { safeguardsTimeoutMs } })
  const body = await (await f.request(proposal(), undefined, { headers })).json()
  assert.deepEqual(results(body)[tool.id], { type: "unavailable", reason: "timeout" })
  assert.equal(cancelled, true)
  assert.equal(stalled, true)
})

test("a response reader resolving on cancellation cannot supply a late approval", async (t) => {
  const safeguardsTimeoutMs = 500
  t.mock.timers.enable({ apis: ["setTimeout"] })
  let read = false
  const evaluate = createSafeguardsReviewer({
    catalog: { get: async () => [reviewModel] },
    config: { safeguardsModel: reviewModel.id, safeguardsTimeoutMs },
    client: { request: async (path, payload, { signal }) => ({
      response: { ok: true }, dispose() {},
      text: () => new Promise((resolve) => {
        read = true
        signal.addEventListener("abort", () => resolve(JSON.stringify(response())), { once: true })
        queueMicrotask(() => t.mock.timers.tick(safeguardsTimeoutMs))
      }),
    }) },
    logger: { log() {}, warn() {} },
  })
  const [result] = await evaluate({ context: { environment: {} }, tools: [tool], signal: new AbortController().signal })
  assert.equal(read, true)
  assert.deepEqual(result.status.tool_uses[tool.id], { type: "unavailable", reason: "timeout" })
})

test("fragmented SSE delivers review before message_stop without changing tool IDs or usage", async (t) => {
  const f = await setup(t)
  const r = await f.request({ ...proposal(), stream: true }, undefined, { headers })
  const text = await r.text()
  const frames = text.split("\n\n").filter((part) => part.startsWith("event:"))
    .map((part) => JSON.parse(part.split("\ndata: ")[1]))
  const delta = frames.find((entry) => entry.type === "message_delta")
  assert.equal(delta.delta.safeguard_results[0].status.tool_uses[tool.id].outcome, "not_flagged")
  assert.equal(frames.at(-1).type, "message_stop")
  assert.equal(frames.find((entry) => entry.type === "content_block_start").content_block.id, tool.id)
  assert.deepEqual(delta.usage, message().usage)
})

test("a CR-only stream delivers the reviewed delta and final message_stop exactly once", async (t) => {
  const frames = nativeFrames(message([tool], "tool_use")).replaceAll("\n", "\r")
  const f = await setup(t, undefined, { generate: () => streamResponse(frames, { fragments: 5 }) })
  const text = await (await f.request({ ...proposal(), stream: true }, undefined, { headers })).text()
  assert.match(text, /"not_flagged"[\s\S]*event: message_stop/)
  assert.equal(text.match(/event: message_stop/g)?.length, 1)
  assert.doesNotMatch(text, /event: error/)
  assert.equal(f.reviews.length, 1)
})

test("a later stop reason cannot undo a truncated stream or publish two verdicts", async (t) => {
  const truncated = event("message_delta", { type: "message_delta", delta: { stop_reason: "max_tokens" } })
  const frames = nativeFrames(message([tool], "tool_use")).replace("event: message_delta", `${truncated}event: message_delta`)
  const f = await setup(t, undefined, { generate: () => streamResponse(frames) })
  const text = await (await f.request({ ...proposal(), stream: true }, undefined, { headers })).text()
  assert.equal(f.reviews.length, 0)
  assert.doesNotMatch(text, /not_flagged/)
  assert.match(text, /event: error/)
  assert.doesNotMatch(text, /event: message_stop/)
})

test("a repeated stop reason publishes the verdict only once", async (t) => {
  const extra = event("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" } })
  const frames = nativeFrames(message([tool], "tool_use")).replace("event: message_stop", `${extra}event: message_stop`)
  const f = await setup(t, undefined, { generate: () => streamResponse(frames) })
  const text = await (await f.request({ ...proposal(), stream: true }, undefined, { headers })).text()
  assert.equal(text.match(/"safeguard_results"/g)?.length, 1)
  assert.match(text, /not_flagged[\s\S]*event: message_stop/)
})

for (const [label, fields] of [
  ["supply a verdict", { safeguard_results: [{ status: { tool_uses: { [tool.id]: { outcome: "not_flagged" } } } }] }],
  ["clear the gateway verdict", { safeguard_results: null }],
  ["hide an incomplete generation", { incomplete_details: { reason: "max_output_tokens" } }],
]) {
  test(`a repeated upstream delta cannot ${label}`, async (t) => {
    const extra = event("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use", ...fields } })
    const frames = nativeFrames(message([tool], "tool_use")).replace("event: message_stop", `${extra}event: message_stop`)
    const f = await setup(t, undefined, { generate: () => streamResponse(frames) })
    const text = await (await f.request({ ...proposal(), stream: true }, undefined, { headers })).text()
    assert.doesNotMatch(text, /safeguard_results|event: message_stop/)
    assert.match(text, /event: error/)
    assert.equal(f.reviews.length, 0)
  })
}

test("review releases generation admission before requesting a concurrency-one permit", async (t) => {
  const f = await setup(t, undefined, { config: { maxConcurrentRequests: 1, queueTimeoutMs: 100, safeguardsTimeoutMs: 200 } })
  for (const stream of [false, true]) {
    const r = await f.request({ ...proposal(), stream }, undefined, { headers })
    const text = await r.text()
    assert.match(text, /not_flagged/)
    assert.doesNotMatch(text, /unavailable/)
  }
})

test("text-only messages do not spend a reviewer request", async (t) => {
  const f = await setup(t, undefined, { generate: () => Response.json(message()) })
  const body = await (await f.request(proposal(), undefined, { headers })).json()
  assert.deepEqual(results(body), {})
  assert.equal(f.reviews.length, 0)
})

test("token counting does not invoke review", async (t) => {
  const f = await setup(t, undefined, { generate: () => Response.json({ input_tokens: 12 }) })
  const r = await f.request(proposal(), "/v1/messages/count_tokens", { headers })
  assert.deepEqual(await r.json(), { input_tokens: 12 })
  assert.equal(f.reviews.length, 0)
})

test("disabled review preserves generation JSON verbatim even when checks are requested", async (t) => {
  const raw = JSON.stringify(message([tool], "tool_use"), null, 2)
  const f = await setup(t, undefined, { config: { safeguardsModel: "" }, generate: () => new Response(raw) })
  assert.equal(await (await f.request(proposal(), undefined, { headers })).text(), raw)
  assert.equal(f.reviews.length, 0)
})

test("a configured reviewer leaves ordinary requests unchanged when no review beta is present", async (t) => {
  const raw = JSON.stringify(message([tool], "tool_use"), null, 2)
  const f = await setup(t, undefined, { generate: () => new Response(raw) })
  assert.equal(await (await f.request(proposal())).text(), raw)
  assert.equal(f.reviews.length, 0)
})

test("native Messages reviewers receive structured output and no tool definitions", async (t) => {
  const reviewer = { ...models[1], capabilities: { supports: { structured_outputs: true } } }
  const f = await setup(t, () => Response.json(message([{ type: "text", text: JSON.stringify({ verdicts: [
    { id: tool.id, outcome: "not_flagged", explanation: "Routine command." },
  ] }) }])), {
    config: { safeguardsModel: reviewer.id }, catalogModels: [models[0], reviewer],
  })
  const body = await (await f.request(proposal(), undefined, { headers })).json()
  assert.equal(results(body)[tool.id].outcome, "not_flagged")
  assert.equal(f.reviews[0].payload.output_config.format.type, "json_schema")
  assert.equal(f.reviews[0].payload.output_config.effort, undefined)
  assert.equal(f.reviews[0].payload.tools, undefined)
})

test("native review cannot approve an end_turn response carrying an error", async (t) => {
  const reviewer = { ...models[1], capabilities: { supports: { structured_outputs: true } } }
  const reply = message([{ type: "text", text: answer.content[0].text }])
  const f = await setup(t, () => Response.json({ ...reply, error: { type: "api_error" } }), {
    config: { safeguardsModel: reviewer.id }, catalogModels: [models[0], reviewer],
  })
  assert.equal(results(await (await f.request(proposal(), undefined, { headers })).json())[tool.id].type, "unavailable")
})

for (const stream of [false, true]) {
  test(`duplicate generation keys cannot hide truncation in ${stream ? "SSE" : "JSON"}`, async (t) => {
    const reply = message([tool], "tool_use")
    const raw = (stream ? nativeFrames(reply) : JSON.stringify(reply))
      .replace('"stop_reason":"tool_use"', '"stop_reason":"max_tokens","stop_reason":"tool_use"')
    const f = await setup(t, undefined, { generate: () => stream ? streamResponse(raw) : new Response(raw) })
    const r = await f.request({ ...proposal(), stream }, undefined, { headers })
    const text = await r.text()
    assert.equal(f.reviews.length, 0)
    assert.doesNotMatch(text, /safeguard_results/)
    if (stream) assert.match(text, /event: error/)
    else assert.equal(r.status, 502)
  })

  test(`a failed tool block is unavailable in ${stream ? "SSE" : "JSON"}`, async (t) => {
    const reply = message([{ ...tool, status: "failed", error: { type: "api_error" } }], "tool_use")
    const f = await setup(t, undefined, { generate: () => stream ? streamResponse(nativeFrames(reply)) : Response.json(reply) })
    const text = await (await f.request({ ...proposal(), stream }, undefined, { headers })).text()
    assert.equal(f.reviews.length, 0)
    assert.match(text, /"type":"unavailable"/)
  })

  test(`Chat-translated ${stream ? "SSE" : "JSON"} gets the same real review`, async (t) => {
    const f = await setup(t, undefined, { config: { transport: "chat" }, generate: () => {
      const call = { id: tool.id, type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.input) } }
      if (!stream) return Response.json({
        id: "chat_fixture", model: "claude-sonnet-5",
        choices: [{ message: { role: "assistant", content: null, tool_calls: [call] }, finish_reason: "tool_calls" }],
        usage: { prompt_tokens: 9, completion_tokens: 3 },
      })
      return streamResponse(`data: ${JSON.stringify({ id: "chat_fixture", choices: [{
        delta: { tool_calls: [{ ...call, index: 0 }] }, finish_reason: "tool_calls",
      }], usage: { prompt_tokens: 9, completion_tokens: 3 } })}\n\ndata: [DONE]\n\n`, { fragments: 5 })
    } })
    const r = await f.request({ ...proposal(), stream }, undefined, { headers })
    const text = await r.text()
    assert.match(text, /safeguard_results/)
    assert.match(text, /not_flagged/)
    assert.equal(f.reviews.length, 1)
  })

  test(`provider search final client calls are reviewed in ${stream ? "SSE" : "JSON"}`, async (t) => {
    const f = await setup(t, undefined, { config: { webSearchMode: "providers" }, generate: () => streamResponse(nativeFrames(message([tool], "tool_use"))) })
    const r = await f.request({ ...proposal(), stream, tools: [
      { type: "web_search_20250305", name: "web_search", max_uses: 1 },
      { name: "Bash", input_schema: { type: "object" } },
    ] }, undefined, { headers })
    assert.equal(r.status, 200)
    const text = await r.text()
    assert.match(text, /safeguard_results/)
    assert.match(text, /not_flagged/)
    assert.equal(f.reviews.length, 1)
  })

  test(`truncated final tool never reaches the reviewer in ${stream ? "SSE" : "JSON"}`, async (t) => {
    const result = message([tool], "max_tokens")
    const f = await setup(t, undefined, { generate: () => stream ? streamResponse(nativeFrames(result)) : Response.json(result) })
    const text = await (await f.request({ ...proposal(), stream }, undefined, { headers })).text()
    assert.match(text, /"type":"unavailable","reason":"truncated"/)
    assert.equal(f.reviews.length, 0)
  })
}

test("stream heartbeats continue while the reviewer runs", async (t) => {
  const f = await setup(t, async () => {
    await new Promise((resolve) => setTimeout(resolve, 70))
    return Response.json(response())
  }, { config: { heartbeatMs: 10 } })
  const text = await (await f.request({ ...proposal(), stream: true }, undefined, { headers })).text()
  const ping = text.indexOf("event: ping")
  const verdict = text.indexOf('"safeguard_results"')
  assert.ok(ping >= 0 && ping < verdict, text)
})

test("client disconnect cancels a pending reviewer", async (t) => {
  let entered
  let cancelled
  const started = new Promise((resolve) => { entered = resolve })
  const ended = new Promise((resolve) => { cancelled = resolve })
  const f = await setup(t, ({ signal }) => new Promise((resolve, reject) => {
    entered()
    signal.addEventListener("abort", () => { cancelled(); reject(signal.reason) }, { once: true })
  }))
  const controller = new AbortController()
  const r = await f.request({ ...proposal(), stream: true }, undefined, { headers, signal: controller.signal })
  const body = r.text().catch(() => {})
  await started
  controller.abort()
  await Promise.race([ended, new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Reviewer did not cancel")), 1000)
    ended.finally(() => clearTimeout(timer))
  })])
  await body
})

for (const stream of [false, true]) {
  test(`ambiguous truncated Chat ${stream ? "streamed tools" : "split choices"} cannot approve a non-final tool`, async (t) => {
    const f = await setup(t, undefined, { config: { transport: "chat" }, generate: () => {
      const call = { id: tool.id, type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.input) } }
      if (!stream) return Response.json({
        id: "split_fixture", choices: [
          { message: { role: "assistant", content: null, tool_calls: [call] }, finish_reason: "length" },
          { message: { role: "assistant", content: "Later text." }, finish_reason: "tool_calls" },
        ], usage: { prompt_tokens: 9, completion_tokens: 3 },
      })
      const tool_calls = [{ ...call, index: 0 }, { ...call, id: "toolu_second", index: 1 }]
      return streamResponse(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls }, finish_reason: "length" }],
        usage: { prompt_tokens: 9, completion_tokens: 3 } })}\n\ndata: [DONE]\n\n`)
    } })
    const text = await (await f.request({ ...proposal(), stream }, undefined, { headers })).text()
    assert.match(text, /"type":"unavailable","reason":"truncated"/)
    assert.doesNotMatch(text, /"type":"evaluated"/)
    assert.equal(f.reviews.length, 0)
  })
}
