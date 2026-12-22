import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { createHash, createHmac, randomUUID } from "node:crypto"
import { once } from "node:events"
import { existsSync } from "node:fs"
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import net from "node:net"
import { tmpdir } from "node:os"
import { delimiter, dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import test from "node:test"
import { onlyAllows, savePrivateJson } from "./credentials.mjs"
import { fixture } from "./test-helpers/gateway.mjs"
import { BUILD } from "./version.mjs"

const root = fileURLToPath(new URL("../", import.meta.url))
const cliFile = fileURLToPath(new URL("./cli.mjs", import.meta.url))
const bash = process.env.COPILOT_TEST_BASH || (process.platform === "win32"
  ? [
    join(process.env.ProgramFiles || "C:\\Program Files", "Git", "bin", "bash.exe"),
    join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Git", "bin", "bash.exe"),
  ].find(existsSync)
  : spawnSync("bash", ["--version"], { stdio: "ignore" }).status === 0 ? "bash" : undefined)
const options = { skip: !bash && "Bash (Git Bash on Windows) is needed for launcher fixtures", timeout: 120000 }

async function availablePort() {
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

async function setup(t, port, key = "launcher-fixture-key") {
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

// `cli`: run the launcher through the package command, as npx does.
async function launch(t, env, args = [], { trace = false, cli = false } = {}) {
  const [file, ...prefix] = cli ? [process.execPath, cliFile, "launch"] : [bash, ...(trace ? ["-x"] : []), "scripts/launch.sh"]
  const child = spawn(file, [...prefix, ...args], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] })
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
    return { code, stdout, stderr, closed }
  } finally { clearTimeout(timer) }
}

test("launcher refuses a healthy service whose API key differs from its configured key", options, async (t) => {
  const f = await fixture(t, () => assert.fail("no upstream calls expected"))
  const { env } = await setup(t, f.server.address().port, "a-different-fixture-key")
  const result = await launch(t, env)
  assert.notEqual(result.code, 0)
  assert.equal(existsSync(env.TEST_CLIENT_RESULT), false)
  assert.equal((await fetch(`${f.base}/health`)).status, 200)
})

test("launcher hands the configured key to Claude as its auth token and unsets an inherited API key", options, async (t) => {
  const f = await fixture(t, () => assert.fail("no upstream calls expected"))
  const { env } = await setup(t, f.server.address().port, f.key)
  const result = await launch(t, env, ["-p", "fixture with spaces"])
  assert.equal(result.code, 0, result.stderr)
  const client = JSON.parse(await readFile(env.TEST_CLIENT_RESULT, "utf8"))
  assert.equal(client.keyAccepted, true)
  // Unset, not empty: interactive Claude Code asks before using an API key.
  assert.equal(client.apiKeyUnset, true)
  assert.equal(client.autoModeServer, "0")
  assert.equal(client.base, f.base)
  assert.deepEqual(client.args, ["-p", "fixture with spaces"])
  // The reused proxy runs this checkout's code, so there is nothing to restart.
  assert.doesNotMatch(result.stderr, /Warning: the proxy/)
})

// A proxy that holds the key but runs other code, such as one started before
// an update, is still used, with a warning that says how to restart it.
for (const build of ["0123456789ab", undefined]) {
  test(`launcher warns that a reused proxy ${build ? "runs another build" : "reports no build"}, and says how to restart it`, options, async (t) => {
    const key = "launcher-fixture-key"
    const server = createServer((req, res) => {
      const nonce = new URL(req.url, "http://localhost").searchParams.get("nonce")
      res.writeHead(nonce ? 200 : 400, { "content-type": "application/json" })
      res.end(JSON.stringify(nonce ? {
        status: "ok", provider: "github-copilot", api_key_required: true, version: "1.0.0", build,
        key_proof: createHmac("sha256", key).update(`claude-code-copilot health ${nonce}`).digest("hex"),
      } : { type: "error", error: { type: "invalid_request_error", message: "fixture" } }))
    })
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    t.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)) })
    const port = server.address().port
    const { env } = await setup(t, port, key)
    // The package command passes its sign-in command, which a recreated container must keep.
    const signIn = build ? "npx github:fixture/claude-code-on-copilot#main auth" : undefined
    if (signIn) env.COPILOT_SIGN_IN_COMMAND = signIn
    const result = await launch(t, env)
    assert.equal(result.code, 0, result.stderr)
    assert.equal(JSON.parse(await readFile(env.TEST_CLIENT_RESULT, "utf8")).keyAccepted, true)
    assert.match(result.stderr, build
      ? new RegExp(`Warning: the proxy on port ${port} runs build ${build}, not this launcher's build [0-9a-f]{12}\\.`)
      : new RegExp(`Warning: the proxy on port ${port} reports no build, so it is older than this launcher \\(build [0-9a-f]{12}\\)\\.`))
    assert.match(result.stderr, /docker compose -f \S*docker-compose\.yml up -d --build --force-recreate --no-deps proxy/)
    const assignment = result.stderr.match(/^ +COPILOT_SIGN_IN_COMMAND=(.+) \\$/m)?.[1]
    if (signIn) {
      assert.ok(assignment, result.stderr)
      assert.equal(spawnSync(bash, ["-c", `value=${assignment}; printf %s "$value"`], { encoding: "utf8" }).stdout, signIn)
    } else {
      assert.equal(assignment, undefined, result.stderr)
    }
    assert.match(result.stderr, new RegExp(`stop the node process that serves port ${port}, then run this launcher again`))
    assert.equal(result.stderr.includes(key), false)
  })
}

