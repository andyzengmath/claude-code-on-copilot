# Configuration

Export variables before starting Node or the launcher. Compose explicitly maps the variables below, except host/internal port, which are fixed inside the container as described under [Docker](../README.md#docker). `scripts/config.mjs` validates runtime configuration; `scripts/credentials.mjs` resolves credential paths. At startup, the proxy warns about a variable that looks like a misspelled setting, such as `WEB_SEARCH_THIRDPARTY`, since it has no effect. Compose passes the container only the variables it maps, so with Docker the launcher gives these warnings before it starts the container.

## Proxy and credentials

| Variable | Default | Description |
|---|---|---|
| `COPILOT_PROXY_HOST` | `127.0.0.1` | Direct bind address; on `127.0.0.1` the proxy also holds `[::1]` on the same port; container always binds `0.0.0.0` |
| `COPILOT_PROXY_PORT` | `18080` | Direct listen / Docker host port; container port stays `18080` |
| `COPILOT_AUTH_FILE` | `~/.claude-copilot-auth.json` | OAuth credential file; explicit host path required for manual Compose |
| `COPILOT_GH_HOST` | Saved credential's host, or `github.com` | Sign-in host: `github.com` or `SUBDOMAIN.ghe.com`, optionally prefixed with `https://`. Only sign-in reads it; the proxy routes using the host saved with its credential, so Compose doesn't map it. Restart the proxy to change hosts |
| `COPILOT_PROXY_KEY_FILE` | `~/.claude-copilot-proxy-key.json` | Local key file; explicit host path required for manual Compose |
| `COPILOT_OAUTH_CLIENT_ID` | `Ov23li8tweQw6odWQebz` | Client ID of the GitHub OAuth app the sign-in authorizes, OpenCode's by default; see [Quick start](../README.md#quick-start). Only the sign-in reads it, so Compose doesn't map it |
| `COPILOT_TRANSPORT` | `auto` | `auto`, `messages`, or explicit `chat` |
| `COPILOT_FORWARD_REASONING` | `1` | Legacy Chat reasoning translation only; `0` opts out |
| `COPILOT_LOG_SEARCH_QUERIES` | `0` | Opt in to query logging with `1` |

## Auto mode review

| Variable | Default | Description |
|---|---|---|
| `COPILOT_SAFEGUARDS_MODEL` | *(empty)* | Opt-in independent gateway reviewer; use an enabled catalog model with structured output and `/responses` or native `/v1/messages`, for example `gpt-6-luna` |
| `COPILOT_SAFEGUARDS_TIMEOUT_MS` | `30000` | Total review deadline including catalog lookup, admission and response reading |

These settings work with both personal GitHub.com and enterprise `*.ghe.com` credentials. Review uses the selected account's endpoint and token, independently of the generation transport; a Chat-translated generation can use a Responses reviewer. The proxy prefers `/responses` for a reviewer that advertises both supported review transports. It requests low reasoning effort only when the catalog advertises it.

The client must request the `dangerous-tool-use-2026-09-03` beta and a `dangerous_tool_use` safeguard. The launcher defaults `CLAUDE_CODE_AUTO_MODE_SERVER` to `1` when the reviewer model is set, otherwise `0`; an explicit client override wins. Unless the client opts out with `0`, the launcher checks that a proxy it reuses has the requested reviewer model. If the model differs, is disabled, or cannot be confirmed, the launcher stops before starting Claude Code. Restart the proxy or recreate its Docker container with the desired settings. This checks the configured model, not its availability on the account.

Review requires a permission mode, a working directory, at least one trusted directory (or a primary path with a nonempty resolved list), and `allow`, `ask` and `deny` rule lists. The lists may be empty. Missing or malformed permission evidence returns `unavailable` without calling the reviewer.

Each tool-bearing reply receives one batch review, including proposed `Read` calls. The request contains permission metadata, all retained user text and auxiliary evidence from the two most recent user turns (each auxiliary entry is limited to 2,000 characters and marked when truncated). No review transcript is written to disk. The reviewer has no tools. This may cost more input tokens than a gateway that saves reviewer history. It is not Anthropic's classifier and does not guarantee its policy decisions.

Review shares inference admission limits but releases the generation permit first. It is not retried, has a response cap of 1 MiB or `COPILOT_MAX_RESPONSE_BYTES` if lower, and requests at most 4,096 output tokens. Streamed tool arguments over 64,000 characters are treated as unavailable for review. Incomplete calls or verdicts, absent permission metadata, duplicate tool IDs, errors and deadlines never become approval. A disabled or unsupported model returns unsupported rather than silently selecting a different reviewer. Requests without review enabled retain their existing behavior; token counting never invokes review.

Reviewed tool arguments preserve their original JSON number values for both the client and reviewer. Duplicate JSON keys and conflicting generation stop reasons are rejected rather than allowing one value to hide another. Reviewer error or incomplete fields, including those inside reasoning content and summaries, cannot accompany a successful verdict.

Operational logs report final batch counts as `safeguards: N reviewed; F flagged; U unavailable`. `reviewed` counts only evaluated verdicts; missing verdicts and locally rejected tools count as unavailable. These summaries do not include tool IDs, inputs or verdict explanations. The request's `complete` outcome means response delivery finished, not that every tool was approved: inspect `safeguard_results` for permission outcomes. A failed generation or interrupted review delivery is not logged as complete.

Chat translation can merge split choices and lose which individual call reached a token limit. A truncated Chat response therefore marks every tool unavailable for review, even if some argument objects look complete. Native Messages retains block ordering and invalidates the final truncated tool.

See [Auto mode](../README.md#auto-mode) for the built-in fallback retirement date and activation examples.

## Bounds, retries, and scheduling

| Variable | Default | Description |
|---|---|---|
| `COPILOT_MAX_BODY_BYTES` | `33554432` | Maximum request body (32 MiB) |
| `COPILOT_MAX_RESPONSE_BYTES` | `67108864` | Maximum upstream response (64 MiB) |
| `COPILOT_MAX_SSE_EVENT_BYTES` | `8388608` | Maximum SSE event (8 MiB) |
| `COPILOT_REQUEST_TIMEOUT_MS` | `120000` | Idle upstream body timeout; header timeout for streaming requests and token counts |
| `COPILOT_CLIENT_DRAIN_TIMEOUT_MS` | `1800000` | How long a stream waits for a client that has stopped reading before closing the connection (30 minutes) |
| `COPILOT_NONSTREAMING_TIMEOUT_MS` | `600000` | Wait for a non-streaming reply's headers, which Copilot sends only when the reply is finished (10 minutes) |
| `COPILOT_MAX_RETRIES` | `3` | Retryable HTTP-status retries; `0` disables retries |
| `COPILOT_RETRY_BUDGET_MS` | `30000` | Total retry budget; does not shorten `Retry-After` |
| `COPILOT_MIN_REQUEST_INTERVAL_MS` | `0` | Optional minimum spacing between upstream requests |
| `COPILOT_MAX_CONCURRENT_REQUESTS` | `0` | Unlimited by default; positive values enable an inference limit |
| `COPILOT_MAX_QUEUED_REQUESTS` | `64` | Maximum queued requests when admission is limited |
| `COPILOT_MAX_QUEUE_BYTES` | `67108864` | Maximum retained queued body bytes (64 MiB) |
| `COPILOT_QUEUE_TIMEOUT_MS` | `30000` | Queue wait deadline |
| `COPILOT_HEARTBEAT_INTERVAL_MS` | `15000` | SSE heartbeat interval; `0` disables |

## Search

| Variable | Default | Description |
|---|---|---|
| `WEB_SEARCH_MODE` | `hosted` | `hosted` answers eligible searches with one Copilot `/responses` call; `providers` always uses provider search emulation |
| `WEB_SEARCH_MODEL` | `gpt-6-luna` | Copilot model for hosted search; must list the `/responses` endpoint in your catalog |
| `WEB_SEARCH_CONTEXT_SIZE` | `low` | Hosted search context size: `low`, `medium`, or `high` (more context is slower and uses more tokens) |
| `WEB_SEARCH_REASONING_EFFORT` | `low` | Hosted search model reasoning effort: `low`, `medium`, or `high` |
| `WEBSEARCH_PROVIDER` | *(empty)* | Provider search order: GitHub first, then Exa/Parallel; `github`, `exa`, or `parallel` moves that provider to the front. When it is not set, `WEB_SEARCH_PROVIDER` is read instead |
| `WEB_SEARCH_THIRD_PARTY` | `1` | `0` limits provider search to GitHub's search, so queries never reach Exa, Parallel, Brave, Serper or DuckDuckGo; `WEBSEARCH_PROVIDER` must then be `github` or empty. Hosted search is unaffected |
| `BRAVE_API_KEY` | *(empty)* | Brave Search API key |
| `SERPER_API_KEY` | *(empty)* | Serper API key |
| `EXA_API_KEY` | *(empty)* | Exa API key, where required by the endpoint |
| `PARALLEL_API_KEY` | *(empty)* | Parallel API key, where required by the endpoint |
| `WEB_SEARCH_MAX_RESULTS` | `5` | Results per query |
| `WEB_SEARCH_MAX_USES_CAP` | `10` | Cap on request search uses |
| `WEB_SEARCH_TIMEOUT_MS` | `25000` | Deadline for the whole hosted search call (admission, response and body) and for each provider request |
| `WEB_SEARCH_TOTAL_TIMEOUT_MS` | `60000` | Deadline for one provider search across all fallback providers |
| `WEB_SEARCH_MAX_RESPONSE_BYTES` | `2097152` | Maximum provider response (2 MiB) |
| `WEB_SEARCH_MAX_CONCURRENT` | `2` | Concurrent provider searches |
| `WEB_SEARCH_CACHE_TTL_MS` | `300000` | In-memory result TTL (5 minutes); `0` disables |
| `WEB_SEARCH_CACHE_MAX_ENTRIES` | `500` | In-memory entry limit; `0` disables |
| `WEB_SEARCH_CACHE_MAX_BYTES` | `16777216` | In-memory result byte limit (16 MiB); `0` disables |
| `WEB_SEARCH_MAX_QUERY_BYTES` | `8192` | Maximum query length in bytes |

[Web search](web-search.md) explains how these settings are used.

## Catalog and upstream identity

| Variable | Default | Description |
|---|---|---|
| `COPILOT_MODEL_CACHE_TTL_MS` | `300000` | Credential-scoped model catalog freshness (5 minutes) |
| `COPILOT_MODEL_CACHE_MAX_STALE_MS` | `3600000` | Bounded stale-catalog allowance during upstream failure |
| `COPILOT_MODEL_REQUEST_TIMEOUT_MS` | `3000` | Model discovery request timeout |
| `COPILOT_EDITOR_VERSION` | `vscode/1.99.0` | `Editor-Version` header sent to Copilot |
| `COPILOT_INTEGRATION_ID` | `vscode-chat` | `Copilot-Integration-Id` header sent to Copilot |

## Transports

| `COPILOT_TRANSPORT` | Behavior |
|---|---|
| `auto` (default) | Prefers native Messages when advertised; selects Chat only if the catalog advertises that endpoint instead. Selection happens before inference, never as an error fallback. |
| `messages` | Explicitly selects native Messages; the upstream must support the requested model and features. |
| `chat` | Explicit legacy Chat Completions translation; rejects unsupported semantic features instead of dropping them. |

Native mode preserves Anthropic headers and body fields such as thinking, budgets, cache controls, documents, and `output_config`, subject to what the actual upstream supports. It cannot turn a provider-scoped `file_id` into a file accessible to another provider. A forwarded field is not a guarantee of upstream support. Chat mode is intentionally narrower. For example, it rejects a non-empty `stop_sequences` with HTTP 400: a Chat completion does not say whether a stop sequence ended it, so the reply could not report the `stop_sequence` stop reason and matched sequence that Messages clients read. `COPILOT_FORWARD_REASONING=0` disables only legacy Chat reasoning translation and never overrides native payloads.

There is **no inference replay between transports**, including after upstream errors. Change transports explicitly when needed, and use a compatible model identifier from the catalog.

## Reliability and errors

- Upload, response, and SSE event sizes are bounded. The request timeout covers idle upstream bodies and the headers of streaming requests and token counts, not an unconditional wall-clock limit for an actively progressing stream. Copilot sends a non-streaming reply's headers only when the reply is finished, so they may take up to `COPILOT_NONSTREAMING_TIMEOUT_MS`; such a timeout is never replayed.
- After a Copilot request times out, later requests use new connections to Copilot, and the old ones close once their requests finish. This includes a hosted search whose `WEB_SEARCH_TIMEOUT_MS` deadline expires after `/responses` was sent, once Copilot had at least half that deadline to answer, so its provider-search fallback starts on a new connection. A GitHub web search that does not answer within `WEB_SEARCH_TIMEOUT_MS` counts too, since it goes to the Copilot host over the same connections; a third-party search provider's timeout does not. The log shows `Copilot did not answer in time; new requests use a new connection`. On Node 26, fetch sends every request over one HTTP/2 connection; if that connection stopped answering without closing, every request would time out until the proxy restarted. With a proxy agent or another custom global dispatcher, such as the one `NODE_USE_ENV_PROXY` installs, or a global undici `Agent` given settings of its own, such as a CA, a factory or interceptors from `compose()`, the proxy keeps using that dispatcher and does not open new connections itself. It then logs `Copilot did not answer in time; the configured dispatcher (EnvHttpProxyAgent) is kept, so restart the proxy if requests keep timing out`, with that dispatcher's class name, once for each dispatcher.
- A client that reads slowly or stops reading for a while does not hold up Copilot: the proxy queues the stream for it, up to `COPILOT_MAX_RESPONSE_BYTES`, and keeps the connection open until the client has read nothing for `COPILOT_CLIENT_DRAIN_TIMEOUT_MS`. The log then shows `<- client stopped reading`; a client that closed the connection shows `<- client disconnected`.
- Retries cover explicit **429, 500, 502, 503, and 504** responses only. Admission and dispatch of additional attempts must fit within the retry budget; an already-dispatched response retains its own timeout. Full `Retry-After` delays are honored when affordable or returned to the client, never shortened. A `Retry-After` on a 429 or 503 also holds back other requests, which get a 429 saying "Copilot is cooling down", but for at most a minute: Copilot has answered one request "quota exceeded" with a wait of weeks while it served others normally. If model discovery fails and no usable catalog is cached, the client gets Copilot's status and retry headers, with the error type for that status, as for a failed generation. The proxy asks for the catalog again only after that `Retry-After`, at least a second and at most a minute later; requests in between get the same failure, with a `Retry-After` of the time left. With `COPILOT_TRANSPORT` set to `messages` or `chat`, inference continues on that transport instead, and only model listing returns the failure, unless Copilot answered 401 or 403. A response carrying `x-should-retry: false` is not retried. Ambiguous network errors, timeouts, and response-body failures are not automatically replayed. Hosted search requests are never retried; provider search is their fallback.
- Client disconnects cancel owned upstream work, queue waits, and search work rather than allowing detached requests to continue.
- Inference concurrency is unlimited by default (`COPILOT_MAX_CONCURRENT_REQUESTS=0`). Setting a positive limit enables bounded admission: 64 queued requests, 64 MiB queued bodies, and a 30-second queue deadline by default. Overflow/deadline failures return errors rather than growing an unbounded queue.
- Before streaming starts, failures use an HTTP status and JSON error envelope. After SSE starts, errors are reported in-stream; clients must inspect error events, not just the initial HTTP status. Search emulation streams its generations even for a client that is not streaming; an error event in them reaches that client with the HTTP status of its error type, such as 529 for `overloaded_error`, or 502 for a type the proxy does not know.
- Malformed or truncated tool arguments are reported as protocol errors before a tool block is completed, not converted into executable empty input.

For example, opt in to a four-request concurrency limit and optional spacing:

```bash
COPILOT_MAX_CONCURRENT_REQUESTS=4 COPILOT_MIN_REQUEST_INTERVAL_MS=100 ./scripts/launch.sh
```
