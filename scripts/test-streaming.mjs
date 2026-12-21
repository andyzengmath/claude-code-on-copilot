import assert from "node:assert/strict"
import test from "node:test"
import { createStreamTranslator, translateContentPart, translateMessages } from "./chat.mjs"
import { SSEDecoder } from "./sse.mjs"

function sink() {
  const events = []
  return {
    events,
    write(frame) {
      const match = /^event: (.+)\ndata: ([\s\S]+)\n\n$/.exec(frame)
      assert.ok(match, "translator must emit complete SSE frames")
      events.push({ event: match[1], data: JSON.parse(match[2]) })
      return true
    },
  }
}

const chunk = (delta, finish = null) => ({ choices: [{ delta, finish_reason: finish }] })

const encoder = new TextEncoder()
function decodeSSE(chunks, options) {
  const decoder = new SSEDecoder(options)
  const frames = chunks.flatMap((part) => decoder.push(typeof part === "string" ? encoder.encode(part) : part))
  return [...frames, ...decoder.finish()]
}

// Seeded pseudo-random numbers (mulberry32), so a failing case reproduces.
function random(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let value = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

// The frames of a whole stream, read in one piece as the SSE format defines them.
function parseWhole(text) {
  const frames = []
  let event = ""
  let data = []
  let raw = ""
  const parts = text.split(/(\r\n|\r|\n)/)
  for (let index = 0; index < parts.length; index += 2) {
    const line = parts[index]
    const lineBreak = parts[index + 1] ?? ""
    raw += line + lineBreak
    if (line === "" && lineBreak) {
      frames.push({ event, data: data.length ? data.join("\n") : null, raw })
      event = ""
      data = []
      raw = ""
    } else if (line && !line.startsWith(":")) {
      const colon = line.indexOf(":")
      const name = colon < 0 ? line : line.slice(0, colon)
      const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "")
      if (name === "event") event = value
      else if (name === "data") data.push(value)
    }
  }
  if (raw) frames.push({ event, data: data.length ? data.join("\n") : null, raw, unterminated: true })
  return frames
}

test("SSE decoding does not depend on where the upstream splits its chunks", () => {
  const next = random(20261221)
  const pick = (items) => items[Math.floor(next() * items.length)]
  const pieces = ["data: ", "data:", "data", "event: ", "event:x", ": comment", "id: 7", "x", "é", "☺", "😀", "a:b", " ",
    '{"text":"☺"}', "\n", "\r\n", "\r", "\n\n", "\r\n\r\n", "\r\r"]
  for (let stream = 0; stream < 400; stream++) {
    let text = ""
    for (let count = Math.floor(next() * 40); count > 0; count--) text += pick(pieces)
    const expected = parseWhole(text)
    // Every byte of the stream is relayed in exactly one frame.
    assert.equal(expected.map((frame) => frame.raw).join(""), text)
    const bytes = encoder.encode(text)
    for (let chunking = 0; chunking < 30; chunking++) {
      const chunks = []
      // Some chunks are empty, and many end inside a CRLF or a UTF-8 sequence.
      for (let offset = 0, size = 0; offset < bytes.length; offset += size) {
        size = Math.floor(next() * (next() < 0.8 ? 8 : 64))
        chunks.push(bytes.subarray(offset, offset + size))
      }
      assert.deepEqual(decodeSSE(chunks), expected)
    }
  }
})

test("a CRLF split between chunks is one line break, and a CR alone is one too", () => {
  assert.deepEqual(decodeSSE(["data: a\r", "\ndata: b\r\n\r", "\n"]), [{ event: "", data: "a\nb", raw: "data: a\r\ndata: b\r\n\r\n" }])
  assert.deepEqual(decodeSSE(["data: a\r", "", "\n\n"]), [{ event: "", data: "a", raw: "data: a\r\n\n" }])
  assert.deepEqual(decodeSSE(["data: a\r", "data: b\r", "\r"]), [{ event: "", data: "a\nb", raw: "data: a\rdata: b\r\r" }])
  assert.deepEqual(decodeSSE(["data: a\r"]), [{ event: "", data: "a", raw: "data: a\r", unterminated: true }])
})

test("the SSE event size limit counts UTF-8 bytes across lines and chunks", () => {
  // Exactly the 20-byte limit: "data: " (6 bytes), four 3-byte smileys, LF, LF.
  const event = [...encoder.encode("data: ☺☺☺☺\n\n")].map((byte) => new Uint8Array([byte]))
  const decoder = new SSEDecoder({ maxEventBytes: 20 })
  for (let round = 0; round < 2; round++) {
    assert.deepEqual(event.flatMap((byte) => decoder.push(byte)).map((frame) => frame.data), ["☺☺☺☺"])
  }
  assert.throws(() => decodeSSE(["data: ☺☺☺☺", "x\n", "\n"], { maxEventBytes: 20 }), (error) => error.status === 502)
  // A CR held at the end of a chunk, until the next chunk shows whether LF
  // follows, counts too: 20 bytes of line and the CR.
  assert.throws(() => new SSEDecoder({ maxEventBytes: 20 }).push(encoder.encode("data: ☺☺☺☺xy\r")), (error) => error.status === 502)
})