// A proxy whose scripts directory could not be read reports the build "unknown",
// which says nothing about its code.
test("launcher does not compare a reused proxy's build ID that is not one", options, async (t) => {
  const key = "launcher-fixture-key"
  const server = createServer((req, res) => {
    const nonce = new URL(req.url, "http://localhost").searchParams.get("nonce")
    res.writeHead(nonce ? 200 : 400, { "content-type": "application/json" })
    res.end(JSON.stringify(nonce ? {
      status: "ok", provider: "github-copilot", api_key_required: true, version: "1.0.0", build: "unknown",
      key_proof: createHmac("sha256", key).update(`claude-code-copilot health ${nonce}`).digest("hex"),
    } : { type: "error", error: { type: "invalid_request_error", message: "fixture" } }))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)) })
  const { env } = await setup(t, server.address().port, key)
  const result = await launch(t, env)
  assert.equal(result.code, 0, result.stderr)
  assert.equal(JSON.parse(await readFile(env.TEST_CLIENT_RESULT, "utf8")).keyAccepted, true)
  assert.doesNotMatch(result.stderr, /Warning: the proxy/)
})

// A Docker proxy keeps reading the auth file that it mounted after a new
// sign-in replaced it, until it restarts. The proxy proves which sign-in it
// reads, and the launcher asks Docker only when that isn't the one here.
// `reads`: "current", or "old" until a fake restart; `container`: whether
// Compose lists this project's container; `mounts`: the auth file it mounts.
async function reuseProvingProxy(t, { reads, container = true, mounts, restart = "ok", prepare }) {
  const key = "launcher-fixture-key"
  let env
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost")
    if (url.pathname === "/fixture-stop") {
      res.end()
      server.close()
      server.closeAllConnections()
      return
    }
    const nonce = url.searchParams.get("nonce")
    const digest = reads === "current" || existsSync(env.TEST_RESTARTED)
      ? createHash("sha256").update(await readFile(env.COPILOT_AUTH_FILE)).digest("hex") : "0".repeat(64)
    res.writeHead(nonce ? 200 : 400, { "content-type": "application/json" })
    res.end(JSON.stringify(nonce ? {
      status: "ok", provider: "github-copilot", api_key_required: true, version: "1.0.0", build: BUILD,
      key_proof: createHmac("sha256", key).update(`claude-code-copilot health ${nonce}`).digest("hex"),
      auth_proof: createHmac("sha256", key).update(`claude-code-copilot auth ${nonce} ${digest}`).digest("hex"),
    } : {}))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)) })
  const port = server.address().port
  const fixtures = await setup(t, port, key)
  env = fixtures.env
  Object.assign(env, {
    TEST_DOCKER_CALLS: join(fixtures.directory, "docker-calls"),
    TEST_DOCKER_INSPECT: join(fixtures.directory, "inspect.json"),
    TEST_DOCKER_PS: container ? "fixture-container" : "",
    TEST_DOCKER_RESTART: restart,
    TEST_RESTARTED: join(fixtures.directory, "restarted"),
    TEST_STOP_URL: `http://127.0.0.1:${port}/fixture-stop`,
  })
  await writeFile(env.TEST_DOCKER_INSPECT, JSON.stringify([{
    State: { Running: true },
    NetworkSettings: { Ports: { "18080/tcp": [{ HostIp: "127.0.0.1", HostPort: String(port) }] } },
    Mounts: [{ Type: "bind", Source: mounts ?? env.COPILOT_AUTH_FILE, Destination: "/run/secrets/copilot-auth.json" }],
  }]))
  await writeFile(join(fixtures.directory, "docker"), `#!/bin/bash
printf '%s|%s|%s\\n' "$("$TEST_REAL_NODE" -p 'process.cwd()')" "$COPILOT_AUTH_FILE" "$*" >> "$TEST_DOCKER_CALLS"
case "$1 $2" in
  "compose ps") printf '%s\\n' "$TEST_DOCKER_PS" ;;
  "inspect fixture-container") cat "$TEST_DOCKER_INSPECT" ;;
  "compose restart")
    if [[ "$TEST_DOCKER_RESTART" == ok ]]; then : > "$TEST_RESTARTED"; exit 0; fi
    if [[ "$TEST_DOCKER_RESTART" == gone ]]; then "$TEST_REAL_NODE" -e 'fetch(process.argv[1]).catch(() => {})' "$TEST_STOP_URL"; fi
    exit 1 ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 })
  await prepare?.(env)
  const result = await launch(t, env)
  const calls = existsSync(env.TEST_DOCKER_CALLS) ? (await readFile(env.TEST_DOCKER_CALLS, "utf8")).trim().split("\n") : []
  // Compose finds this project from the checkout's folder, with the launcher's credential paths.
  const ran = (args) => calls.includes(`${resolve(root)}|${env.COPILOT_AUTH_FILE}|${args}`)
  assert.equal(calls.some((call) => /^(?:compose )?(?:up|down|stop|rm|kill)\b/.test(call.split("|").pop())), false, calls.join("\n"))
  return { result, calls, ran, port, env }
}

test("launcher reuses a proxy that proves it reads the current sign-in without asking Docker", options, async (t) => {
  const { result, calls } = await reuseProvingProxy(t, { reads: "current" })
  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(calls, [])
  assert.doesNotMatch(result.stdout, /doesn't read the sign-in/)
})

test("launcher restarts this project's Docker proxy that still reads an old sign-in, then reuses it", options, async (t) => {
  const { result, ran, port, env } = await reuseProvingProxy(t, { reads: "old" })
  assert.equal(result.code, 0, result.stderr)
  assert.ok(ran("compose ps -q proxy") && ran("compose restart proxy"), result.stderr)
  assert.match(result.stdout, new RegExp(`^The proxy on port ${port} doesn't read the sign-in in .+; checking whether it is this project's Docker container\\.\\.\\.\\n` +
    "It is, and it still reads the auth file from before a new sign-in replaced it; restarting it\\.\\.\\.\\n✓ Docker proxy restarted\\n✓ Reusing compatible proxy", "m"))
  assert.equal(JSON.parse(await readFile(env.TEST_CLIENT_RESULT, "utf8")).keyAccepted, true)
})

test("launcher leaves a proxy that reads another sign-in but isn't this project's container, and says so", options, async (t) => {
  const { result, ran, port } = await reuseProvingProxy(t, { reads: "old", container: false })
  assert.equal(result.code, 0, result.stderr)
  assert.ok(ran("compose ps -q proxy"), result.stderr)
  assert.equal(ran("compose restart proxy"), false)
  assert.match(result.stderr, new RegExp(`Warning: no container of this project serves port ${port}, so the launcher leaves that proxy as it is`))
})

test("launcher doesn't restart this project's container when it mounts another auth file, and says how to recreate it", options, async (t) => {
  const other = join(tmpdir(), "another account's auth.json")
  const { result, ran } = await reuseProvingProxy(t, { reads: "old", mounts: other })
  assert.equal(result.code, 0, result.stderr)
  assert.equal(ran("compose restart proxy"), false)
  assert.ok(result.stderr.includes(`Warning: this project's Docker proxy reads ${other}, so restarting it wouldn't help.`), result.stderr)
  assert.match(result.stderr, /docker compose -f \S*docker-compose\.yml up -d --build --force-recreate --no-deps proxy/)
})

test("launcher keeps using the Docker proxy, with a warning, when its restart fails", options, async (t) => {
  const { result, ran, env } = await reuseProvingProxy(t, { reads: "old", restart: "fail" })
  assert.equal(result.code, 0, result.stderr)
  assert.ok(ran("compose restart proxy"))
  assert.match(result.stderr, /^Warning: the Docker proxy could not be restarted, so it still reads the old sign-in\.$/m)
  assert.equal(JSON.parse(await readFile(env.TEST_CLIENT_RESULT, "utf8")).keyAccepted, true)
})

test("launcher stops, and points to the container's log, when the Docker proxy is gone after its restart", options, async (t) => {
  const { result, ran, env } = await reuseProvingProxy(t, { reads: "old", restart: "gone" })
  assert.equal(result.code, 1)
  assert.ok(ran("compose restart proxy"))
  assert.match(result.stderr, /^✗ The Docker proxy did not become ready after its restart\. See: docker compose logs proxy/m)
  assert.equal(existsSync(env.TEST_CLIENT_RESULT), false)
})

// In Docker the proxy runs as root, which the owner check exempts.
test("launcher checks the sign-in file before it restarts the Docker proxy", options, async (t) => {
  const { result, ran, env } = await reuseProvingProxy(t, {
    reads: "old", prepare: (env) => savePrivateJson(env.COPILOT_AUTH_FILE, { access_token: " padded fixture token " }),
  })
  assert.equal(result.code, 1)
  assert.match(result.stderr, /^✗ Invalid authentication credential file: /m)
  assert.equal(ran("compose restart proxy"), false)
  assert.equal(existsSync(env.TEST_CLIENT_RESULT), false)
})

test("the package command's launch passes Claude Code's arguments through the launcher", options, async (t) => {
  const f = await fixture(t, () => assert.fail("no upstream calls expected"))
  const { env, directory } = await setup(t, f.server.address().port, f.key)
  // Records which bash runs the launcher, which must be the one under test. Every
  // bash reads BASH_ENV; the launcher's does so before it runs anything else.
  if (process.platform !== "win32") {
    env.TEST_LAUNCHER_BASH = join(directory, "bash-versions")
    env.BASH_ENV = join(directory, "bash-env.sh")
    await writeFile(env.BASH_ENV, 'printf "%s\\n" "$BASH_VERSION" >> "$TEST_LAUNCHER_BASH"\n')
  }
  const result = await launch(t, env, ["-p", "fixture with spaces"], { cli: true })
  assert.equal(result.code, 0, result.stderr)
  const client = JSON.parse(await readFile(env.TEST_CLIENT_RESULT, "utf8"))
  assert.equal(client.keyAccepted, true)
  assert.deepEqual(client.args, ["-p", "fixture with spaces"])
  if (process.platform !== "win32") {
    assert.equal((await readFile(env.TEST_LAUNCHER_BASH, "utf8")).split("\n")[0],
      spawnSync(bash, ["-c", 'printf %s "$BASH_VERSION"'], { encoding: "utf8" }).stdout)
  }
})

test("without a sign-in, the package command's launch names the package command's sign-in", options, async (t) => {
  const { env } = await setup(t, await availablePort())
  await rm(env.COPILOT_AUTH_FILE)
  // Run directly, the launcher names auth.mjs by its path, which through Git Bash is an MSYS path.
  const direct = await launch(t, env)
  assert.equal(direct.code, 1)
  assert.match(direct.stderr, /^ {2}node \S+\/scripts\/auth\.mjs$/m)
  const result = await launch(t, { ...env, npm_lifecycle_event: "" }, [], { cli: true })
  assert.equal(result.code, 1)
  assert.match(result.stderr, /^ {2}claude-code-on-copilot auth$/m)
})

test("launcher Node fallback stays available for other sessions after the initial Claude exits", options, async (t) => {
  const port = await availablePort()
  const { env } = await setup(t, port)
  const result = await launch(t, env)
  assert.equal(result.code, 0, result.stderr)
  const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) })
  assert.equal(response.status, 200)
})

// Where the launcher logs a proxy that it starts on `port`.
function proxyLog(env, port) {
  return join(process.platform === "win32" ? env.LOCALAPPDATA : env.XDG_STATE_HOME, "claude-code-on-copilot", `proxy-${port}.log`)
}

// In the launcher's terminal, the proxy's lines would land in Claude Code's
// screen, and a command capturing the launcher's output would wait for the proxy.
test("launcher Node fallback logs to a private file, so the launcher's output ends when the launcher exits", options, async (t) => {
  const port = await availablePort()
  const { env } = await setup(t, port)
  const result = await launch(t, env)
  assert.equal(result.code, 0, result.stderr)
  let timer
  const closed = await Promise.race([result.closed.then(() => true), new Promise((resolve) => { timer = setTimeout(resolve, 10000, false) })])
  clearTimeout(timer)
  assert.equal(closed, true, "the proxy kept the launcher's output open")
  const log = proxyLog(env, port)
  const folder = dirname(log)
  assert.match(await readFile(log, "utf8"), new RegExp(`listening on 127\\.0\\.0\\.1:${port}\\n`))
  assert.doesNotMatch(result.stdout + result.stderr, /listening on/)
  // Git Bash shows C:/..., which PowerShell reads too.
  assert.ok(result.stdout.includes(`\n  Its log: ${process.platform === "win32" ? log.replaceAll("\\", "/") : log}\n`), result.stdout)
  if (process.platform !== "win32") {
    assert.equal((await stat(folder)).mode & 0o777, 0o700)
    assert.equal((await stat(log)).mode & 0o777, 0o600)
  }
  assert.equal((await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) })).status, 200)
})

// The XDG spec says to ignore a relative XDG_STATE_HOME; the launcher runs from the checkout.
test("launcher ignores a relative XDG_STATE_HOME for the proxy's log", {
  ...options, skip: process.platform === "win32" ? "XDG_STATE_HOME applies outside Windows" : options.skip,
}, async (t) => {
  const port = await availablePort()
  const { env, directory } = await setup(t, port)
  const relative = `copilot-relative-state-${randomUUID()}`
  t.after(() => rm(join(root, relative), { recursive: true, force: true }))
  Object.assign(env, { XDG_STATE_HOME: relative, HOME: directory })
  const result = await launch(t, env)
  assert.equal(result.code, 0, result.stderr)
  assert.equal(existsSync(join(root, relative)), false)
  assert.match(await readFile(join(directory, ".local", "state", "claude-code-on-copilot", `proxy-${port}.log`), "utf8"), /listening on/)
})

// The file only keeps the proxy's lines out of Claude Code's screen, so it must not stop the launch.
test("when the log folder can't be written, the launcher logs to a private temporary file instead", {
  ...options, skip: process.platform !== "win32" && process.getuid?.() === 0 ? "root can write to a read-only folder" : options.skip,
}, async (t) => {
  const port = await availablePort()
  const { env, directory } = await setup(t, port)
  const blocked = join(directory, "blocked")
  const tmp = join(directory, "tmp")
  await mkdir(tmp)
  let folder
  if (process.platform === "win32") {
    // In Git Bash, a file where the folder belongs stands in for a folder the user can't write to.
    await mkdir(blocked)
    await writeFile(join(blocked, "claude-code-on-copilot"), "")
    env.LOCALAPPDATA = blocked
    env.TMPDIR = spawnSync(bash, ["-c", 'cygpath -u "$0"', tmp], { encoding: "utf8" }).stdout.trim()
    folder = `${blocked.replaceAll("\\", "/")}/claude-code-on-copilot`
  } else {
    // Read-only, and so still empty when the fixture folder is removed.
    await mkdir(blocked, { mode: 0o555 })
    env.XDG_STATE_HOME = join(blocked, "state")
    env.TMPDIR = tmp
    folder = join(env.XDG_STATE_HOME, "claude-code-on-copilot")
  }
  const result = await launch(t, env)
  assert.equal(result.code, 0, result.stderr)
  const name = (await readdir(tmp)).find((file) => file.startsWith(`claude-code-on-copilot-proxy-${port}.`))
  assert.ok(name, "no temporary log")
  const log = join(tmp, name)
  assert.match(await readFile(log, "utf8"), /listening on/)
  const shown = process.platform === "win32" ? log.replaceAll("\\", "/") : log
  const setting = process.platform === "win32" ? "LOCALAPPDATA" : "XDG_STATE_HOME"
  assert.ok(result.stderr.includes(`Warning: cannot write to ${folder}, so the proxy logs to ${shown}; set ${setting} to choose another folder.\n`), result.stderr)
  assert.ok(result.stdout.includes(`\n  Its log: ${shown}\n`), result.stdout)
  if (process.platform !== "win32") assert.equal((await stat(log)).mode & 0o777, 0o600)
})

// In Git Bash, $! is an MSYS PID, which means nothing to PowerShell.
test("launcher says how to stop the proxy it started, on Windows also by its Windows PID", options, async (t) => {
  const { env, directory } = await setup(t, await availablePort())
  env.TEST_PROXY_PID_FILE = join(directory, "proxy.pid")
  const result = await launch(t, env)
  assert.equal(result.code, 0, result.stderr)
  const pid = Number(await readFile(env.TEST_PROXY_PID_FILE, "utf8"))
  const bashPid = Number(result.stdout.match(/Stop it from Bash with: kill (\d+)\n/)?.[1])
  assert.ok(bashPid > 0, result.stdout)
  if (process.platform === "win32") {
    assert.match(result.stdout, new RegExp(`\\n {2}From PowerShell: Stop-Process -Id ${pid}\\n`))
  } else {
    assert.equal(bashPid, pid)
    assert.doesNotMatch(result.stdout, /Stop-Process/)
  }
})

test("when the proxy it starts fails, the launcher shows what the proxy logged during that start", options, async (t) => {
  const port = await availablePort()
  const { env } = await setup(t, port)
  const log = proxyLog(env, port)
  await mkdir(dirname(log), { recursive: true, mode: 0o700 })
  await writeFile(log, "an earlier proxy's line\n", { mode: 0o600 })
  env.TEST_PROXY_EXIT = "fixture proxy startup failure"
  const result = await launch(t, env)
  assert.equal(result.code, 1)
  assert.match(result.stderr, /✗ Proxy failed to start[^\n]*\nfixture proxy startup failure\n {2}Its log: /)
  assert.doesNotMatch(result.stderr, /an earlier proxy's line/)
  assert.equal(await readFile(log, "utf8"), "an earlier proxy's line\nfixture proxy startup failure\n")
  assert.equal(existsSync(env.TEST_CLIENT_RESULT), false)
})

// The proxy logs every request, and with COPILOT_LOG_SEARCH_QUERIES=1 every search.
test("a proxy that the launcher starts after its log passed 10 MiB begins a new log and keeps one earlier", options, async (t) => {
  const port = await availablePort()
  const { env } = await setup(t, port)
  const log = proxyLog(env, port)
  await mkdir(dirname(log), { recursive: true, mode: 0o700 })
  const earlier = Buffer.alloc(10 * 1024 * 1024 + 1, "earlier proxy line\n")
  await writeFile(log, earlier, { mode: 0o600 })
  const result = await launch(t, env)
  assert.equal(result.code, 0, result.stderr)
  assert.ok((await readFile(`${log}.1`)).equals(earlier), "the earlier log was not kept as .1")
  const current = await readFile(log, "utf8")
  assert.match(current, /listening on/)
  assert.doesNotMatch(current, /earlier proxy line/)
})

// The umask that keeps a new log private doesn't change an existing folder or file.
test("launcher makes an existing proxy log and its folder private", {
  ...options, skip: process.platform === "win32" ? "POSIX permissions only" : options.skip,
}, async (t) => {
  const port = await availablePort()
  const { env } = await setup(t, port)
  const log = proxyLog(env, port)
  await mkdir(dirname(log), { recursive: true })
  await writeFile(log, "an earlier proxy's line\n")
  await chmod(dirname(log), 0o755)
  await chmod(log, 0o644)
  const result = await launch(t, env)
  assert.equal(result.code, 0, result.stderr)
  assert.equal((await stat(dirname(log))).mode & 0o777, 0o700)
  assert.equal((await stat(log)).mode & 0o777, 0o600)
})

test("launcher shell tracing cannot print the local API key", options, async (t) => {
  const f = await fixture(t, () => assert.fail("no upstream calls expected"))
  const { env } = await setup(t, f.server.address().port, f.key)
  const result = await launch(t, env, [], { trace: true })
  assert.equal(result.code, 0)
  assert.equal(result.stdout.includes(f.key), false)
  assert.equal(result.stderr.includes(f.key), false)
})

test("launcher passes the local API key in no command line, which other local users can list", options, async (t) => {
  const port = await availablePort()
  const key = `argv-fixture-key-${randomUUID()}`
  const { env, directory } = await setup(t, port, key)
  env.TEST_ARGV_LOG = join(directory, "argv.log")
  env.TEST_REAL_ENV = spawnSync(bash, ["-c", "command -v env"], { encoding: "utf8" }).stdout.trim()
  const logged = (name, body) => `#!/bin/bash
{ printf '<<${name}>>'; printf ' %q' "$@"; printf '\\n'; } >> "$TEST_ARGV_LOG"
${body}
`
  // Docker is available but fails to start, so the probes, Docker, the Node fallback and Claude all run.
  const wrappers = {
    node: `if [[ "$#" -eq 1 && "$1" == */proxy.mjs ]]; then
  exec "$TEST_REAL_NODE" --import "$TEST_PROXY_HOOK" "$@"
fi
exec "$TEST_REAL_NODE" "$@"`,
    docker: `if [[ "$1" == info || ( "$1" == compose && "$2" == version ) ]]; then exit 0; fi
exit 1`,
    curl: "exit 1",
    env: 'exec "$TEST_REAL_ENV" "$@"',
    claude: 'exec "$TEST_REAL_NODE" "$TEST_CLAUDE_APP" "$@"',
  }
  for (const [name, body] of Object.entries(wrappers)) {
    await writeFile(join(directory, name), logged(name, body), { mode: 0o755 })
  }
  // Git Bash puts its own directories, which have env and curl, ahead of the inherited PATH.
  env.TEST_WRAPPERS = process.platform === "win32"
    ? spawnSync(bash, ["-c", 'cygpath -u "$0"', directory], { encoding: "utf8" }).stdout.trim() : directory
  await writeFile(join(directory, "path.sh"), 'PATH="$TEST_WRAPPERS:$PATH"\n')
  env.BASH_ENV = `${env.TEST_WRAPPERS}/path.sh`
  const result = await launch(t, env)
  assert.equal(result.code, 0, result.stderr)
  assert.equal(JSON.parse(await readFile(env.TEST_CLIENT_RESULT, "utf8")).keyAccepted, true)
  const calls = (await readFile(env.TEST_ARGV_LOG, "utf8")).trim().split("\n")
  const names = new Set(calls.map((line) => line.match(/^<<(\w+)>>/)?.[1]))
  for (const name of ["node", "docker", "env", "claude"]) assert.ok(names.has(name), `${name} was not run`)
  for (const line of calls) assert.equal(line.includes(key), false, `key in argv: ${line.slice(0, 120)}`)
})

for (const status of [404, 500, 200]) {
  test(`launcher rejects ${status === 200 ? "old unauthenticated" : status} health without stopping that service`, options, async (t) => {
    const server = createServer((req, res) => {
      // The old proxy on main answers only the exact paths /health and /.
      const health = status === 200 ? req.url === "/health" || req.url === "/" : req.url.startsWith("/health")
      if (health) {
        res.writeHead(status, { "content-type": "application/json" })
        res.end(JSON.stringify({
          status: "ok", provider: "github-copilot", ...(status === 200 ? {} : { api_key_required: true }),
        }))
      } else {
        res.writeHead(status === 200 ? 404 : 400)
        res.end("{}")
      }
    })
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    t.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)) })
    const port = server.address().port
    const { env } = await setup(t, port)
    const result = await launch(t, env)
    assert.notEqual(result.code, 0)
    assert.equal(existsSync(env.TEST_CLIENT_RESULT), false)
    assert.equal((await fetch(`http://127.0.0.1:${port}/health`)).status, status)
    if (status === 200) {
      assert.match(result.stderr, /older claude-code-copilot proxy/)
      assert.match(result.stderr, /docker rm -f claude-copilot-proxy/)
    }
  })
}

