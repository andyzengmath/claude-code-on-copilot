#!/usr/bin/env node
import { AsyncLocalStorage } from "node:async_hooks"
import { timingSafeEqual, createHash, createHmac, randomInt } from "node:crypto"
import { once } from "node:events"
import { readFile } from "node:fs/promises"
import { createServer } from "node:http"
import { createServer as createTcpServer } from "node:net"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { authFilePath, getProxyKey, readAuthCredential, readAuthToken, tokenForHost } from "./credentials.mjs"
import { githubEndpoints } from "./github-host.mjs"
import { misspelledSettings, readConfig } from "./config.mjs"
import { BUILD, VERSION } from "./version.mjs"
import { adaptToModel, claudeApiId, createModelCatalog, isRoutable, withoutSafeguards } from "./models.mjs"
import { buildChatRequest, createStreamTranslator, translateResponseToAnthropic } from "./chat.mjs"
import { abortError, createUpstreamConnections, ProxyError } from "./runtime.mjs"
import { consumeSSE, createSSEWriter, NativeMessageState, parseSSEData, validateNativeContentBlock } from "./sse.mjs"
import { createSearchProvider } from "./search-providers.mjs"
import { createWebSearchService, extractWebSearchConfig, prepareSearchRequest, runWebSearch } from "./search.mjs"
import { createHostedSearch, emitHostedMessage, hostedSearchIneligibility } from "./hosted-search.mjs"
import { createUpstreamClient, errorEnvelope, errorType, responseHeaders, upstreamError } from "./upstream.mjs"
import { captureSafeguards, createSafeguardsReviewer } from "./safeguards.mjs"
import { createSafeguardsSession } from "./safeguards-stream.mjs"

export { createStreamTranslator, translateMessages, translateContentPart } from "./chat.mjs"
export { mapModel } from "./models.mjs"
export { readConfig } from "./config.mjs"
export { createAdmissionGate, createSharedTasks, writeResponse, parseRetryAfterMs } from "./runtime.mjs"
export { SSEDecoder } from "./sse.mjs"
export { runWebSearch, createWebSearchService, extractWebSearchConfig, restoreSearchHistory } from "./search.mjs"

function authorized(req, key) {
  const matches = (candidate) => {
    if (typeof candidate !== "string") return false
    const value = Buffer.from(candidate)
    return value.length === key.length && timingSafeEqual(value, key)
  }
  return matches(req.headers["x-api-key"]) || matches(req.headers.authorization?.replace(/^Bearer /i, ""))
}

function jsonResponse(res, status, body, headers = {}) {
  res.writeHead(status, { ...headers, "content-type": "application/json" })
  res.end(JSON.stringify(body))
}

// Claude Code takes a 401 to mean its API key, and only the local key should
// get one. Copilot rejecting the saved GitHub sign-in needs a new sign-in, so
// it is a 502 that says so, and retrying helps neither.
function signInRejected(error, signInCommand) {
  return new ProxyError(502, `Copilot rejected the saved GitHub sign-in (HTTP 401). Run ${signInCommand} to sign in again.`,
    "api_error", { ...error.headers, "x-should-retry": "false" })
}

// Client-chosen names in logs: escaped, truncated and limited in number.
function fieldList(names) {
  const shown = names.slice(0, 5).map((name) => JSON.stringify(name.slice(0, 64))).join(", ")
  return names.length > 5 ? `${shown} and ${names.length - 5} more` : shown
}

// Values from Copilot are logged only when they look like identifiers.
const identifier = (value, pattern = /^[A-Za-z0-9._:-]{1,80}$/) => typeof value === "string" && pattern.test(value) ? value : undefined
const errorTypeName = (value) => identifier(value, /^[a-z_]{1,40}$/)
// The proxy's own messages can include a model name, from the request or the catalog.
const printable = (text) => String(text).replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, " ").slice(0, 300)

// A line written while a request runs names the request: after a leading
// label, as in "  search (#id): providers …", or else at the end, so that
// quoted log text stays intact.
function withRequestId(line, id) {
  const label = /^(\s*[^\s:;()](?:[^:;()]|\([^()]*\))*): /.exec(line)
  return label ? `${label[1]} (#${id}): ${line.slice(label[0].length)}` : `${line} (#${id})`
}

// An error built from Copilot's error response, whose text is never logged.
function copilotError(error) {
  error.origin = "copilot"
  return error
}

// Where a failure comes from: Copilot's own error response, the model catalog
// (including policy), the client's request, or the proxy. Errors built from
// Copilot's responses are marked; one that keeps Copilot's envelope counts too.
function failureOrigin(ctx, error) {
  if (error?.origin === "copilot" || error?.envelope) return "copilot"
  if (ctx.catalogFailed) return "catalog"
  return error?.status >= 400 && error.status < 500 && error.status !== 429 ? "client" : "proxy"
}

