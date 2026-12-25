#!/usr/bin/env node

/**
 * GitHub OAuth device authentication. GitHub authentication and Copilot readiness
 * are separate outcomes: a catalog outage must never discard an OAuth grant.
 */
import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { authFilePath, readAuthCredential, savePrivateJson } from "./credentials.mjs"
import { USER_AGENT } from "./version.mjs"
import { parseRetryAfterMs } from "./runtime.mjs"
import { copilotBaseUrl, createEnterpriseTokenProvider, signInEnterprise, validateGithubHost } from "./enterprise.mjs"

// OpenCode's public OAuth app: this project has none of its own, so GitHub
// shows "OpenCode" when you authorize the sign-in (see NOTICE.md).
const OPENCODE_CLIENT_ID = "Ov23li8tweQw6odWQebz"
const DEVICE_CODE_URL = "https://github.com/login/device/code"
const ACCESS_TOKEN_URL = "https://github.com/login/oauth/access_token"

class RequestError extends Error {
  constructor(message, code, httpStatus, retryAfterMs) {
    super(message)
    this.code = code
    this.httpStatus = httpStatus
    this.retryAfterMs = retryAfterMs
  }
}

function positive(value) {
  return Number.isFinite(value) && value > 0
}

async function requestJson(url, init, options, label, { timeoutMs = options.timeoutMs, oauth = false } = {}) {
  const controller = new AbortController()
  let timer
  const timeoutError = new RequestError(`${label} timed out; try again later.`, "ERR_TIMEOUT")
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(timeoutError)
      controller.abort(timeoutError)
    }, timeoutMs)
  })
  try {
    // Keep the deadline active through JSON/body consumption, not just headers.
    return await Promise.race([timeout, (async () => {
      let response
      try {
        response = await options.fetchImpl(url, { ...init, redirect: "error", signal: controller.signal })
      } catch (error) {
        if (controller.signal.aborted) throw timeoutError
        if (error instanceof TypeError || error.name === "AbortError" || error.name === "TimeoutError") {
          throw new RequestError(`${label} network request failed; try again later.`, "ERR_NETWORK")
        }
        throw error
      }
      if (!response.ok && !(oauth && response.status === 400)) {
        throw new RequestError(`${label} returned HTTP ${response.status}; credentials were not discarded.`,
          "ERR_HTTP", response.status, parseRetryAfterMs(response.headers.get("retry-after"), options.now()))
      }
      try {
        return await response.json()
      } catch (error) {
        if (controller.signal.aborted) throw timeoutError
        if (error instanceof SyntaxError || error instanceof TypeError) {
          throw new RequestError(`${label} returned an invalid or incomplete JSON response.`, "ERR_RESPONSE")
        }
        throw error
      }
    })()])
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
}

function oauthClientId() {
  const value = process.env.COPILOT_OAUTH_CLIENT_ID
  if (!value) return OPENCODE_CLIENT_ID
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(value)) {
    throw new Error("COPILOT_OAUTH_CLIENT_ID must be a GitHub OAuth app client ID, or unset to use OpenCode's app.")
  }
  return value
}

function oauthRequest(clientId, body) {
  return {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json", "User-Agent": USER_AGENT },
    body: JSON.stringify({ client_id: clientId, ...body }),
  }
}

function expired() {
  return new Error("Device code expired. Please run authentication again.")
}