test("launcher never sends its key to a listener that cannot prove it holds the key", options, async (t) => {
  const seen = []
  const server = createServer((req, res) => {
    seen.push({ url: req.url, key: req.headers["x-api-key"] ?? req.headers.authorization ?? null })
    res.writeHead(req.url.startsWith("/health") ? 200 : 400, { "content-type": "application/json" })
    res.end(JSON.stringify({ status: "ok", provider: "github-copilot", api_key_required: true, key_proof: "00".repeat(32) }))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)) })
  const { env } = await setup(t, server.address().port)
  const result = await launch(t, env)
  assert.notEqual(result.code, 0)
  assert.equal(existsSync(env.TEST_CLIENT_RESULT), false)
  assert.ok(seen.length > 0)
  for (const request of seen) {
    assert.equal(request.key, null)
    assert.match(request.url, /^\/health\?nonce=[0-9a-f]{32}$/)
  }
})

test("a Docker startup command failure reaches the working Node fallback despite set-e", options, async (t) => {
  const port = await availablePort()
  const { env, directory } = await setup(t, port)
  env.TEST_DOCKER_ATTEMPT = join(directory, "docker-attempt")
  await writeFile(join(directory, "docker"), `#!/bin/bash
if [[ "$1" == info || ( "$1" == compose && "$2" == version ) ]]; then exit 0; fi
printf attempted > "$TEST_DOCKER_ATTEMPT"
exit 1
`, { mode: 0o755 })
  const result = await launch(t, env)
  assert.equal(result.code, 0, result.stderr)
  assert.equal(existsSync(env.TEST_DOCKER_ATTEMPT), true)
  assert.equal(JSON.parse(await readFile(env.TEST_CLIENT_RESULT, "utf8")).keyAccepted, true)
  assert.equal((await fetch(`http://127.0.0.1:${port}/health`)).status, 200)
})

