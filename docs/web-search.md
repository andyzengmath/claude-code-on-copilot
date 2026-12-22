# Web search

Claude Code's WebSearch tool asks for a server-side search that Copilot doesn't run, so the proxy answers these requests itself. The [README](../README.md#web-search) has an overview, and [Search](configuration.md#search) lists the settings.

<p align="center">
  <img src="images/web-search.svg" width="100%" alt="WebSearch flow. Claude Code's WebSearch request (web_search_20250305) goes to hosted search when it is a search-only request: one Copilot /responses call in which GPT-6 Luna searches the web and returns sources and a cited answer in about 3 to 10 seconds. Other requests, or a hosted search that fails, go to provider search: GitHub search, then Exa or Parallel, then DuckDuckGo, after which Claude writes the answer. Both return standard web_search_tool_result blocks.">
</p>

Ordinary Claude Code WebSearch makes nested requests containing the server tool `web_search_20250305`, which Copilot's native Messages endpoint rejects ("The use of the web search tool is not supported"). The proxy answers these requests in one of two ways.

## Hosted search (default)

A search-only request, which is what Claude Code's WebSearch sends, is answered by one Copilot `/responses` call. That call runs OpenAI's server-side `web_search` tool on `WEB_SEARCH_MODEL` (default `gpt-6-luna`), the way Codex searches. The proxy returns the searches as `server_tool_use` and `web_search_tool_result` blocks, with the sources the model consulted, the pages it opened and the pages it cited, and the model's cited answer as text. This replaces two or more Claude generations with one call to a lightweight model: about 3–10 seconds, typically under 10,000 input tokens. The hosted model is always required to search, including when Claude Code sends `tool_choice: auto`, as it does for its 5.5 models. Hosted search applies only when the request:

- declares no client tools and allows at least one search (`max_uses` above 0);
- has text-only system and message content that ends with a user turn, and `max_tokens` of at least 16;
- has no `blocked_domains` (the hosted tool can restrict to `allowed_domains` but cannot exclude domains);
- uses only fields hosted search can honor: `model`, `max_tokens`, `stream`, `system`, `messages`, `tools`, `tool_choice` (`auto`, `any`, or the `web_search` tool), `metadata`, `thinking` (`disabled` or `adaptive`), `output_config` with only `effort`, and an empty `stop_sequences`. These are the fields Claude Code's nested WebSearch request uses; anything else, such as `temperature` or `output_config.format`, goes to provider search so that it is honored rather than dropped.

The hosted search model, not Claude, writes the search summary that Claude Code passes back to the main model. Its instructions mark web content as untrusted data. The search model must appear in your Copilot catalog with the `/responses` endpoint. Copilot bills the search model's tokens at its own rates. Responses name the search model in an `x-copilot-search-model` header. Because hosted search does not call the requested model, it also works when that model uses the Chat transport.

## Provider search (fallback)

Other requests, `WEB_SEARCH_MODE=providers`, or an unavailable search model use bounded search emulation: native custom tool calls, proxy-run provider searches, and a final Claude synthesis. Each search round may consume additional Copilot requests. Provider search needs the native Messages transport; on the Chat transport, a search that hosted search cannot answer gets HTTP 501. A hosted search also falls back when Copilot returns an error, when the search model completes no search (even in an answer cut off at its output limit), declines, or relies on a page outside `allowed_domains`, or when its reply is malformed. The fallback happens before any output is sent, and the response reports the tokens and searches of a hosted answer that was received but not used. Hosted search makes one attempt within the `WEB_SEARCH_TIMEOUT_MS` deadline, which covers waiting for admission, the response and its whole body. It counts toward the same concurrency and spacing limits as Claude requests, but a `Retry-After` from the search model pauses only hosted search, never Claude requests. After HTTP 429 or 503 with `Retry-After`, the proxy skips hosted search for that period (one minute after a 429 without it), and after HTTP 401, 403 or 404 for five minutes, using provider search directly. If `/responses` does not answer within the deadline, hosted search pauses for one minute, and no pause lasts more than an hour. A pause applies only to the sign-in whose search caused it, so after `auth --switch` the new account uses hosted search at once. Errors the proxy raises before it sends the request, such as a full request queue, the cooldown after a Claude request's `Retry-After`, or a queue wait past the deadline, do not pause it.

## Search input rules

- Supply at most one nonempty list, `allowed_domains` or `blocked_domains`, with up to 100 hostnames; an empty companion list, which Claude Code sends, is ignored. Matching enforces hostname boundaries and normalizes case, punycode, and trailing dots. Schemes, ports, paths, and wildcards are not accepted.
- `user_location` (`{"type": "approximate"}` with optional `city`, `region`, two-letter `country`, and `timezone`) is passed to hosted search. Provider search cannot localize results; it ignores the location and logs a warning.
- Supplying two nonempty domain lists, a malformed `user_location`, or a newer/unknown server-search version is explicitly rejected, not guessed. Documented nullable options treat `null` as unset.
- The `search_profile` hint that Claude Code 2.1.303 and later can send is accepted and ignored. Other unrecognized optional tool fields are ignored with one logged warning per distinct set of names, so a new Claude Code release does not break WebSearch.
- `max_uses: 0` disables search without changing a remaining client-tool selection or `none` choice. Requiring a disabled or unavailable tool is contradictory input and returns HTTP 400 before model discovery or SSE starts.

## How emulated searches stream

Search emulation uses native **streaming inner generations**, even for nonstreaming clients, to avoid the nonstreaming output-limit regression. Streaming clients receive content, search-result blocks, and pings progressively; nonstreaming clients receive an assembled response. Usage is aggregated across generations, and real stop reasons such as `pause_turn` and `max_tokens` are preserved rather than replaced with a fabricated successful stop.

The logical response shares one `max_tokens` allowance: each continuation receives only the remaining output budget, based on the upstream's reported output usage. No hidden generation starts after that allowance is exhausted; the response stops with `max_tokens`. Manual thinking keeps its requested per-generation budget. If the remaining allowance cannot accommodate the normal manual-thinking constraints, emulation returns an explicit error rather than disabling thinking, increasing the allowance, or assuming an interleaved-thinking exception.

Prior proxy-generated search results remain usable in conversation history even when the current request's tools omit `web_search`.

## Providers

Provider search tries, in order: GitHub's own web search, the tool GitHub Copilot CLI uses, reached with your Copilot sign-in through `https://api.githubcopilot.com/mcp/`; Exa/Parallel MCP, using the approach in [OpenCode](https://github.com/anomalyco/opencode); Brave and Serper when their keys are set; and DuckDuckGo Lite and Instant Answer. Only GitHub's search receives your Copilot sign-in. `WEBSEARCH_PROVIDER=github`, `exa`, or `parallel` moves that provider to the front; it does not disable the others. GitHub's search may require your organization to allow Copilot web search; when GitHub refuses a search (HTTP 401 or 403), the proxy logs that once, and searches continue with the third-party providers. To keep queries away from third-party providers, for example when such a refusal reflects your organization's policy, set `WEB_SEARCH_THIRD_PARTY=0`: provider search then uses only GitHub's search, and fails when GitHub refuses. Hosted search runs through Copilot and is unaffected. A provider whose results the domain lists exclude does not end the chain, and the domain lists filter all of a provider's results before `WEB_SEARCH_MAX_RESULTS` applies. Configure keys as needed; provider terms, quotas, availability, and charges apply. Unauthenticated endpoints may be throttled or unavailable.

## Limits and caching

Defaults bound provider searches to two concurrent operations, a 25-second deadline per provider request, a 60-second deadline per search across all providers, and a ten-use request cap; the cap also limits hosted searches. A search that cannot start because the search queue is full is reported to the model as `too_many_requests`, like any other failed search, rather than failing the response. Results are cached **in memory** for five minutes, up to 500 entries and 16 MiB, separately for each Copilot credential; query logging is opt-in via `COPILOT_LOG_SEARCH_QUERIES=1`.
