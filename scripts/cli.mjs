#!/usr/bin/env node
// The package's command, for npx: the proxy, GitHub sign-in and the launcher.
import { spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync, readFileSync } from "node:fs"
import { constants } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const name = "claude-code-on-copilot"
const self = process.env.npm_lifecycle_event === "npx" ? `npx ${name}` : name
const repository = "https://github.com/andyzengmath/claude-code-on-copilot"
const usage = `Usage: ${self} [command]

Commands:
  (none)            Run the proxy in this terminal
  auth              Sign in to GitHub with a device code; needed once
  launch [args...]  Start the proxy if needed, then Claude Code with these arguments
                    (needs Bash; Git Bash on Windows)
  history-sync ...  Share local Code history between Claude Desktop's modes (macOS)
  --print-api-key   Print the local API key, which Claude Code needs as ANTHROPIC_AUTH_TOKEN
  --help            Show this help
  --version         Show the version

The proxy reads its settings from environment variables:
${repository}/blob/main/docs/configuration.md`

async function run(failure, work) {
  try {
    await work()
  } catch (error) {
    console.error(`${failure}: ${error.message}`)
    process.exitCode = 1
  }
}

// Git for Windows' Bash. The bash.exe on PATH can be WSL's, which would run
// the launcher in Linux, apart from this Node.js and the saved credentials.
function findBash() {
  if (process.platform !== "win32" || process.env.MSYSTEM) return "bash"
  const roots = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"],
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Programs")]
  return roots.filter(Boolean).map((root) => join(root, "Git", "bin", "bash.exe")).find(existsSync)
}

async function launch(args) {
  const bash = findBash()
  if (!bash) {
    throw new Error(`it needs Git Bash, which was not found. Run the proxy with ${self} instead, and start Claude Code as in ${repository}#windows-powershell`)
  }
  let script = fileURLToPath(new URL("./launch.sh", import.meta.url))
  // The launcher finds its directory with dirname, which needs forward slashes.
  if (process.platform === "win32") script = script.replaceAll("\\", "/")
  const child = spawn(bash, [script, ...args], { stdio: "inherit" })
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
  console.log(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version)
} else if (Number(process.versions.node.split(".")[0]) < 22) {
  console.error(`Node.js 22 or newer is required; this is ${process.version}.`)
  process.exitCode = 1
} else if (command === undefined || command === "--print-api-key") {
  await run("Proxy startup failed", async () => {
    const { startServer } = await import("./proxy.mjs")
    await startServer({ args: process.argv.slice(2), command: self, signInCommand: `${self} auth` })
  })
} else if (command === "auth" && rest.length === 0) {
  await run("Authentication failed", async () => {
    const { main } = await import("./auth.mjs")
    await main({ proxyCommand: self })
  })
} else if (command === "launch") {
  await run("Launch failed", () => launch(rest))
} else if (command === "history-sync") {
  if (process.platform === "darwin") {
    await run("History sync failed", async () => {
      const script = fileURLToPath(new URL("./desktop-history-sync.py", import.meta.url))
      const child = spawn("python3", ["-B", script, ...rest], { stdio: "inherit" })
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
