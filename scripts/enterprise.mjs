import { execFile, spawn } from "node:child_process"
import { once } from "node:events"
import { promisify } from "node:util"

const execute = promisify(execFile)
const commandOptions = { maxBuffer: 64 * 1024, windowsHide: true }

function commandEnvironment(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([name]) =>
    !/^(?:GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_ENTERPRISE_TOKEN|GH_DEBUG)$/i.test(name)))
}

async function waitForCommand(promise, host, waitMs) {
  let timer
  try {
    return await Promise.race([promise, new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(commandError({}, host)), waitMs)
    })])
  } finally { clearTimeout(timer) }
}

export function validateGithubHost(host) {
  if (typeof host !== "string" || !/^(?:github\.com|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ghe\.com)$/i.test(host)) {
    throw new Error("COPILOT_GITHUB_HOST must be github.com or an enterprise hostname such as microsoft.ghe.com, without a scheme, port, or path")
  }
  return host.toLowerCase()
}

export function copilotBaseUrl(host) {
  host = validateGithubHost(host)
  return host === "github.com" ? "https://api.githubcopilot.com" : `https://copilot-api.${host}`
}

function commandError(error, host) {
  const failure = new Error(error.code === "ENOENT"
    ? "GitHub CLI (gh) is required for enterprise sign-in; install it first"
    : `Cannot read enterprise GitHub sign-in; run gh auth login --hostname ${host} --web --git-protocol https`)
  failure.code = error.code === "ENOENT" ? "ENOENT" : "ERR_ENTERPRISE_AUTH"
  return failure
}

export function createEnterpriseTokenProvider(host, { exec = execute, now = Date.now, env = process.env, waitMs = 30000 } = {}) {
  host = validateGithubHost(host)
  if (host === "github.com") throw new Error("Enterprise credentials require a *.ghe.com host")
  let cachedToken, cachedError, checkedAt, pending
  return async () => {
    if (checkedAt !== undefined && now() - checkedAt < 60000) {
      if (cachedError) throw cachedError
      return cachedToken
    }
    pending ??= (async () => {
      try {
        // gh api renews expiring credentials before gh auth token reads them.
        const options = { ...commandOptions, env: commandEnvironment(env) }
        await exec("gh", ["api", "--hostname", host, "user", "--silent"], options)
        const { stdout } = await exec("gh", ["auth", "token", "--hostname", host], options)
        const token = stdout.trim()
        if (!token || /[^\x21-\x7e]/.test(token)) throw new Error("Invalid enterprise token")
        cachedToken = token
        cachedError = undefined
        checkedAt = now()
        return token
      } catch (error) {
        // Child-process errors include stdout/stderr, which may contain tokens.
        cachedToken = undefined
        cachedError = commandError(error, host)
        checkedAt = now()
        throw cachedError
      }
    })().finally(() => { pending = undefined })
    // A caller may stop waiting, but never kill gh during credential rotation.
    return waitForCommand(pending, host, waitMs)
  }
}

export async function signInEnterprise(host, {
  switchAccount = false, exec = execute, spawnImpl = spawn, env = process.env, waitMs = 30000,
} = {}) {
  host = validateGithubHost(host)
  const options = { ...commandOptions, env: commandEnvironment(env) }
  if (!switchAccount) {
    try {
      const { stdout } = await waitForCommand(exec("gh",
        ["auth", "status", "--active", "--hostname", host, "--json", "hosts"], options), host, waitMs)
      const accounts = JSON.parse(stdout).hosts?.[host] ?? []
      if (accounts.some((account) => account.active && account.state === "success")) return
      if (accounts.length) throw new Error("Enterprise account verification failed")
    } catch (error) {
      // Only a confirmed absence of credentials should open a browser automatically.
      if (error.code !== 1 || !/^You are not logged into any accounts\b/.test(error.stderr ?? "")) {
        throw commandError(error, host)
      }
    }
  }
  let child
  try {
    child = spawnImpl("gh", ["auth", "login", "--hostname", host, "--web", "--git-protocol", "https", "--skip-ssh-key"],
      { stdio: "inherit", env: options.env })
    const [code] = await once(child, "exit")
    if (code !== 0) throw new Error("Enterprise sign-in did not complete")
  } catch (error) {
    throw commandError(error, host)
  }
}