// Rescanning or recounting the pending text for every chunk took minutes for
// these events; reading each byte once takes well under a second.
test("a large SSE event decodes in time linear in its size", () => {
  const budgetMs = 10000
  for (const [start, part, count, end, dataLength] of [
    ["data: ", "x".repeat(1024), 8000, "\n\n", 8000 * 1024],
    ["", `data: ${"y".repeat(70)}\n`.repeat(200), 500, "\n", 100000 * 71 - 1],
  ]) {
    const decoder = new SSEDecoder()
    const bytes = encoder.encode(part)
    const started = performance.now()
    decoder.push(encoder.encode(start))
    for (let index = 0; index < count; index++) {
      decoder.push(bytes)
      if (performance.now() - started > budgetMs) assert.fail(`decoding ${index} chunks took more than ${budgetMs} ms`)
    }
    const frames = decoder.push(encoder.encode(end))
    assert.equal(frames.length, 1)
    assert.equal(frames[0].data.length, dataLength)
  }
})

test("parallel argument fragments are routed by the provider tool index", () => {
  const res = sink()
  const translator = createStreamTranslator("claude-opus-5", res)
  translator.processChunk(chunk({ tool_calls: [{ index: 0, id: "call_a", function: { name: "read_file", arguments: "" } }] }))
  translator.processChunk(chunk({ tool_calls: [{ index: 1, id: "call_b", function: { name: "write_file", arguments: "" } }] }))
  translator.processChunk(chunk({ tool_calls: [{ index: 0, function: { arguments: '{"path":"a.txt"}' } }] }))
  translator.processChunk(chunk({ tool_calls: [{ index: 1, function: { arguments: '{"path":"b.txt"}' } }] }))
  translator.processChunk(chunk({}, "tool_calls"))
  translator.processChunk("[DONE]")
  const starts = res.events.filter((event) => event.event === "content_block_start")
  assert.equal(starts.length, 2)
  const blockA = starts.find((event) => event.data.content_block.id === "call_a").data.index
  const blockB = starts.find((event) => event.data.content_block.id === "call_b").data.index
  assert.notEqual(blockA, blockB)
  const deltas = res.events.filter((event) => event.data.delta?.type === "input_json_delta")
  assert.equal(deltas.find((event) => event.data.delta.partial_json.includes("a.txt")).data.index, blockA)
  assert.equal(deltas.find((event) => event.data.delta.partial_json.includes("b.txt")).data.index, blockB)
})

test("a first tool delta carrying both id and argument bytes loses neither", () => {
  const res = sink()
  const translator = createStreamTranslator("claude-opus-5", res)
  translator.processChunk(chunk({ tool_calls: [{ index: 0, id: "call_c", function: { name: "grep", arguments: '{"q":' } }] }))
  translator.processChunk(chunk({ tool_calls: [{ index: 0, function: { arguments: '"needle"}' } }] }))
  const json = res.events.filter((event) => event.data.delta?.type === "input_json_delta").map((event) => event.data.delta.partial_json).join("")
  assert.equal(json, '{"q":"needle"}')
})

test("text then tools use distinct indices and close each block once", () => {
  const res = sink()
  const translator = createStreamTranslator("claude-opus-5", res)
  translator.processChunk(chunk({ content: "thinking out loud" }))
  translator.processChunk(chunk({ tool_calls: [{ index: 0, id: "call_d", function: { name: "ls", arguments: "{}" } }] }))
  translator.processChunk(chunk({}, "tool_calls"))
  translator.processChunk("[DONE]")
  assert.deepEqual(res.events.filter((event) => event.event === "content_block_start").map((event) => event.data.index), [0, 1])
  assert.deepEqual(res.events.filter((event) => event.event === "content_block_stop").map((event) => event.data.index), [0, 1])
  assert.equal(res.events.find((event) => event.event === "message_delta").data.delta.stop_reason, "tool_use")
})

test("a completed stream emits exactly one terminator despite repeated EOF markers", () => {
  const res = sink()
  const translator = createStreamTranslator("claude-opus-5", res)
  translator.processChunk(chunk({ content: "hi" }))
  translator.processChunk(chunk({}, "stop"))
  translator.processChunk("[DONE]")
  translator.processChunk(null)
  translator.processChunk("[DONE]")
  assert.equal(res.events.filter((event) => event.event === "message_stop").length, 1)
  assert.equal(res.events.filter((event) => event.event === "message_delta").length, 1)
})

test("chat image translation preserves valid sources and rejects incomplete sources", () => {
  assert.equal(translateContentPart({ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }).image_url.url, "data:image/png;base64,AAAA")
  assert.equal(translateContentPart({ type: "image", source: { type: "url", url: "https://example.com/cat.png" } }).image_url.url, "https://example.com/cat.png")
  assert.throws(() => translateContentPart({ type: "image", source: { type: "base64" } }), /image|source|base64/i)
})

test("images from tool results move to user content rather than raw base64 prompt text", () => {
  const translated = translateMessages([{
    role: "user",
    content: [{
      type: "tool_result", tool_use_id: "toolu_1",
      content: [
        { type: "text", text: "here is the screenshot" },
        { type: "image", source: { type: "base64", media_type: "image/png", data: "SCREENSHOT" } },
      ],
    }],
  }])
  const tool = translated.find((message) => message.role === "tool")
  const user = translated.find((message) => message.role === "user")
  assert.equal(tool.tool_call_id, "toolu_1")
  assert.equal(typeof tool.content, "string")
  assert.ok(tool.content.includes("here is the screenshot"))
  assert.equal(tool.content.includes("SCREENSHOT"), false)
  assert.equal(user.content.find((part) => part.type === "image_url").image_url.url, "data:image/png;base64,SCREENSHOT")
  const textOnly = translateMessages([{ role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: "just text" }] }])
  assert.equal(textOnly.some((message) => message.role === "user"), false)
  assert.equal(textOnly.find((message) => message.role === "tool").content, "just text")
})