// Without Docker, only the proxy that the launcher starts warns about a
// misspelled setting, and it writes the warning to its log.
test("launcher shows the startup warnings of the proxy it starts with Node", options, async (t) => {
  const port = await availablePort()
  const { env } = await setup(t, port)
  env.WEB_SEARCH_THIRDPARTY = "0"
  const result = await launch(t, env)
  assert.equal(result.code, 0, result.stderr)
  const warning = /^Warning: the proxy does not read WEB_SEARCH_THIRDPARTY, so it has no effect; did you mean WEB_SEARCH_THIRD_PARTY\?/m
  assert.match(result.stderr, warning)
  assert.match(await readFile(proxyLog(env, port), "utf8"), warning)
})

// Compose passes the container only the variables it maps, so the proxy in
// Docker cannot see a misspelled setting; the launcher must warn about it.
test("launcher warns about a misspelled setting before it starts Docker", options, async (t) => {
  const port = await availablePort()
  const { env, directory } = await setup(t, port)
  env.WEB_SEARCH_THIRDPARTY = "0"
  await writeFile(join(directory, "docker"), `#!/bin/bash
if [[ "$1" == info || ( "$1" == compose && "$2" == version ) ]]; then exit 0; fi
echo "fixture docker: $*" >&2
exit 1
`, { mode: 0o755 })
  const result = await launch(t, env)
  assert.equal(result.code, 0, result.stderr)
  // The Node fallback's proxy warns too, but only after Docker has been tried.
  const dockerStart = result.stderr.indexOf("fixture docker: compose up")
  assert.ok(dockerStart > 0, result.stderr)
  assert.ok(result.stderr.lastIndexOf("the proxy does not read WEB_SEARCH_THIRDPARTY, so it has no effect; did you mean WEB_SEARCH_THIRD_PARTY?",
    dockerStart) >= 0, result.stderr)
})

