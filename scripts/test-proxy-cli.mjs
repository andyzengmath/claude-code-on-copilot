import assert from "node:assert/strict"
import { execFile, spawn } from "node:child_process"
import { createHmac, randomBytes } from "node:crypto"
import { once } from "node:events"
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import test from "node:test"
import { getProxyKey, savePrivateJson } from "./credentials.mjs"

const exec = promisify(execFile)
const proxyFile = fileURLToPath(new URL("./proxy.mjs", import.meta.url))
const cliFile = fileURLToPath(new URL("./cli.mjs", import.meta.url))
const root = fileURLToPath(new URL("../", import.meta.url))

async function environment(t) {
  const directory = await mkdtemp(join(tmpdir(), "copilot-proxy-cli-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return {
    ...process.env,
    COPILOT_AUTH_FILE: join(directory, "auth.json"),
    COPILOT_PROXY_KEY_FILE: join(directory, "key.json"),
    COPILOT_PROXY_HOST: "127.0.0.1",
    COPILOT_PROXY_PORT: "0",
  }
}

// Starts the CLI proxy with a fixture sign-in; resolves once it is listening.
async function startProxy(t, env, file = proxyFile) {
  await savePrivateJson(env.COPILOT_AUTH_FILE, { access_token: "cli-fixture-upstream-token" })
  const key = await getProxyKey({ filePath: env.COPILOT_PROXY_KEY_FILE })
  const child = spawn(process.execPath, [file], { env, stdio: ["ignore", "pipe", "pipe"] })
  const closed = new Promise((resolve) => child.once("close", resolve))
  t.after(async () => {
    if (child.exitCode === null && !child.killed) child.kill()
    await closed
  })
  const output = { stdout: "", stderr: "" }
  child.stderr.on("data", (chunk) => { output.stderr += chunk })
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Proxy did not become ready")), 15000)
    child.once("error", (error) => { clearTimeout(timer); reject(error) })
    child.once("exit", () => { clearTimeout(timer); reject(new Error(`Proxy exited before readiness: ${output.stderr}`)) })
    child.stdout.on("data", (chunk) => {
      output.stdout += chunk
      const match = /listening on 127\.0\.0\.1:(\d+)/.exec(output.stdout)
      if (match) { clearTimeout(timer); resolve(Number(match[1])) }
    })
  })
  return { key, port, output }
}

async function listen(server, port, host) {
  server.listen(port, host)
  await once(server, "listening")
  return server.address().port
}

// Whether this host has an IPv6 loopback address to listen on.
async function hasIPv6Loopback() {
  const server = createServer()
  try {
    await listen(server, 0, "::1")
    return true
  } catch (error) {
    if (["EADDRNOTAVAIL", "EAFNOSUPPORT"].includes(error.code)) return false
    throw error
  } finally { server.close() }
}

test("--print-api-key returns only the persistent key without requiring GitHub credentials", async (t) => {
  const env = await environment(t)
  const printed = await exec(process.execPath, [proxyFile, "--print-api-key"], { env, timeout: 15000 })
  const key = await getProxyKey({ filePath: env.COPILOT_PROXY_KEY_FILE, create: false })
  assert.ok(key.length >= 43)
  assert.equal(printed.stdout.trim(), key)
  assert.equal(printed.stdout.trim().split(/\r?\n/).length, 1)
  assert.equal(printed.stderr, "")
  const again = await exec(process.execPath, [proxyFile, "--print-api-key"], { env, timeout: 15000 })
  assert.equal(again.stdout, printed.stdout)
})

test("normal CLI startup binds loopback and never prints the local key", { timeout: 20000 }, async (t) => {
  const { key, port, output } = await startProxy(t, await environment(t))
  const base = `http://127.0.0.1:${port}`
  assert.equal((await (await fetch(`${base}/health`)).json()).api_key_required, true)
  assert.equal((await fetch(`${base}/v1/models`)).status, 401)
  assert.equal(output.stdout.includes(key), false)
  assert.equal(output.stderr.includes(key), false)
})

test("on 127.0.0.1 the proxy also holds [::1], so clients using localhost cannot reach another process", { timeout: 20000 }, async (t) => {
  if (!await hasIPv6Loopback()) { t.skip("this host has no IPv6 loopback"); return }
  const { key, port } = await startProxy(t, await environment(t))
  // Only this proxy holds the key that the health proof is computed with.
  const nonce = randomBytes(16).toString("hex")
  const health = await (await fetch(`http://[::1]:${port}/health?nonce=${nonce}`)).json()
  assert.equal(health.key_proof, createHmac("sha256", key).update(`claude-code-copilot health ${nonce}`).digest("hex"))
})