async function pollForToken(device, deadline, options) {
  let intervalMs = device.interval * 1000
  let nextDelayMs = intervalMs
  while (options.now() < deadline) {
    await options.sleep(Math.min(nextDelayMs, deadline - options.now()))
    if (options.now() >= deadline) throw expired()
    let data
    try {
      data = await requestJson(ACCESS_TOKEN_URL, oauthRequest(options.clientId, {
        device_code: device.device_code,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      }), options, "GitHub authorization polling", {
        timeoutMs: Math.min(options.timeoutMs, deadline - options.now()), oauth: true,
      })
    } catch (error) {
      if (!(error instanceof RequestError)) throw error
      if (options.now() >= deadline) throw expired()
      if (error.code === "ERR_TIMEOUT" || error.code === "ERR_NETWORK" ||
          error.httpStatus === 429 || error.httpStatus >= 500) {
        // RFC 8628: reduce polling frequency after a connection timeout.
        intervalMs *= 2
        nextDelayMs = Math.max(intervalMs, error.retryAfterMs ?? 0)
        continue
      }
      throw error
    }
    if (options.now() >= deadline) throw expired()
    if (typeof data?.access_token === "string" && data.access_token.trim()) return data.access_token
    switch (data?.error) {
      case "authorization_pending":
        break
      case "slow_down":
        // RFC 8628 §3.5: add five seconds for this AND ALL subsequent requests.
        intervalMs += 5000
        break
      case "expired_token":
        throw expired()
      case "access_denied":
        throw new Error("Authorization was denied by the user.")
      default:
        // Never echo arbitrary upstream bodies/error_description (may contain secrets).
        throw new Error("Unexpected OAuth authorization response; authentication stopped.")
    }
    nextDelayMs = intervalMs
  }
  throw expired()
}

async function verifyToken(token, options) {
  const user = await requestJson("https://api.github.com/user", {
    headers: { Authorization: `Bearer ${token}`, "User-Agent": USER_AGENT },
  }, options, "GitHub token verification")
  if (!user || typeof user.login !== "string" || !user.login.trim()) {
    throw new RequestError("GitHub token verification returned an invalid user response.", "ERR_RESPONSE")
  }
  // Return only the fields used by the CLI, not arbitrary upstream response data.
  return { login: user.login, name: typeof user.name === "string" ? user.name : null }
}

function unavailable(error) {
  return {
    status: error.httpStatus === 401 ? "unauthorized" : error.httpStatus === 403 ? "forbidden" : "unavailable",
    ...(error.httpStatus ? { httpStatus: error.httpStatus } : {}),
    message: error.message,
  }
}

async function checkCopilotAccess(token, options) {
  try {
    const catalog = await requestJson(`${options.copilotBaseUrl ?? "https://api.githubcopilot.com"}/models`, {
      headers: {
        Authorization: `Bearer ${token}`,
        "User-Agent": USER_AGENT,
        "Openai-Intent": "conversation-edits",
      },
    }, options, "Copilot access check")
    if (!catalog || !Array.isArray(catalog.data) ||
        !catalog.data.some((model) => typeof model?.id === "string" && model.id.trim())) {
      throw new RequestError("Copilot returned an unavailable or invalid model catalog.", "ERR_RESPONSE")
    }
    return { status: "ready" }
  } catch (error) {
    if (!(error instanceof RequestError)) throw error
    return unavailable(error)
  }
}

/**
 * Run the real authentication workflow without CLI side effects.
 * Options permit offline callers/tests to inject fetchImpl, now, sleep, timeoutMs,
 * onDeviceCode and onNotice. With switchAccount, a new sign-in replaces the saved
 * one even if that still works. After a device sign-in, `replaced` tells whether it
 * replaced a saved file. Returned statuses never include the access token.
 */
