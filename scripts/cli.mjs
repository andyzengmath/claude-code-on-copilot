#!/usr/bin/env node
// The package's command, for npx: the proxy, GitHub sign-in and the launcher.
import { spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync, readFileSync } from "node:fs"
import { constants } from "node:os"
import { delimiter, isAbsolute, join } from "node:path"
import { fileURLToPath } from "node:url"
import { packageVersion } from "./package-version.mjs"

const name = "claude-code-on-copilot"
const repository = "https://github.com/andyzengmath/claude-code-on-copilot"

// The tag of this version's release on GitHub, which the messages below name;
// without a readable version, they name main.
const version = packageVersion()
const release = version && `v${version}`
const docs = `${repository}/blob/${release ?? "main"}`

// How the user runs this command, for the messages that name it. npx sets no
// variable with the package as typed, but records it in the folder whose
// node_modules holds this package. Until the npm release, the bare name would
// install whichever package registers it, so the fallback names this
// version's release on GitHub, as the README's commands do.
function invokedAs() {
  if (process.env.npm_lifecycle_event !== "npx") return name
  let packages
  try {
    packages = JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8"))?._npx?.packages
  } catch {
    // Deliberately empty: without a readable record, the fallback below applies.
  }
  const spec = Array.isArray(packages) && packages.length === 1 ? packages[0] : undefined
  // The command reaches the proxy's log, Docker's settings and error
  // responses, so it is shown as typed only if it can't hold a credential, as
  // a Git URL can: an npm package name with an optional version or tag, or
  // GitHub shorthand with an optional #ref. Both can be copied as shown.
  if (typeof spec === "string" && (/^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*(?:@[\w.+-]+)?$/.test(spec) ||
      /^(?:github:)?[\w-]+\/[\w.-]+(?:#[\w./+-]+)?$/.test(spec))) return `npx ${spec}`
  return `npx github:andyzengmath/${name}${release ? `#${release}` : ""}`
}
const self = invokedAs()
const usage = `Usage: ${self} [command]

Commands:
  (none)            Run the proxy in this terminal
  auth              Sign in to GitHub with a device code; needed once
  auth --switch     Sign in again, for example with another GitHub account
  launch [args...]  Start the proxy if needed, then Claude Code with these arguments
                    (needs Bash; Git Bash on Windows)
  history-sync ...  Share local Code history between Claude Desktop's modes (macOS)
  --print-api-key   Print the local API key, which Claude Code needs as ANTHROPIC_AUTH_TOKEN
  --help            Show this help
  --version         Show the version

The proxy reads its settings from environment variables:
${docs}/docs/configuration.md`

async function run(failure, work) {
  try {
    await work()
  } catch (error) {
    console.error(`${failure}: ${error.message}`)
    process.exitCode = 1
  }
}

// The folder that a PATH entry names: Windows allows the entry in quotes.
function pathFolder(entry) {
  return process.platform === "win32" ? entry.replace(/^"(.*)"$/, "$1") : entry
}

// Under npx, npm puts its own folders ahead of the user's PATH: the npx
// cache's node_modules/.bin, the current folder's and every parent's, and its
// node-gyp-bin. A project could then supply the bash, claude, node, docker or
// python3 that this command starts, which would run before Claude Code's
// trust prompt, with the local key. So those folders are left out, and so are
// empty and relative entries, which name folders in the current one.
function userPath(path = "") {
  if (process.env.npm_lifecycle_event !== "npx") return path
  return path.split(delimiter).filter((entry) => {
    const folder = pathFolder(entry)
    return isAbsolute(folder) && !/(?:^|[\\/])(?:node_modules[\\/]\.bin|node-gyp-bin)[\\/]*$/i.test(folder)
  }).join(delimiter)
}

// The name by which the programs this command starts find PATH: on macOS and
// Linux, PATH; on Windows, which ignores its case, the first of its spellings
// in sorted order, the only one that Node.js passes on.
function pathName(env) {
  if (process.platform !== "win32") return "PATH"
  return Object.keys(env).filter((key) => /^path$/i.test(key)).sort()[0] ?? "PATH"
}

// The environment of a program this command starts, with that PATH, which
// Windows may spell Path.
function childEnvironment(variables) {
  const npx = process.env.npm_lifecycle_event === "npx"
  // npm's entry for this folder's node_modules/.bin would split at the
  // delimiter, and put a piece of this folder's path ahead of the user's PATH.
  if (npx && process.cwd().includes(delimiter)) {
    throw new Error(`the path of the current folder, ${process.cwd()}, contains "${delimiter}", which separates the folders in PATH, so npx's entry for its node_modules/.bin splits into other folders that could supply programs. Run npx from a folder whose path has no "${delimiter}".`)
  }
  const env = { ...process.env, ...variables }
  const keys = Object.keys(env).filter((key) => /^path$/i.test(key))
  for (const key of keys) env[key] = userPath(env[key])
  // PATH is checked under the name that programs read: if it is empty,
  // Node.js looks for them in the current folder. On Windows, the other
  // spellings are left out, as Node.js would leave them.
  const name = pathName(env)
  if (process.platform === "win32") for (const key of keys) if (key !== name) delete env[key]
  if (npx && !env[name]) {
    throw new Error("PATH lists no folder once npx's node_modules/.bin folders and empty or relative entries are left out, so the programs that this command starts couldn't be found. Run npx from a shell whose PATH lists your folders.")
  }
  return env
}

// Git for Windows' Bash, by its full path. Windows looks for a bare "bash" in
// the current directory first, and the bash.exe in System32 or WindowsApps is
// WSL's, which would run the launcher in Linux, apart from this Node.js and the
// saved credentials. Git Bash sets MSYSTEM and puts its own bash on PATH,
// which is searched as the launcher will see it, in `env`, without npm's folders.
function findBash(env) {
  if (process.platform !== "win32") return "bash"
  const pathDirectories = process.env.MSYSTEM
    ? (env[pathName(env)] ?? "").split(delimiter).map(pathFolder)
      .filter((directory) => isAbsolute(directory) && !/[\\/](?:system32|windowsapps)[\\/]?$/i.test(directory))
    : []
  const roots = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"],
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Programs")]
  return [...pathDirectories, ...roots.filter(Boolean).map((root) => join(root, "Git", "bin"))]
    .map((directory) => join(directory, "bash.exe")).find(existsSync)
}

async function launch(args) {
  // The launcher names the sign-in command, and passes it to a proxy it starts.
  const env = childEnvironment({ COPILOT_SIGN_IN_COMMAND: `${self} auth` })
  const bash = findBash(env)
  if (!bash) {
    throw new Error(`it needs Git Bash, which was not found. Run the proxy with ${self} instead, and start Claude Code as in ${docs}/README.md#windows-powershell`)
  }
  let script = fileURLToPath(new URL("./launch.sh", import.meta.url))
  // The launcher finds its directory with dirname, which needs forward slashes.
  if (process.platform === "win32") script = script.replaceAll("\\", "/")
  const child = spawn(bash, [script, ...args], { stdio: "inherit", env })
  // Ctrl+C and a closed terminal reach the launcher and Claude Code directly.
  process.on("SIGINT", () => {})
  process.on("SIGHUP", () => {})
  process.on("SIGTERM", () => child.kill("SIGTERM"))
  const [code, signal] = await once(child, "exit")
  process.exitCode = code ?? 128 + (constants.signals[signal] ?? 0)
}

const [command, ...rest] = process.argv.slice(2)
if (command === "--help" || command === "-h") {
  console.log(usage)
} else if (command === "--version") {
  console.log(version ?? "unknown")
} else if (Number(process.versions.node.split(".")[0]) < 22) {
  console.error(`Node.js 22 or newer is required; this is ${process.version}.`)
  process.exitCode = 1
} else if (command === undefined || command === "--print-api-key") {
  await run("Proxy startup failed", async () => {
    const { startServer } = await import("./proxy.mjs")
    await startServer({ args: process.argv.slice(2), command: self, signInCommand: `${self} auth` })
  })
} else if (command === "auth" && (rest.length === 0 || (rest.length === 1 && rest[0] === "--switch"))) {
  await run("Authentication failed", async () => {
    const { main } = await import("./auth.mjs")
    await main({ command: self, switchAccount: rest[0] === "--switch" })
  })
} else if (command === "launch") {
  await run("Launch failed", () => launch(rest))
} else if (command === "history-sync") {
  if (process.platform === "darwin") {
    await run("History sync failed", async () => {
      const script = fileURLToPath(new URL("./desktop-history-sync.py", import.meta.url))
      const child = spawn("python3", ["-B", script, ...rest], { stdio: "inherit", env: childEnvironment() })
      const [code, signal] = await once(child, "exit")
      process.exitCode = code ?? 128 + (constants.signals[signal] ?? 0)
    })
  } else {
    console.error("The history sync runs only on macOS.")
    process.exitCode = 1
  }
} else {
  console.error(usage)
  process.exitCode = 1
}