test("when another process holds [::1] on its port, the proxy warns clients to use 127.0.0.1", { timeout: 20000 }, async (t) => {
  if (!await hasIPv6Loopback()) { t.skip("this host has no IPv6 loopback"); return }
  // Hold [::1] on a port that is still free on 127.0.0.1.
  let port
  for (let attempt = 0; attempt < 5 && !port; attempt++) {
    const other = createServer()
    const candidate = await listen(other, 0, "::1")
    const probe = createServer()
    try {
      await listen(probe, candidate, "127.0.0.1")
      port = candidate
      t.after(() => other.close())
    } catch {
      other.close()
    } finally { probe.close() }
  }
  assert.ok(port, "no port was free on 127.0.0.1 while held on [::1]")
  const { output } = await startProxy(t, { ...await environment(t), COPILOT_PROXY_PORT: String(port) })
  for (let waited = 0; !output.stderr.includes("[::1]") && waited < 5000; waited += 20) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.match(output.stderr, new RegExp(`another process is listening on \\[::1\\]:${port}\\. Clients using http://localhost:${port} may reach another process; use http://127\\.0\\.0\\.1:${port} instead`))
  assert.equal((await fetch(`http://127.0.0.1:${port}/health`)).status, 200)
})

test("the package command runs the proxy, and prints the same local key as the proxy script", { timeout: 20000 }, async (t) => {
  const env = await environment(t)
  const printed = await exec(process.execPath, [cliFile, "--print-api-key"], { env, timeout: 15000 })
  assert.equal(printed.stdout, (await exec(process.execPath, [proxyFile, "--print-api-key"], { env, timeout: 15000 })).stdout)
  const { port } = await startProxy(t, env, cliFile)
  assert.equal((await fetch(`http://127.0.0.1:${port}/health`)).status, 200)
})

test("without a saved sign-in, startup names the sign-in command for the way the proxy was started", async (t) => {
  const env = await environment(t)
  for (const [file, invokedBy, command] of [
    [proxyFile, "", "node scripts/auth.mjs"],
    [cliFile, "", "claude-code-on-copilot auth"],
    [cliFile, "npx", "npx claude-code-on-copilot auth"],
  ]) {
    const failure = await exec(process.execPath, [file], { env: { ...env, npm_lifecycle_event: invokedBy }, timeout: 15000 })
      .then(() => assert.fail("startup succeeded"), (error) => error)
    assert.equal(failure.code, 1)
    assert.ok(failure.stderr.includes(`; run ${command} first`), failure.stderr)
  }
})

test("the package command shows its usage for --help, and fails on an unknown command instead of starting", async (t) => {
  const env = await environment(t)
  assert.match((await exec(process.execPath, [cliFile, "--help"], { env, timeout: 15000 })).stdout, /^Usage: /)
  const typo = await exec(process.execPath, [cliFile, "atuh"], { env, timeout: 15000 })
    .then(() => assert.fail("an unknown command succeeded"), (error) => error)
  assert.equal(typo.code, 1)
  assert.match(typo.stderr, /^Usage: /)
})

test("the package command's history sync explains that it runs only on macOS", async (t) => {
  if (process.platform === "darwin") { t.skip("this is macOS"); return }
  const failure = await exec(process.execPath, [cliFile, "history-sync", "--status"], { env: await environment(t), timeout: 15000 })
    .then(() => assert.fail("the history sync ran"), (error) => error)
  assert.equal(failure.code, 1)
  assert.match(failure.stderr, /^The history sync runs only on macOS\.$/m)
})

test("on macOS, the package command's history sync passes its arguments to the script and returns its exit code", async (t) => {
  if (process.platform !== "darwin") { t.skip("the history sync runs only on macOS"); return }
  // The script rejects --left without --right before it reads any Desktop data.
  const failure = await exec(process.execPath, [cliFile, "history-sync", "--left", "/nonexistent"], { env: await environment(t), timeout: 15000 })
    .then(() => assert.fail("the history sync succeeded"), (error) => error)
  assert.equal(failure.code, 2)
  assert.match(failure.stderr, /--left and --right must be supplied together/)
})

test("the npm package contains the command and every runtime script, and no tests", { timeout: 180000 }, async (t) => {
  // npm test sets npm_execpath to npm's own script.
  const npm = process.env.npm_execpath
  if (!npm?.endsWith(".js")) { t.skip("run through npm test to check the package contents"); return }
  // npm pack chooses its files with npm-packlist, which answers in under a second. Starting npm itself takes
  // up to a minute where antivirus scans each file it loads, so npm pack is only the fallback.
  let packed
  try {
    const { createRequire } = await import("node:module")
    const packlist = createRequire(npm)("npm-packlist")
    const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"))
    // The parts of npm's project tree that npm-packlist reads; this package bundles no dependencies.
    packed = await packlist({ path: root, package: pkg, isProjectRoot: true, edgesOut: new Map() }, { path: root })
    if (!Array.isArray(packed)) throw new TypeError("it returned no file list")
  } catch (error) {
    t.diagnostic(`npm-packlist failed (${error.message}); listing the package with npm pack instead`)
    const { stdout } = await exec(process.execPath, [npm, "pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: root, timeout: 170000 })
    packed = JSON.parse(stdout)[0].files.map((file) => file.path)
  }
  const { bin } = JSON.parse(await readFile(join(root, "package.json"), "utf8"))
  const scripts = (await readdir(join(root, "scripts"))).filter((name) => /\.(?:mjs|sh|py)$/.test(name) && !name.startsWith("test-"))
  for (const path of [bin["claude-code-on-copilot"], ...scripts.map((name) => `scripts/${name}`)]) {
    assert.ok(packed.includes(path), `${path} is missing from the package`)
  }
  assert.deepEqual(packed.filter((path) => /(?:^|\/)test-/.test(path)), [])
})