export async function authenticate({
  filePath = authFilePath(),
  fetchImpl = globalThis.fetch,
  now = Date.now,
  sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
  timeoutMs = 10000,
  onDeviceCode = () => {},
  onNotice = () => {},
  switchAccount = false,
} = {}) {
  if (!positive(timeoutMs) || timeoutMs > 2147483647) {
    throw new TypeError("Request timeoutMs must be positive and no greater than 2147483647.")
  }
  const options = { fetchImpl, now, sleep, timeoutMs, clientId: oauthClientId() }
  let token
  let savedClientId
  try {
    // A switch ignores the saved sign-in but still reads it, so that an unusable
    // path fails before the user authorizes. The file stays until a new grant replaces it.
    const saved = await readAuthCredential(filePath)
    if (!switchAccount) {
      token = saved.accessToken
      // A file without client_id predates it: OpenCode's app issued that sign-in.
      savedClientId = saved.clientId ?? OPENCODE_CLIENT_ID
    }
  } catch (error) {
    // A switch replaces a malformed file too.
    if (error.code !== "ENOENT" && !(switchAccount && error.code === "ERR_CREDENTIAL_FORMAT")) throw error
  }
  // A sign-in from another app is replaced only once the new one succeeds.
  if (token && savedClientId !== options.clientId) {
    await onNotice(`The saved sign-in is from ${savedClientId === OPENCODE_CLIENT_ID ? "OpenCode" : "another app"}; ` +
      `signing in with ${process.env.COPILOT_OAUTH_CLIENT_ID ? "the app from COPILOT_OAUTH_CLIENT_ID" : "OpenCode's app, since COPILOT_OAUTH_CLIENT_ID is unset"}.`)
    token = undefined
  }
  if (token) {
    let user
    try {
      user = await verifyToken(token, options)
    } catch (error) {
      // Only confirmed GitHub 401 means reauthentication is appropriate.
      if (!(error instanceof RequestError) || error.httpStatus !== 401) throw error
    }
    if (user) {
      return { source: "existing", filePath, github: { status: "authenticated", user },
        copilot: await checkCopilotAccess(token, options) }
    }
  }

  const startedAt = now()
  const device = await requestJson(DEVICE_CODE_URL, oauthRequest(options.clientId, { scope: "read:user" }),
    options, "GitHub device code request")
  if (!device || !positive(device.expires_in) || !positive(device.interval ?? 5) ||
      !["device_code", "user_code", "verification_uri"].every((key) =>
        typeof device[key] === "string" && device[key].trim())) {
    throw new Error("Invalid GitHub device authorization response.")
  }
  const deadline = startedAt + device.expires_in * 1000
  if (!Number.isFinite(deadline)) throw new Error("Invalid GitHub device authorization expiry.")
  await onDeviceCode({ user_code: device.user_code, verification_uri: device.verification_uri,
    expires_in: device.expires_in })
  token = await pollForToken({ ...device, interval: device.interval ?? 5 }, deadline, options)

  // Persist the successful grant BEFORE any optional user/catalog availability checks.
  // Compose mounts the file itself, so a proxy in Docker keeps the one this replaces.
  const replaced = existsSync(filePath)
  await savePrivateJson(filePath, {
    access_token: token, provider: "github-copilot", client_id: options.clientId, created_at: new Date(now()).toISOString(),
  })
  let user
  try {
    user = await verifyToken(token, options)
  } catch (error) {
    if (!(error instanceof RequestError)) throw error
    return { source: "device", filePath, replaced, github: unavailable(error), copilot: { status: "not_checked" } }
  }
  return { source: "device", filePath, replaced, github: { status: "authenticated", user },
    copilot: await checkCopilotAccess(token, options) }
}