// A reused proxy reads the sign-in for each request, with the same checks, and
// they cost the launcher up to 1.5 s in Git Bash, where they run cacls and whoami.
test("launcher leaves the sign-in check to a proxy that it reuses", options, async (t) => {
  const f = await fixture(t, () => assert.fail("no upstream calls expected"))
  const { env } = await setup(t, f.server.address().port, f.key)
  await savePrivateJson(env.COPILOT_AUTH_FILE, { access_token: " padded fixture token " })
  const result = await launch(t, env)
  assert.equal(result.code, 0, result.stderr)
  assert.doesNotMatch(result.stderr, /Invalid authentication credential file/)
  assert.equal(JSON.parse(await readFile(env.TEST_CLIENT_RESULT, "utf8")).keyAccepted, true)
})

// The proxy in Docker runs as root, which the owner check exempts, so the
// launcher reads the sign-in itself, with the same checks, before Docker starts.
test("launcher refuses an invalid sign-in file before it starts Docker or a proxy", options, async (t) => {
  const { env, directory } = await setup(t, await availablePort())
  await savePrivateJson(env.COPILOT_AUTH_FILE, { access_token: " padded fixture token " })
  env.TEST_DOCKER_CALLS = join(directory, "docker-calls")
  await writeFile(join(directory, "docker"), `#!/bin/bash
printf '%s\\n' "$*" >> "$TEST_DOCKER_CALLS"
if [[ "$1" == info || ( "$1" == compose && "$2" == version ) ]]; then exit 0; fi
exit 1
`, { mode: 0o755 })
  const result = await launch(t, env)
  assert.equal(result.code, 1)
  assert.match(result.stderr, /^✗ Invalid authentication credential file: .+; access_token must be a nonempty printable ASCII string without surrounding whitespace\.$/m)
  // It asks whether Docker runs, but starts nothing.
  const calls = (await readFile(env.TEST_DOCKER_CALLS, "utf8")).trim().split("\n")
  assert.deepEqual(calls, ["info", "compose version"])
  assert.equal(existsSync(env.TEST_CLIENT_RESULT), false)
  assert.equal(result.stdout.includes("Starting proxy"), false)
  assert.equal(`${result.stdout}${result.stderr}`.includes("padded fixture token"), false)
})

