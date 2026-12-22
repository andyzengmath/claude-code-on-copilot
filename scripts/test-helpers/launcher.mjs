// Fixtures for the launcher tests. They are split across files because node --test runs
// files in parallel but each file's tests in turn, and a launch takes seconds in Git Bash.
import { spawn, spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { existsSync } from "node:fs"
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import net from "node:net"
import { tmpdir } from "node:os"
import { delimiter, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { savePrivateJson } from "../credentials.mjs"

export const root = fileURLToPath(new URL("../../", import.meta.url))
const cliFile = fileURLToPath(new URL("../cli.mjs", import.meta.url))
export const bash = process.env.COPILOT_TEST_BASH || (process.platform === "win32"
  ? [
    join(process.env.ProgramFiles || "C:\\Program Files", "Git", "bin", "bash.exe"),
    join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Git", "bin", "bash.exe"),
  ].find(existsSync)
  : spawnSync("bash", ["--version"], { stdio: "ignore" }).status === 0 ? "bash" : undefined)
export const options = { skip: !bash && "Bash (Git Bash on Windows) is needed for launcher fixtures", timeout: 120000 }

export async function availablePort() {
  const reservation = createServer()
  reservation.listen(0, "127.0.0.1")
  await once(reservation, "listening")
  const port = reservation.address().port
  await new Promise((resolve) => reservation.close(resolve))
  return port
}

async function shutdownProxy(env) {
  await new Promise((resolve, reject) => {
    const socket = net.connect(env.TEST_CONTROL_PIPE)
    const finish = () => { socket.destroy(); resolve() }
    socket.setTimeout(2000, finish)
    socket.on("connect", () => socket.end(env.TEST_CONTROL_TOKEN))
    socket.on("close", finish)
    socket.on("error", (error) => {
      if (["ENOENT", "ECONNREFUSED", "ECONNRESET", "EPIPE"].includes(error.code)) finish()
      else reject(error)
    })
  })
}

export async function setup(t, port, key = "launcher-fixture-key") {
  const directory = await mkdtemp(join(tmpdir(), "copilot launcher "))
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !/^(?:copilot_|web_search_|websearch_provider$|anthropic_|brave_api_key$|serper_api_key$|exa_api_key$|parallel_api_key$|path$|bash_env$|env$|shellopts$|bashopts$|node_options$|node_use_env_proxy$)/i.test(name)))
  const oldPath = Object.entries(process.env).find(([name]) => name.toLowerCase() === "path")?.[1] ?? ""
  Object.assign(env, {
    PATH: `${directory}${delimiter}${oldPath}`,
    COPILOT_AUTH_FILE: join(directory, "auth.json"),
    COPILOT_PROXY_KEY_FILE: join(directory, "key.json"),
    COPILOT_PROXY_HOST: "127.0.0.1",
    COPILOT_PROXY_PORT: String(port),
    TEST_REAL_NODE: process.execPath,
    TEST_CLAUDE_APP: join(directory, "client.mjs"),
    TEST_CLIENT_RESULT: join(directory, "client-result.json"),
    TEST_PROXY_HOOK: pathToFileURL(join(directory, "proxy-hook.mjs")).href,
    TEST_CONTROL_PIPE: process.platform === "win32" ? `\\\\.\\pipe\\copilot-launch-${randomUUID()}` : join(directory, "control.sock"),
    TEST_CONTROL_TOKEN: randomUUID(),
    // Where the launcher puts the log of a proxy it starts, here instead of the user's folders.
    LOCALAPPDATA: join(directory, "local app data"),
    XDG_STATE_HOME: join(directory, "state"),
    // Stale client settings from older instructions must not reach Claude Code.
    ANTHROPIC_API_KEY: "copilot-proxy",
    ANTHROPIC_AUTH_TOKEN: "stale-fixture-auth-token",
  })
  await savePrivateJson(env.COPILOT_AUTH_FILE, { access_token: "launcher-fixture-upstream-token" })
  await savePrivateJson(env.COPILOT_PROXY_KEY_FILE, { api_key: key })
  await writeFile(join(directory, "node"), `#!/bin/bash
if [[ "$#" -eq 1 && "$1" == */proxy.mjs ]]; then
  exec "$TEST_REAL_NODE" --import "$TEST_PROXY_HOOK" "$@"
fi
exec "$TEST_REAL_NODE" "$@"
`, { mode: 0o755 })
  await writeFile(join(directory, "docker"), "#!/bin/bash\nexit 1\n", { mode: 0o755 })
  await writeFile(join(directory, "claude"), '#!/bin/bash\nexec "$TEST_REAL_NODE" "$TEST_CLAUDE_APP" "$@"\n', { mode: 0o755 })
  // The package command runs the first bash on PATH, Homebrew's on a Mac runner.
  // A bare name is looked up here first: a link named bash to "bash" would point to itself.
  if (process.env.COPILOT_TEST_BASH && process.platform !== "win32") {
    const name = process.env.COPILOT_TEST_BASH
    const target = name.includes("/") ? resolve(name)
      : (process.env.PATH ?? "").split(delimiter).map((folder) => join(folder, name)).find((file) => existsSync(file)) ?? name
    await symlink(target, join(directory, "bash"))
  }
  await writeFile(env.TEST_CLAUDE_APP, `
import { writeFile } from "node:fs/promises";
const response = await fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages", {
  method: "POST", headers: {authorization: "Bearer " + process.env.ANTHROPIC_AUTH_TOKEN, "content-type":"application/json"}, body:"null",
  signal: AbortSignal.timeout(3000)
});
await response.arrayBuffer();
await writeFile(process.env.TEST_CLIENT_RESULT, JSON.stringify({
  base: process.env.ANTHROPIC_BASE_URL, keyAccepted: response.status === 400,
  apiKeyUnset: !("ANTHROPIC_API_KEY" in process.env), autoModeServer: process.env.CLAUDE_CODE_AUTO_MODE_SERVER,
  args: process.argv.slice(2)
}));
console.log("fixture client finished");
`)
  await writeFile(join(directory, "proxy-hook.mjs"), `
import { writeFileSync } from "node:fs";
import net from "node:net";
globalThis.fetch = async () => { throw new Error("Fixture forbids all upstream API calls"); };
if (process.env.TEST_PROXY_EXIT) {
  console.error(process.env.TEST_PROXY_EXIT);
  process.exit(1);
}
if (process.env.TEST_PROXY_PID_FILE) writeFileSync(process.env.TEST_PROXY_PID_FILE, String(process.pid));
// A proxy that reads another sign-in than the launcher's, as one that took the port first could.
if (process.env.TEST_PROXY_AUTH_FILE) process.env.COPILOT_AUTH_FILE = process.env.TEST_PROXY_AUTH_FILE;
const control = net.createServer(socket => {
  socket.once("data", data => {
    if (data.toString() === process.env.TEST_CONTROL_TOKEN) {
      socket.end(() => process.exit(0));
      return;
    }
    socket.end();
  });
});
control.listen(process.env.TEST_CONTROL_PIPE);
control.unref();
`)
  t.after(async () => { await shutdownProxy(env); await rm(directory, { recursive: true, force: true }) })
  return { env, directory }
}