// `command` is the package command the user ran, if any, for the messages that
// name it. From a clone, they name the scripts instead.
export async function main({ command, switchAccount = false } = {}) {
  const signIn = command ? `${command} auth` : "node scripts/auth.mjs"
  console.log("GitHub Copilot authentication for Claude Code\n")
  const githubHost = validateGithubHost(process.env.COPILOT_GITHUB_HOST ?? "github.com")
  if (githubHost !== "github.com") {
    await signInEnterprise(githubHost, { switchAccount })
    const token = await createEnterpriseTokenProvider(githubHost)()
    const options = { fetchImpl: globalThis.fetch, timeoutMs: 10000, now: Date.now, copilotBaseUrl: copilotBaseUrl(githubHost) }
    const user = await requestJson(`https://api.${githubHost}/user`, {
      headers: { Authorization: `Bearer ${token}`, "User-Agent": USER_AGENT },
    }, options, "Enterprise GitHub verification")
    if (typeof user?.login !== "string" || !user.login.trim()) throw new Error("Enterprise GitHub returned an invalid user response")
    console.log(`GitHub authenticated as: ${user.login} on ${githubHost}`)
    const copilot = await checkCopilotAccess(token, options)
    if (copilot.status !== "ready") {
      console.warn(`Copilot not ready (${copilot.status}): ${copilot.message}`)
      process.exitCode = 1
      return
    }
    console.log("Copilot ready: enterprise model catalog is accessible.")
    console.log("Enterprise credentials stay in GitHub CLI's credential store, separate from COPILOT_AUTH_FILE.")
    console.log(`\nStart the proxy with COPILOT_GITHUB_HOST=${githubHost}: ${command ?? "node scripts/proxy.mjs"}`)
    return
  }
  const result = await authenticate({
    onNotice: (message) => console.log(message),
    switchAccount,
    onDeviceCode: ({ user_code, verification_uri }) => {
      if (switchAccount) {
        console.log("Authorize the account you want: if your browser is signed in to GitHub with another one, sign out there or use another browser profile first.")
      }
      console.log(`Open this URL in your browser: ${verification_uri}`)
      console.log(`Enter the device code: ${user_code}`)
      if (oauthClientId() === OPENCODE_CLIENT_ID) {
        console.log("GitHub will ask you to authorize OpenCode: this project signs in through OpenCode's public OAuth app.")
      }
      console.log("Waiting for authorization...")
    },
  })
  console.log(result.source === "device" ? `Token saved to: ${result.filePath}` : `Token file: ${result.filePath}`)
  if (result.replaced) {
    const launch = command ? `${command} launch` : "./scripts/launch.sh"
    console.log(`A proxy already running in Docker keeps the previous sign-in until it restarts; ${launch} restarts this project's container for you (see README: Switching accounts).`)
  }
  if (result.github.status !== "authenticated") {
    console.error(`Token saved, but GitHub verification is ${result.github.status}: ${result.github.message}`)
    process.exitCode = 1
    return
  }
  const { login } = result.github.user
  console.log(`GitHub authenticated as: ${login}`)
  if (result.copilot.status === "ready") {
    console.log("Copilot ready: model catalog is accessible.")
  } else {
    console.warn(`Copilot not ready (${result.copilot.status}): ${result.copilot.message}`)
    process.exitCode = 1
    if (result.copilot.status === "unauthorized" || result.copilot.status === "forbidden") {
      // GitHub still accepts this account, so signing in again would keep it.
      console.warn(`Copilot refused the saved GitHub account, ${login}. If it should have Copilot, check its Copilot subscription or seat.`)
      console.warn(`To sign in again, for example with another account, run: ${signIn} --switch`)
      console.warn(`To keep this sign-in as well, give the other account its own file: set COPILOT_AUTH_FILE to a new path for both the sign-in and the proxy, then run: ${signIn}`)
      return
    }
    console.warn("GitHub credentials are saved. Retry later or check your Copilot subscription/access.")
  }
  if (command) {
    console.log(`\nStart Claude Code through the proxy: ${command} launch`)
  } else {
    console.log("\nStart the proxy: node scripts/proxy.mjs")
    console.log("To retrieve its private local API key explicitly: node scripts/proxy.mjs --print-api-key")
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const args = process.argv.slice(2)
  if (args.length > 1 || (args.length === 1 && args[0] !== "--switch")) {
    console.error("Usage: node scripts/auth.mjs [--switch]; --switch signs in again even if the saved account still works")
    process.exitCode = 1
  } else {
    main({ switchAccount: args[0] === "--switch" }).catch((error) => {
      console.error(`Authentication failed: ${error.message}`)
      process.exitCode = 1
    })
  }
}
