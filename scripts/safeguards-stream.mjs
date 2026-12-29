import { ProxyError } from "./runtime.mjs"
import { SSEDecoder, parseSSEData } from "./sse.mjs"

const maxInputChars = 64000
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value) && !JSON.isRawJSON(value)
const validStopReason = (reason) => typeof reason === "string" && reason.trim().length > 0
const truncated = (reason) => ["max_tokens", "model_context_window_exceeded"].includes(reason)
const readTool = (block) => block?.type === "tool_use" && typeof block.id === "string" && block.id
  ? { id: block.id, name: block.name, input: typeof block.name === "string" && block.name && record(block.input) ? block.input : null } : null

// Re-encoding an argument for review must not round it or turn an overflow into null.
function preserveNumber(key, value, context) {
  return typeof value === "number" && String(value) !== context.source ? JSON.rawJSON(context.source) : value
}

// Only review-enabled requests use this observer. Terminal frames wait until
// generation has released its admission permit, so concurrency=1 cannot deadlock.
export function createSafeguardsSession({ evaluate, context, token, signal, config, ambiguousCutoff = false }) {
  let json
  let writer
  let observe
  let stopDelta
  let latestIndex
  let failed = false
  let complete = false
  let queuedBytes = 0
  const blocks = new Map()
  const terminal = []
  const decoder = new SSEDecoder({ maxEventBytes: config.maxEventBytes })
  const review = (tools) => evaluate({ context, tools, token, signal })
  return {
    inputReviver: preserveNumber,
    deferJson(body, status, headers) { json = { body, status, headers } },
    wrap(base) {
      writer = base
      observe = async (frame) => {
        if (frame.data === null) {
          if (!terminal.length) await base.write(frame.raw)
          return
        }
        const data = parseSSEData(frame, preserveNumber)
        if (data.safeguard_results != null || data.message?.safeguard_results != null || data.delta?.safeguard_results != null) {
          throw new ProxyError(502, "Unexpected upstream safeguards results during review")
        }
        if (data.type === "error") {
          failed = true
          terminal.length = 0
          await base.write(frame.raw)
          return
        }
        if (data.error != null || data.message?.error != null || data.delta?.error != null) {
          throw new ProxyError(502, "Upstream generation failed during review")
        }
        if (data.type === "content_block_start") {
          latestIndex = data.index
          const tool = readTool(data.content_block)
          if (tool) {
            if (blocks.has(data.index)) throw new ProxyError(502, "Duplicate tool block during review")
            if (tool.input && JSON.stringify(tool.input).length > maxInputChars) tool.input = null
            blocks.set(data.index, { tool, fragments: "", stopped: false })
          }
        }
        const block = blocks.get(data.index)
        if (data.type === "content_block_delta" && block && data.delta?.type === "input_json_delta") {
          const fragment = data.delta.partial_json
          if (block.stopped || typeof fragment !== "string" || block.fragments.length + fragment.length > maxInputChars) {
            block.tool.input = null
            block.fragments = ""
          } else if (block.tool.input !== null) block.fragments += fragment
        }
        if (data.type === "content_block_stop" && block) block.stopped = true
        if (data.type === "message_delta" && data.delta?.stop_reason != null) {
          if (!validStopReason(data.delta.stop_reason) || (stopDelta && stopDelta.stop_reason !== data.delta.stop_reason)) {
            throw new ProxyError(502, "Invalid or conflicting stop reasons during review")
          }
          stopDelta ??= data.delta
        }
        if (data.type === "message_stop") complete = true
        if (terminal.length || ["message_delta", "message_stop"].includes(data.type)) {
          queuedBytes += Buffer.byteLength(frame.raw)
          if (queuedBytes > config.maxResponseBytes) throw new ProxyError(502, "Safeguards terminal response exceeds the size limit")
          terminal.push({ frame, data })
        } else await base.write(frame.raw)
      }
      return {
        get failure() { return base.failure },
        write: async (raw) => { for (const frame of decoder.push(new TextEncoder().encode(raw))) await observe(frame) },
        event(type, data = { type }) { return this.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`) },
        stopPings: () => base.stopPings(),
        close: () => base.close(),
      }
    },
    async finish() {
      if (json) {
        const { body } = json
        if (!validStopReason(body.stop_reason) || body.error != null || body.incomplete_details != null) {
          throw new ProxyError(502, "Incomplete upstream generation during review")
        }
        const content = Array.isArray(body.content) ? body.content : []
        const tools = content.flatMap((block, index) => {
          const tool = readTool(block)
          if (!tool) return []
          if (truncated(body.stop_reason) && (ambiguousCutoff || index === content.length - 1)) tool.input = null
          return [tool]
        })
        return { ...json, body: { ...body, safeguard_results: await review(tools) } }
      }
      if (!writer) return null
      // A trailing CR is held until the decoder knows whether an LF follows.
      for (const frame of decoder.finish()) await observe(frame)
      if (failed) return null
      if (!complete) throw new ProxyError(502, "Review stream ended without message_stop")
      if (!stopDelta) throw new ProxyError(502, "Review stream ended without a stop reason")
      const tools = [...blocks].map(([index, block]) => {
        const tool = { ...block.tool }
        if (!block.stopped || (truncated(stopDelta.stop_reason) && (ambiguousCutoff || index === latestIndex))) tool.input = null
        else if (tool.input !== null && block.fragments) {
          try { tool.input = JSON.parse(block.fragments, preserveNumber) } catch { tool.input = null }
          if (!record(tool.input)) tool.input = null
        }
        return tool
      })
      const safeguard_results = await review(tools)
      for (const { frame, data } of terminal) {
        if (data.delta === stopDelta) {
          await writer.event(frame.event || data.type, { ...data, delta: { ...data.delta, safeguard_results } })
        } else await writer.write(frame.raw)
      }
      return null
    },
  }
}