// `cli`: run the launcher through the package command, as npx does, in `cwd`.
// `detached`: in a process group of its own, as a shell runs a job (not on Windows).
export async function launch(t, env, args = [], { trace = false, cli = false, cwd = root, detached = false } = {}) {
  const [file, ...prefix] = cli ? [process.execPath, cliFile, "launch"] : [bash, ...(trace ? ["-x"] : []), "scripts/launch.sh"]
  const child = spawn(file, [...prefix, ...args], { cwd, env, detached, stdio: ["ignore", "pipe", "pipe"] })
  let stdout = ""
  let stderr = ""
  child.stdout.on("data", (chunk) => { stdout += chunk })
  child.stderr.on("data", (chunk) => { stderr += chunk })
  const closed = new Promise((resolve) => child.once("close", resolve))
  t.after(async () => {
    if (child.exitCode === null && !child.killed) child.kill()
    await shutdownProxy(env)
    await closed
  })
  // A launch takes 1-2 s in CI, but over 35 s through the Docker fallback on a loaded Windows machine.
  const timer = setTimeout(() => child.kill(), 90000)
  try {
    const code = await new Promise((resolve, reject) => {
      child.once("error", reject)
      child.once("exit", resolve)
    })
    // `closed`: when the launcher's output ends, which a process it leaves running can delay.
    return { code, stdout, stderr, closed, pid: child.pid }
  } finally { clearTimeout(timer) }
}