// The first stack frames, without directories, which can name the user. The
// stack starts with the message, whose lines could look like frames.
function stackFrames(error) {
  const lines = typeof error?.stack === "string" ? error.stack.split("\n").slice(String(error.message).split("\n").length) : []
  const frames = lines.filter((line) => /^\s+at /.test(line)).slice(0, 3)
    .map((line) => printable(line.trim().slice(3).replace(/[^\s()]*[\\/]/g, "")))
  return frames.length ? ` at ${frames.join(", ")}` : ""
}

// Copilot's request ID, from a response header or an error body.
function copilotRequestId(header, body) {
  return [header("request-id"), header("x-request-id"), header("x-github-request-id"), body?.request_id]
    .map((value) => identifier(value)).find(Boolean)
}

// A failure's cause for the log. Copilot's message can quote the prompt, so
// only its status, error type, code and request ID are logged. An unexpected
// exception's message can quote its input, so only its name and frames are.
function failureCause(error, origin) {
  const status = Number.isInteger(error?.status) ? error.status : 500
  const type = errorTypeName(error?.type) ?? errorType(status)
  if (origin === "copilot") {
    const headers = error.headers ?? {}
    const requestId = copilotRequestId((name) => headers[name], error.envelope)
    const code = identifier(error.envelope?.error?.code)
    const details = [code && `code ${code}`, requestId && `request-id ${requestId}`].filter(Boolean)
    return `${status} ${type} from Copilot${details.length ? ` (${details.join(", ")})` : ""}`
  }
  if (!Number.isInteger(error?.status)) return `500 ${identifier(error?.name, /^[A-Za-z_$][\w$]{0,40}$/) ?? "Error"} in the proxy${stackFrames(error)}`
  const source = { catalog: "the model catalog", client: "the client's request" }[origin] ?? "the proxy"
  return `${status} ${type} from ${source}: ${printable(error.message)}`
}

function readRequestBody(req, { signal, maxBytes, timeoutMs }) {
  signal.throwIfAborted()
  if (Number(req.headers["content-length"]) > maxBytes) {
    throw new ProxyError(413, "Request body exceeds the configured byte limit", "request_too_large")
  }
  return new Promise((resolveBody, reject) => {
    const chunks = []
    let bytes = 0
    let timer
    const cleanup = () => {
      clearTimeout(timer)
      req.removeListener("data", onData)
      req.removeListener("end", onEnd)
      req.removeListener("error", onError)
      signal.removeEventListener("abort", onAbort)
    }
    const fail = (error) => { cleanup(); req.pause(); reject(error) }
    const resetTimeout = () => {
      clearTimeout(timer)
      timer = setTimeout(() => fail(new ProxyError(408, "Request body upload timed out", "invalid_request_error")), timeoutMs)
    }
    const onData = (chunk) => {
      bytes += chunk.length
      if (bytes > maxBytes) { fail(new ProxyError(413, "Request body exceeds the configured byte limit", "request_too_large")); return }
      chunks.push(chunk)
      resetTimeout()
    }
    const onEnd = () => {
      cleanup()
      try {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))
        resolveBody({ body: JSON.parse(text), bytes })
      } catch {
        reject(new ProxyError(400, "Request body must contain valid UTF-8 JSON", "invalid_request_error"))
      }
    }
    const onError = (error) => fail(error)
    const onAbort = () => fail(signal.reason)
    req.on("data", onData)
    req.once("end", onEnd)
    req.once("error", onError)
    signal.addEventListener("abort", onAbort, { once: true })
    resetTimeout()
  })
}

function validateRequest(body, countTokens) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ProxyError(400, "Messages request must be a JSON object", "invalid_request_error")
  }
  // The model name is logged, so no control characters (terminal escapes).
  if (typeof body.model !== "string" || !body.model.trim() || body.model.length > 200 || /[\x00-\x1f\x7f-\x9f]/.test(body.model)) {
    throw new ProxyError(400, "A valid model identifier is required", "invalid_request_error")
  }
  if (!Array.isArray(body.messages) || body.messages.some((message) => !message || typeof message !== "object" || !["user", "assistant", "system"].includes(message.role))) {
    throw new ProxyError(400, "messages must be an array of message objects with valid roles", "invalid_request_error")
  }
  if ((!countTokens || body.max_tokens !== undefined) && (!Number.isSafeInteger(body.max_tokens) || body.max_tokens < 0)) {
    throw new ProxyError(400, "max_tokens must be a nonnegative integer", "invalid_request_error")
  }
  if (body.stream !== undefined && typeof body.stream !== "boolean") {
    throw new ProxyError(400, "stream must be a boolean", "invalid_request_error")
  }
  if (body.tools !== undefined && (!Array.isArray(body.tools) || body.tools.some((tool) => !tool || typeof tool !== "object" || Array.isArray(tool)))) {
    throw new ProxyError(400, "tools must be an array of tool objects", "invalid_request_error")
  }
}

