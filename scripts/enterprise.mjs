import { execFile, spawn } from "node:child_process"
import { once } from "node:events"
import { promisify } from "node:util"

const execute = promisify(execFile)
const commandOptions = { timeout: 30000, maxBuffer: 64 * 1024, windowsHide: true }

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

export function createEnterpriseTokenProvider(host, { exec = execute, now = Date.now } = {}) {
  host = validateGithubHost(host)
  if (host === "github.com") throw new Error("Enterprise credentials require a *.ghe.com host")
  let cachedToken, checkedAt, pending
  return async () => {
    if (cachedToken && now() - checkedAt < 60000) return cachedToken
    pending ??= (async () => {
      try {
        // gh api renews expiring credentials before gh auth token reads them.
        await exec("gh", ["api", "--hostname", host, "user", "--silent"], commandOptions)
        const { stdout } = await exec("gh", ["auth", "token", "--hostname", host], commandOptions)
        const token = stdout.trim()
        if (!token || /[^\x21-\x7e]/.test(token)) throw new Error("Invalid enterprise token")
        cachedToken = token
        checkedAt = now()
        return token
      } catch (error) {
        // Child-process errors include stdout/stderr, which may contain tokens.
        throw commandError(error, host)
      }
    })().finally(() => { pending = undefined })
    return pending
  }
}

export async function signInEnterprise(host, { switchAccount = false, exec = execute, spawnImpl = spawn } = {}) {
  host = validateGithubHost(host)
  if (!switchAccount) {
    try {
      await exec("gh", ["auth", "status", "--hostname", host], commandOptions)
      return
    } catch (error) {
      if (error.code === "ENOENT") throw commandError(error, host)
    }
  }
  let child
  try {
    child = spawnImpl("gh", ["auth", "login", "--hostname", host, "--web", "--git-protocol", "https", "--skip-ssh-key"],
      { stdio: "inherit" })
    const [code] = await once(child, "exit")
    if (code !== 0) throw new Error("Enterprise sign-in did not complete")
  } catch (error) {
    throw commandError(error, host)
  }
}