test("launcher restricts an auth file other users can read before it starts Docker", options, async (t) => {
  const port = await availablePort()
  const { env, directory } = await setup(t, port)
  const system32 = join(process.env.SystemRoot || "C:\\Windows", "System32")
  if (process.platform === "win32") {
    assert.equal(spawnSync(join(system32, "icacls.exe"), [env.COPILOT_AUTH_FILE, "/grant", "*S-1-1-0:(R)"], { windowsHide: true }).status, 0)
  } else {
    await chmod(env.COPILOT_AUTH_FILE, 0o644)
  }
  env.TEST_DOCKER_ACCESS = join(directory, "docker-access")
  // Compose mounts the file read-only, so who can read it when Docker starts is what the container gets.
  await writeFile(join(directory, "docker"), `#!/bin/bash
if [[ "$1" == info || ( "$1" == compose && "$2" == version ) ]]; then exit 0; fi
"$TEST_REAL_NODE" -e '
const file = process.env.COPILOT_AUTH_FILE;
process.stdout.write(process.platform === "win32"
  ? require("node:child_process").execFileSync(require("node:path").join(process.env.SystemRoot, "System32", "cacls.exe"), [file, "/S"], { encoding: "utf8" })
  : (require("node:fs").statSync(file).mode & 0o777).toString(8));
' > "$TEST_DOCKER_ACCESS"
exit 1
`, { mode: 0o755 })
  const result = await launch(t, env)
  assert.equal(result.code, 0, result.stderr)
  const access = await readFile(env.TEST_DOCKER_ACCESS, "utf8")
  if (process.platform === "win32") {
    const sid = spawnSync(join(system32, "whoami.exe"), ["/user", "/fo", "csv", "/nh"], { encoding: "utf8", windowsHide: true })
      .stdout.match(/"(S-\d+(?:-\d+)+)"\s*$/m)?.[1]
    const dacl = access.match(/"(D:[^"]*)"\s*$/m)?.[1]
    assert.ok(sid && dacl && onlyAllows(dacl, sid), `${dacl} for ${sid}`)
    assert.match(result.stderr, /Rewrote .+ so that only you can access it/)
  } else {
    assert.equal(access, "600")
    assert.match(result.stderr, /Restricted .+ to owner-only access/)
  }
})