function beginStream(res, upstreamHeaders = {}) {
  res.writeHead(200, {
    ...upstreamHeaders,
    "content-type": "text/event-stream",
    "cache-control": "no-cache, no-transform",
    "x-accel-buffering": "no",
  })
  res.flushHeaders()
}

// The HTTP status each Anthropic error type stands for. An authentication_error
// in the stream is left out: Copilot accepted the sign-in when it answered 200,
// and the client would take a 401 to mean that it did not.
const errorStatus = {
  invalid_request_error: 400, permission_error: 403, not_found_error: 404,
  request_too_large: 413, rate_limit_error: 429, api_error: 500, overloaded_error: 529,
}

async function nativeMessage(upstream, onEvent, config, parseInput) {
  if (!upstream.response.headers.get("content-type")?.includes("text/event-stream")) {
    throw new ProxyError(502, "Copilot returned a non-SSE payload for a streaming request")
  }
  const state = new NativeMessageState({ collect: true, parseInput })
  const terminal = await consumeSSE(upstream, async (frame) => {
    if (frame.data === null) return false
    const data = parseSSEData(frame, parseInput)
    const done = state.accept(data, frame.event)
    if (data.type?.startsWith("content_block_") && onEvent) await onEvent(data)
    return done
  }, config.maxEventBytes)
  if (state.error) {
    // A client that is not streaming has been sent nothing yet, so it gets
    // the status of the error's type, or 502 for a type not listed. A
    // streaming client gets the error in its stream.
    const type = state.error.error?.type
    const status = Object.hasOwn(errorStatus, type) ? errorStatus[type] : 502
    const error = new ProxyError(status, state.error.error?.message ?? "Copilot stream failed", type ?? "api_error")
    error.envelope = state.error.type === "error" ? state.error : undefined
    error.origin = "copilot"
    throw error
  }
  if (!terminal || !state.completed) throw new ProxyError(502, "Copilot stream ended before a complete message_stop")
  return state.message
}

function repairSignIn(signInCommand) {
  return `Set COPILOT_GH_HOST to the intended GitHub host and run ${signInCommand} --switch.`
}

/**
 * Pass githubHost for an enterprise sign-in. Providers return a readAuthCredential()
 * result or, for GitHub.com only, a string. Only an explicit token allows a custom origin.
 */
