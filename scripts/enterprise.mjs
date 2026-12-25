import { execFile, spawn } from "node:child_process"
import { once } from "node:events"
import { accessSync, constants, realpathSync, statSync } from "node:fs"
import { posix, win32 } from "node:path"
import { promisify } from "node:util"

const execute = promisify(execFile)
const commandOptions = { maxBuffer: 64 * 1024, windowsHide: true }

export function findGithubCli(env = process.env, {
  platform = process.platform, cwd = process.cwd(), realpath = realpathSync,
  executable = (file) => { accessSync(file, constants.X_OK); return statSync(file).isFile() },
} = {}) {
  const path = platform === "win32" ? win32 : posix
  const roots = [path.resolve(cwd)]
  try { roots.push(path.resolve(realpath(cwd))) } catch {}
  if (roots.some((root) => root.includes(platform === "win32" ? ";" : ":"))) {
    throw Object.assign(new Error("Enterprise sign-in cannot run from a working directory containing the PATH delimiter; move to another directory"),
      { code: "ERR_ENTERPRISE_PATH" })
  }
  const excluded = (file) => /(?:^|[\\/])node_modules[\\/]\.bin(?:[\\/]|$)/i.test(file)
  const insideCwd = (file) => {
    return roots.some((root) => {
      const relative = path.relative(root, file)
      return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
    })
  }
  const searchPath = Object.entries(env).find(([name]) => platform === "win32" ? /^path$/i.test(name) : name === "PATH")?.[1] ?? ""
  for (let directory of searchPath.split(platform === "win32" ? ";" : ":")) {
    directory = directory.replace(/^"(.*)"$/, "$1")
    if (!path.isAbsolute(directory) || excluded(directory)) continue
    const file = path.resolve(directory, platform === "win32" ? "gh.exe" : "gh")
    if (insideCwd(file)) continue
    try {
      const resolved = realpath(file)
      if (!excluded(resolved) && !insideCwd(resolved) && executable(resolved)) return resolved
    } catch {}
  }
  throw commandError({ code: "ENOENT" }, "")
}

function commandEnvironment(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([name]) =>
    !/^(?:GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_ENTERPRISE_TOKEN|GH_DEBUG)$/i.test(name)))
}

function refreshPendingError() {
  const error = new Error("Enterprise GitHub credential refresh is still running; wait for gh to finish, then restart the proxy if it remains stalled")
  error.code = "ERR_ENTERPRISE_REFRESH_PENDING"
  return error
}

async function waitForCommand(promise, host, waitMs) {
  let timer
  try {
    return await Promise.race([promise, new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(refreshPendingError()), waitMs)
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
  if (error?.code === "ERR_ENTERPRISE_PATH") {
    return Object.assign(new Error("Enterprise sign-in cannot run from a working directory containing the PATH delimiter; move to another directory"),
      { code: "ERR_ENTERPRISE_PATH" })
  }
  const failure = new Error(error?.code === "ENOENT"
    ? "GitHub CLI (gh) is required for enterprise sign-in; install it first"
    : `Cannot read enterprise GitHub sign-in; run gh auth login --hostname ${host} --web`)
  failure.code = error?.code === "ENOENT" ? "ENOENT" : "ERR_ENTERPRISE_AUTH"
  return failure
}

export function createEnterpriseTokenProvider(host, {
  exec = execute, now = Date.now, env = process.env, waitMs = 30000, ghPath,
} = {}) {
  host = validateGithubHost(host)
  if (host === "github.com") throw new Error("Enterprise credentials require a *.ghe.com host")
  let command = ghPath
  let cachedToken, cachedError, checkedAt, pending, stalled = false
  return async () => {
    if (pending && stalled) throw refreshPendingError()
    if (checkedAt !== undefined && now() - checkedAt < 60000) {
      if (cachedError) throw cachedError
      return cachedToken
    }
    pending ??= (async () => {
      try {
        // gh api renews expiring credentials before gh auth token reads them.
        const options = { ...commandOptions, env: commandEnvironment(env) }
        command ??= findGithubCli(env)
        await exec(command, ["api", "--hostname", host, "user", "--silent"], options)
        const { stdout } = await exec(command, ["auth", "token", "--hostname", host], options)
        const token = stdout.trim()
        if (!token || /[^\x21-\x7e]/.test(token)) throw new Error("Invalid enterprise token")
        cachedToken = token
        cachedError = undefined
        checkedAt = now()
        return token
      } catch (error) {
        // Child-process errors include stdout/stderr, which may contain tokens.
        if (error?.code === "ENOENT" && ghPath === undefined) command = undefined
        cachedToken = undefined
        cachedError = commandError(error, host)
        checkedAt = now()
        throw cachedError
      }
    })().finally(() => { pending = undefined; stalled = false })
    // A caller may stop waiting, but never kill gh during credential rotation.
    try {
      return await waitForCommand(pending, host, waitMs)
    } catch (error) {
      if (error.code === "ERR_ENTERPRISE_REFRESH_PENDING" && pending) stalled = true
      throw error
    }
  }
}

export async function signInEnterprise(host, {
  switchAccount = false, exec = execute, spawnImpl = spawn, env = process.env, waitMs = 30000, ghPath,
} = {}) {
  host = validateGithubHost(host)
  const options = { ...commandOptions, env: commandEnvironment(env) }
  const command = ghPath ?? findGithubCli(env)
  if (!switchAccount) {
    try {
      const { stdout } = await waitForCommand(exec(command,
        ["auth", "status", "--active", "--hostname", host, "--json", "hosts"], options), host, waitMs)
      const { hosts } = JSON.parse(stdout)
      if (!hosts || typeof hosts !== "object" || Array.isArray(hosts) ||
          Object.keys(hosts).some((key) => key !== host) ||
          (Object.hasOwn(hosts, host) && !Array.isArray(hosts[host]))) throw new Error("Malformed GitHub CLI status")
      const accounts = hosts[host] ?? []
      if (accounts.some((account) => !account || typeof account.active !== "boolean" || typeof account.state !== "string")) {
        throw new Error("Malformed GitHub CLI account")
      }
      if (accounts.some((account) => account.active === true && account.state === "success")) return
      if (accounts.length) throw new Error("Enterprise account verification failed")
    } catch (error) {
      // Only a confirmed absence of credentials should open a browser automatically.
      if (error.code === "ERR_ENTERPRISE_REFRESH_PENDING") throw error
      if (error.code !== 1 || !/^You are not logged into any accounts\b/.test(error.stderr ?? "")) {
        throw commandError(error, host)
      }
    }
  }
  let child
  try {
    child = spawnImpl(command, ["auth", "login", "--hostname", host, "--web", "--skip-ssh-key"],
      { stdio: "inherit", env: options.env })
    const [code] = await once(child, "exit")
    if (code !== 0) throw new Error("Enterprise sign-in did not complete")
  } catch (error) {
    throw commandError(error, host)
  }
}