export function createProxyServer({
  token, tokenProvider, proxyKey, fetchImpl: upstreamFetch = globalThis.fetch, searchProvider,
  config: overrides = {}, logger: output = console, upstreamBaseUrl, githubHost,
  signal: shutdownSignal, signInCommand = "node scripts/auth.mjs",
} = {}) {
  if (typeof proxyKey !== "string" || !proxyKey) throw new TypeError("A local proxy API key is required")
  const key = Buffer.from(proxyKey)
  const config = readConfig({}, overrides)
  const endpoints = githubEndpoints(githubHost)
  const baseUrl = (upstreamBaseUrl ?? endpoints.copilot).replace(/\/$/, "")
  const provider = tokenProvider ?? (token ? undefined : readAuthCredential)
  // Only the built-in readers can prove which file they read.
  const readsAuthFile = provider === readAuthCredential || provider === readAuthToken
  const matchesHost = new URL(baseUrl).origin === endpoints.copilot
  if (provider && !matchesHost) {
    throw new TypeError("The upstream origin must match the GitHub host unless an explicit token is supplied.")
  }
  const shutdown = new AbortController()
  const lifecycle = shutdownSignal ? AbortSignal.any([shutdownSignal, shutdown.signal]) : shutdown.signal
  // Every line logged while a request runs carries its ID, including the
  // lines of the components below. The lines that name the request
  // themselves (request, failure, outcome) write to `output` directly.
  const requestIds = new AsyncLocalStorage()
  const logger = Object.fromEntries(["log", "warn", "error"].map((level) => [level, (line, ...rest) => {
    const id = requestIds.getStore()
    output[level](id && typeof line === "string" ? withRequestId(line, id) : line, ...rest)
  }]))
  const connections = createUpstreamConnections(upstreamFetch, { logger })
  const fetchImpl = connections.fetch
  const catalog = createModelCatalog({ fetchImpl, baseUrl, config, logger })
  const copilot = createUpstreamClient({ fetchImpl, baseUrl, config, logger })
  const reviewClient = createUpstreamClient({
    fetchImpl, baseUrl, logger, gate: copilot.gate, cooldown: false,
    config: { ...config, maxRetries: 0, maxResponseBytes: Math.min(config.maxResponseBytes, 1024 * 1024),
      requestTimeoutMs: Math.min(config.requestTimeoutMs, config.safeguardsTimeoutMs),
      nonStreamingTimeoutMs: Math.min(config.nonStreamingTimeoutMs, config.safeguardsTimeoutMs) },
  })
  const evaluateSafeguards = createSafeguardsReviewer({ catalog, client: reviewClient, config, logger })
  // Hosted search makes one attempt with the search deadline, since provider
  // search is the fallback. It shares the admission gate, so the configured
  // concurrency and spacing limits cover all Copilot requests, but its
  // Retry-After pauses only hosted search, never the gate Claude requests use.
  const searchDeadline = Math.min(config.requestTimeoutMs, config.searchTimeoutMs)
  const hostedClient = createUpstreamClient({
    fetchImpl, baseUrl, logger, gate: copilot.gate, cooldown: false,
    config: { ...config, maxRetries: 0, requestTimeoutMs: searchDeadline, nonStreamingTimeoutMs: searchDeadline },
  })
  const search = createWebSearchService({
    provider: searchProvider ?? createSearchProvider({ fetchImpl, config, logger, githubMcpUrl: `${baseUrl}/mcp/` }), config, logger,
  })
  const warned = new Set()
  const warnOnce = (message) => {
    if (warned.has(message)) return
    if (warned.size < 256) warned.add(message)
    logger.warn(message)
  }
  const hostedSearch = createHostedSearch({ catalog, client: hostedClient, config, logger, warnOnce })

  // The saved sign-in is read for each request, so it can have gone missing
  // or become unreadable since startup. Log only the error code, never the file.
  async function getToken() {
    try {
      if (!provider) return token
      const credential = readsAuthFile ? await readAuthCredential() : await provider()
      return tokenForHost(typeof credential === "string" ? { accessToken: credential } : credential, endpoints.host)
    } catch (error) {
      const code = typeof error?.code === "string" ? error.code : error?.name ?? "error"
      let message
      if (code === "ERR_CREDENTIAL_HOST") {
        message = githubHost === undefined && readsAuthFile
          ? "The saved sign-in is for an enterprise. Pass its githubHost to createProxyServer."
          : "The saved GitHub sign-in host changed. Restart the proxy to use the new host."
        logger.error(`${code}: ${message}`)
      } else if (code === "ERR_CREDENTIAL_FORMAT") {
        message = `The saved GitHub sign-in is invalid. ${repairSignIn(signInCommand)}`
        logger.error(`${code}: ${message}`)
      } else {
        message = `The proxy cannot read the saved GitHub sign-in. Run ${signInCommand} to sign in again.`
        logger.error(`Cannot read the saved GitHub sign-in: ${code}; run ${signInCommand}`)
      }
      const failure = new ProxyError(503, message,
        "api_error", { "x-should-retry": "false" })
      failure.logged = true
      throw failure
    }
  }

  // Start an SSE response; handle() closes its writer.
  function startStream(ctx, headers) {
    beginStream(ctx.res, headers)
    ctx.writer = createSSEWriter(ctx.res, {
      signal: ctx.signal, timeoutMs: config.clientDrainTimeoutMs, heartbeatMs: config.heartbeatMs,
      maxQueuedBytes: config.maxResponseBytes,
      onError: (error) => { ctx.controller.abort(error); ctx.res.destroy() },
    })
    ctx.writer.startPings()
    if (ctx.review) ctx.writer = ctx.review.wrap(ctx.writer)
  }

  function messageResponse(ctx, status, body, headers = {}) {
    if (ctx.review) ctx.review.deferJson(body, status, headers)
    else jsonResponse(ctx.res, status, body, headers)
  }

  // Why a response ended early on the client's side, for the outcome log line.
  function interruption(reason) {
    if (reason?.clientStalled) return "client stopped reading"
    return lifecycle.aborted ? "proxy shutting down" : "client disconnected"
  }

  // handle() disposes the response, including after an error.
  async function send(ctx, path, payload, token) {
    ctx.upstream = await copilot.request(path, payload, { token, headers: ctx.req.headers, signal: ctx.signal })
    if (!ctx.upstream.response.ok) throw copilotError(await upstreamError(ctx.upstream))
    return ctx.upstream
  }

  // A catalog or policy failure is not the client's mistake, so it is logged
  // even before inference starts.
  function catalogLookup(ctx, lookup) {
    return lookup.catch((error) => {
      ctx.catalogFailed = true
      throw error
    })
  }

  async function healthCheck({ req, res }, url) {
    if (!["GET", "HEAD"].includes(req.method)) throw new ProxyError(405, "Method not allowed", "invalid_request_error", { allow: "GET, HEAD" })
    // With a nonce, prove possession of the local key without revealing it,
    // so the launcher never sends its key to a server that does not hold it.
    // The launcher also compares the build with its own, to find a proxy that
    // still runs the code it started with after an update.
    const nonce = url.searchParams.get("nonce")
    const proof = nonce && /^[0-9a-f]{32,128}$/.test(nonce)
      ? { key_proof: createHmac("sha256", key).update(`claude-code-copilot health ${nonce}`).digest("hex"), version: VERSION, build: BUILD } : {}
    // The upstream clients retain their startup host, even if the file changes.
    if (proof.key_proof && matchesHost) {
      proof.host_proof = createHmac("sha256", key).update(`claude-code-copilot host ${nonce} ${endpoints.host}`).digest("hex")
    }
    if (proof.key_proof && config.safeguardsModel) {
      proof.safeguards_proof = createHmac("sha256", key).update(`claude-code-copilot safeguards ${nonce} ${config.safeguardsModel}`).digest("hex")
    }
    // Also prove, keyed the same way, which sign-in this proxy reads now: in
    // Docker it reads a mounted copy of the auth file, which can still be the
    // file from before a new sign-in replaced it. The launcher compares this
    // with the file it sees.
    if (proof.key_proof && readsAuthFile) {
      const digest = await readFile(authFilePath()).then((data) => createHash("sha256").update(data).digest("hex"), () => "missing")
      proof.auth_proof = createHmac("sha256", key).update(`claude-code-copilot auth ${nonce} ${digest}`).digest("hex")
    }
    jsonResponse(res, 200, { status: "ok", provider: "github-copilot", api_key_required: true, ...proof })
  }

  // Claude Code picks its models from this list, and its requests need native
  // Messages: legacy Chat rejects their context management, thinking display
  // and tool options. So list only models that serve native Messages, unless
  // Chat is selected explicitly. Unlisted models still route when named.
  const listedEndpoint = config.transport === "chat" ? "/chat/completions" : "/v1/messages"

  async function listModels(ctx) {
    const { res, signal } = ctx
    const models = await catalogLookup(ctx, catalog.get(await getToken(), signal))
    const visible = models.filter((model) => isRoutable(model) && model.model_picker_enabled !== false &&
      model.supported_endpoints?.includes(listedEndpoint))
    const data = visible.map((model) => {
      const id = claudeApiId(model.id)
      return { id, object: "model", display_name: model.name ?? id }
    })
    jsonResponse(res, 200, { data, has_more: false, first_id: data[0]?.id ?? null, last_id: data.at(-1)?.id ?? null })
  }

  // /v1/messages, or /v1/messages/count_tokens when `countOnly` is set.
  async function handleMessages(ctx, url, countOnly) {
    const { req, signal } = ctx
    const { body } = await readRequestBody(req, { signal, maxBytes: config.maxBodyBytes, timeoutMs: config.requestTimeoutMs })
    validateRequest(body, countOnly)
    const searchSettings = extractWebSearchConfig(body.tools, config)
    let preparedSearch = searchSettings ? prepareSearchRequest(body, config, searchSettings) : null
    const token = await getToken()
    const { model, modelInfo, transport } = await catalogLookup(ctx, catalog.resolve(body.model, token, signal))
    ctx.nativeTransport = transport === "messages"
    const reviewContext = !countOnly && config.safeguardsModel && captureSafeguards(body, req.headers["anthropic-beta"])
    if (reviewContext) ctx.review = createSafeguardsSession({
      evaluate: evaluateSafeguards, context: reviewContext, token, signal, config, ambiguousCutoff: !ctx.nativeTransport,
    })
    // Validate the client's request as sent, then fit the upstream payload to
    // what this model and Copilot accept.
    const upstreamBody = (payload) => withoutSafeguards(adaptToModel(payload, modelInfo))
    if (preparedSearch) preparedSearch = { ...upstreamBody(preparedSearch), model }
    let request = { ...upstreamBody(body), model }
    if (!searchSettings) request = prepareSearchRequest(request, config, null)
    ctx.inference = true
    output.log(`[${new Date().toISOString()}] #${ctx.id} ${req.method} ${url.pathname} | model: ${JSON.stringify(model)} | transport: ${transport}${searchSettings ? " + search" : ""}`)
    if (countOnly) {
      if (!ctx.nativeTransport) {
        throw new ProxyError(501, "Authoritative token counting requires native Messages transport", "api_error")
      }
      await countTokens(ctx, { payload: preparedSearch ?? request, queryString: url.search, token })
    } else if (searchSettings) {
      await searchMessages(ctx, { body, request, preparedSearch, settings: searchSettings, queryString: url.search, token })
    } else {
      await forwardMessages(ctx, { body, request, model, modelInfo, queryString: url.search, token })
    }
    if (ctx.review) {
      ctx.upstream?.dispose()
      const reviewed = await ctx.review.finish()
      if (reviewed) jsonResponse(ctx.res, reviewed.status, reviewed.body, reviewed.headers)
    }
  }

  async function countTokens(ctx, { payload, queryString, token }) {
    const upstream = await send(ctx, `/v1/messages/count_tokens${queryString}`, payload, token)
    const text = await upstream.text()
    let data
    try { data = JSON.parse(text) } catch { throw new ProxyError(502, "Copilot returned invalid token-count JSON") }
    if (!Number.isSafeInteger(data?.input_tokens) || data.input_tokens < 0) throw new ProxyError(502, "Copilot returned an invalid token count")
    ctx.res.writeHead(upstream.response.status, responseHeaders(upstream.response.headers))
    ctx.res.end(text)
    ctx.outcome = "complete"
  }

  // A request with the server web_search tool: hosted search when it can
  // answer, otherwise provider search emulation on the requested model.
  async function searchMessages(ctx, { body, request, preparedSearch, settings, queryString, token }) {
    if (settings.requested > settings.maxUses) logger.warn(`Web search max_uses capped at ${settings.maxUses}`)
    if (settings.ignoredFields.length) warnOnce(`Ignored unsupported web_search tool field(s): ${fieldList(settings.ignoredFields)}`)
    const ineligible = hostedSearchIneligibility(body, settings, config)
    if (ineligible && config.webSearchMode === "hosted") logger.log(`  search: providers (${ineligible})`)
    // Hosted search runs before any output, and does not use the requested
    // model's transport, so it also serves Chat-transport models.
    const hosted = ineligible ? { message: null } : await hostedSearch({
      body, settings, model: request.model, token, signal: ctx.signal,
    })
    if (hosted.message) {
      const headers = { "x-copilot-search-model": hosted.searchModel }
      if (request.stream) {
        startStream(ctx, headers)
        await emitHostedMessage(hosted.message, (type, data) => ctx.writer.event(type, data))
      } else messageResponse(ctx, 200, hosted.message, headers)
      ctx.outcome = "complete"
      return
    }
    if (!ctx.nativeTransport) {
      throw new ProxyError(501, "Provider web search requires native Messages transport; this request is not eligible for hosted search", "api_error")
    }
    if (settings.userLocation) warnOnce("Provider web search ignored the web_search user_location")
    if (request.stream) startStream(ctx)
    const { writer } = ctx
    const result = await runWebSearch({
      request, preparedRequest: preparedSearch, config, signal: ctx.signal, priorUsage: hosted.usage,
      search: (query, options) => search.search(query, { ...options, token }),
      emit: writer ? (type, data) => writer.event(type, data) : undefined,
      generate: async (payload, onEvent) => {
        const generation = await copilot.request(`/v1/messages${queryString}`, payload, { token, headers: ctx.req.headers, signal: ctx.signal })
        try {
          if (!generation.response.ok) throw copilotError(await upstreamError(generation))
          return await nativeMessage(generation, onEvent, config, ctx.review?.parseInput)
        } finally { generation.dispose() }
      },
    })
    if (!writer) messageResponse(ctx, 200, result)
    ctx.outcome = "complete"
  }

  // Any other Messages request, on the model's own transport.
  async function forwardMessages(ctx, { body, request, model, modelInfo, queryString, token }) {
    const { res, nativeTransport } = ctx
    const payload = nativeTransport ? request : buildChatRequest(request, { model, modelInfo, forwardReasoning: config.forwardReasoning })
    const upstream = await send(ctx, nativeTransport ? `/v1/messages${queryString}` : "/chat/completions", payload, token)
    if (!request.stream) {
      const text = await upstream.text()
      let data
      try { data = ctx.review ? ctx.review.parseInput(text, nativeTransport) : JSON.parse(text) } catch {
        throw new ProxyError(502, "Copilot returned invalid response JSON")
      }
      if (nativeTransport) {
        if (data?.type !== "message" || !Array.isArray(data.content) || typeof data.stop_reason !== "string") {
          throw new ProxyError(502, "Copilot returned an incomplete native message")
        }
        for (const block of data.content) validateNativeContentBlock(block)
        if (ctx.review) messageResponse(ctx, upstream.response.status, data, responseHeaders(upstream.response.headers))
        else {
          res.writeHead(upstream.response.status, responseHeaders(upstream.response.headers))
          res.end(text)
        }
      } else messageResponse(ctx, 200, translateResponseToAnthropic(data, body.model, ctx.review?.parseInput), responseHeaders(upstream.response.headers))
      ctx.outcome = "complete"
      return
    }
    if (!upstream.response.headers.get("content-type")?.includes("text/event-stream")) {
      throw new ProxyError(502, "Copilot returned a non-SSE payload for a streaming request")
    }
    startStream(ctx, responseHeaders(upstream.response.headers))
    const { writer } = ctx
    if (nativeTransport) {
      const state = new NativeMessageState()
      const terminal = await consumeSSE(upstream, async (frame) => {
        let done = false
        if (frame.data !== null) done = state.accept(parseSSEData(frame), frame.event)
        // An event cut off at EOF still needs its blank line, or the next
        // event written (such as an error) would join its last line.
        await writer.write(frame.unterminated ? `${frame.raw}\n\n` : frame.raw)
        return done
      }, config.maxEventBytes)
      if (!terminal) throw new ProxyError(502, "Copilot stream ended before a complete message_stop")
      // A Copilot error event reaches the client as sent; the log names its
      // type and Copilot's request ID.
      const type = errorTypeName(state.error?.error?.type)
      const requestId = copilotRequestId((name) => upstream.response.headers.get(name))
      ctx.outcome = state.error ? `upstream error${type ? `: ${type}` : ""}${requestId ? `, request-id ${requestId}` : ""}` : "complete"
    } else {
      const frames = []
      const translator = createStreamTranslator(body.model, { write(frame) { frames.push(frame); return true } })
      const flush = async () => { for (const frame of frames.splice(0)) await writer.write(frame) }
      const terminal = await consumeSSE(upstream, async (frame) => {
        if (frame.data === null) return false
        const done = translator.processChunk(frame.data === "[DONE]" ? "[DONE]" : parseSSEData(frame, ctx.review?.parseInput))
        await flush()
        return done
      }, config.maxEventBytes)
      if (!terminal) { translator.processChunk(null); await flush() }
      ctx.outcome = "complete"
    }
  }

  async function handle(req, res, id) {
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, lifecycle])
    req.once("aborted", () => controller.abort(abortError("Client aborted request upload")))
    req.on("error", (error) => controller.abort(error))
    res.on("error", (error) => controller.abort(error))
    res.once("close", () => { if (!res.writableFinished) controller.abort(abortError()) })
    // Request state that the route helpers share with the error handling and cleanup below.
    const ctx = {
      req, res, signal, controller, writer: null, upstream: null,
      authorized: false, nativeTransport: false, inference: false, outcome: "failed",
      id, started: Date.now(), catalogFailed: false,
    }
    try {
      signal.throwIfAborted()
      const url = new URL(req.url, "http://localhost")
      const route = url.pathname
      if (route === "/health" || route === "/") {
        await healthCheck(ctx, url)
        return
      }
      if (!["/v1/messages", "/v1/messages/count_tokens", "/v1/models"].includes(route)) {
        throw new ProxyError(404, "Not found", "not_found_error")
      }
      if (!authorized(req, key)) {
        throw new ProxyError(401, "A valid local proxy API key is required", "authentication_error", { "x-should-retry": "false" })
      }
      ctx.authorized = true
      const modelsRoute = route === "/v1/models"
      if (req.method !== (modelsRoute ? "GET" : "POST")) {
        throw new ProxyError(405, "Method not allowed", "invalid_request_error", { allow: modelsRoute ? "GET" : "POST" })
      }
      if (modelsRoute) await listModels(ctx)
      else await handleMessages(ctx, url, route === "/v1/messages/count_tokens")
    } catch (caught) {
      if (signal.aborted || res.destroyed) {
        ctx.outcome = interruption(ctx.writer?.failure ?? (signal.aborted ? signal.reason : caught))
        if (!res.destroyed) res.destroy()
        return
      }
      // Once the local key is accepted, a 401 can only come from Copilot.
      const signIn = ctx.authorized && caught.status === 401
      const error = signIn ? signInRejected(caught, signInCommand) : caught
      const origin = failureOrigin(ctx, error)
      // Log what the operator must fix, including failures before inference
      // such as a catalog outage or a model that policy disables, but not the
      // client's own mistakes found before inference, or an unreadable
      // sign-in, which getToken already logged.
      // A failure before inference has no request line, so it gives the time itself.
      const failed = `${ctx.inference ? "" : `[${new Date().toISOString()}] `}Proxy request failed (#${ctx.id}): `
      if (signIn) output.error(`${failed}Copilot rejected the saved GitHub sign-in (HTTP 401); run ${signInCommand}`)
      else if (ctx.authorized && !error.logged && (ctx.inference || origin !== "client")) {
        const line = `${failed}${failureCause(error, origin)}`
        if (origin === "catalog" && error.status < 500) output.warn(line)
        else output.error(line)
      }
      if (ctx.writer && res.headersSent) {
        ctx.writer.stopPings()
        await ctx.writer.event("error", errorEnvelope(error))
      } else if (!res.headersSent) {
        const status = Number.isInteger(error.status) ? error.status : 500
        const headers = { ...error.headers, ...(!req.complete ? { connection: "close" } : {}) }
        if (ctx.nativeTransport && error.rawBody !== undefined) {
          res.writeHead(status, headers)
          res.end(error.rawBody)
        } else {
          const envelope = error.status ? errorEnvelope(error) : {
            type: "error", error: { type: errorType(status), message: "Internal proxy error" },
          }
          jsonResponse(res, status, envelope, headers)
        }
      } else res.destroy()
    } finally {
      ctx.upstream?.dispose()
      if (ctx.writer) await ctx.writer.close()
      // The client can stop reading after Copilot has finished the response.
      if (ctx.writer?.failure && ctx.outcome === "complete") ctx.outcome = interruption(ctx.writer.failure)
      if (!res.destroyed && !res.writableEnded) res.end()
      controller.abort(abortError("Request finished"))
      if (ctx.inference) output.log(`  <- ${ctx.outcome} (#${ctx.id}, ${Date.now() - ctx.started}ms)`)
    }
  }

  const server = createServer({
    requestTimeout: config.requestTimeoutMs,
    headersTimeout: Math.min(config.requestTimeoutMs, 60000),
  }, (req, res) => {
    // Ties the request's log lines together, including with concurrent requests.
    const id = randomInt(36 ** 6).toString(36).padStart(6, "0")
    requestIds.run(id, () => handle(req, res, id).catch((error) => {
      if (res.destroyed) return
      logger.error(`Unhandled proxy request failure: ${error.name}`)
      if (!res.headersSent) jsonResponse(res, 500, { type: "error", error: { type: "api_error", message: "Internal proxy error" } })
      else res.destroy()
    }))
  })
  server.on("clientError", (error, socket) => {
    if (error.code === "ECONNRESET" || !socket.writable) { socket.destroy(); return }
    logger.warn(`Client error: ${error.message}`)
    socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n")
  })
  server.once("close", () => {
    shutdown.abort(abortError("Proxy stopped"))
    catalog.close()
    copilot.close()
    hostedClient.close()
    search.close()
    connections.close()
  })
  return server
}

// Clients can resolve localhost to ::1. Holding [::1] on the same port keeps
// another process from taking it and receiving their key and prompts.
async function holdIPv6Loopback(server, port) {
  // The socket options http.Server gives its own connections.
  const loopback = createTcpServer({ allowHalfOpen: true, noDelay: true }, (socket) => server.emit("connection", socket))
  try {
    loopback.listen(port, "::1")
    await once(loopback, "listening")
  } catch (error) {
    if (!["EADDRNOTAVAIL", "EAFNOSUPPORT"].includes(error.code)) {
      const problem = error.code === "EADDRINUSE" ? `another process is listening on [::1]:${port}`
        : `cannot listen on [::1]:${port} (${error.code ?? error.name})`
      console.warn(`Warning: ${problem}. Clients using http://localhost:${port} may reach another process; use http://127.0.0.1:${port} instead.`)
    }
    return null
  }
  server.once("close", () => loopback.close())
  return loopback
}

// `command` and `signInCommand` are how the user runs this proxy and its
// sign-in, for the messages that name them.
export async function startServer({
  args = process.argv.slice(2), command = "node scripts/proxy.mjs", signInCommand = "node scripts/auth.mjs",
} = {}) {
  if (args.length) {
    if (args.length === 1 && args[0] === "--print-api-key") {
      console.log(await getProxyKey())
      return
    }
    throw new Error(`Usage: ${command} [--print-api-key]; configure the server with environment variables`)
  }
  for (const warning of misspelledSettings()) console.warn(warning)
  const config = readConfig()
  let saved
  try {
    saved = await readAuthCredential()
  } catch (error) {
    if (error.code === "ENOENT") throw new Error(`No saved GitHub sign-in at ${resolve(authFilePath())}; run ${signInCommand} first`)
    if (error.code === "ERR_CREDENTIAL_FORMAT") throw new Error(`${error.message} ${repairSignIn(signInCommand)}`)
    throw error
  }
  const proxyKey = await getProxyKey()
  const shutdown = new AbortController()
  const server = createProxyServer({ proxyKey, config, githubHost: saved.githubHost ?? "github.com", signal: shutdown.signal, signInCommand })
  server.listen(config.port, config.host)
  try {
    await once(server, "listening")
  } catch (error) {
    if (error.code === "EADDRINUSE") throw new Error(`Port ${config.port} is already in use; stop the old proxy or choose COPILOT_PROXY_PORT`)
    throw error
  }
  const port = server.address().port
  const loopback = config.host === "127.0.0.1" ? await holdIPv6Loopback(server, port) : null
  console.log(`Claude Code / GitHub Copilot proxy ${VERSION} (build ${BUILD}) listening on ${config.host}:${port}`)
  console.log(`Transport: ${config.transport}; local API key required (retrieve with --print-api-key)`)
  console.log(`GitHub host: ${saved.githubHost ?? "github.com"}; upstream: ${githubEndpoints(saved.githubHost).copilot}`)
  const stop = () => {
    shutdown.abort(abortError("Proxy is shutting down"))
    server.close()
    loopback?.close()
    const timer = setTimeout(() => server.closeAllConnections(), 5000)
    timer.unref()
    server.once("close", () => clearTimeout(timer))
  }
  process.once("SIGINT", stop)
  process.once("SIGTERM", stop)
  return server
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  // The package command's launcher passes the sign-in command its user runs.
  startServer({ signInCommand: process.env.COPILOT_SIGN_IN_COMMAND || undefined }).catch((error) => {
    console.error(`Proxy startup failed: ${error.message}`)
    process.exitCode = 1
  })
}
