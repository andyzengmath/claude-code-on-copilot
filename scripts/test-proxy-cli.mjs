import assert from "node:assert/strict"
import { execFile, spawn } from "node:child_process"
import { createHmac, randomBytes } from "node:crypto"
import { once } from "node:events"
import { existsSync } from "node:fs"
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { delimiter, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import test from "node:test"
import { getProxyKey, savePrivateJson } from "./credentials.mjs"

const exec = promisify(execFile)
const proxyFile = fileURLToPath(new URL("./proxy.mjs", import.meta.url))
const cliFile = fileURLToPath(new URL("./cli.mjs", import.meta.url))
const root = fileURLToPath(new URL("../", import.meta.url))
// On Windows, the folder of Git for Windows' Bash, which the package command's launch runs.
const gitBin = process.platform === "win32" ? [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]].filter(Boolean)
  .map((folder) => join(folder, "Git", "bin")).find((folder) => existsSync(join(folder, "bash.exe"))) : undefined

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

// The package as npx installs it: under node_modules in a folder whose
// package.json, written from `manifest` if given, records what the user typed.
async function npxInstall(t, manifest) {
  const folder = await mkdtemp(join(tmpdir(), "copilot-npx-"))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const installed = join(folder, "node_modules", "claude-code-on-copilot")
  await mkdir(join(installed, "scripts"), { recursive: true })
  if (manifest) await writeFile(join(folder, "package.json"), JSON.stringify(manifest))
  await copyFile(join(root, "package.json"), join(installed, "package.json"))
  for (const name of await readdir(join(root, "scripts"))) {
    if (/\.(?:mjs|sh)$/.test(name) && !name.startsWith("test-")) {
      await copyFile(join(root, "scripts", name), join(installed, "scripts", name))
    }
  }
  return join(installed, "scripts", "cli.mjs")
}

// For --import: answers GitHub's and Copilot's endpoints from TEST_FETCH_ROUTES,
// by URL path, and fails any other request.
const fetchFixture = `data:text/javascript,${encodeURIComponent(`
const routes = JSON.parse(process.env.TEST_FETCH_ROUTES);
globalThis.fetch = async (url) => {
  const route = routes[new URL(url).pathname];
  if (!route) throw new Error("unexpected request to " + url);
  return new Response(JSON.stringify(route.body), { status: route.status ?? 200, headers: { "content-type": "application/json" } });
};`)}`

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
  const typed = "github:andyzengmath/claude-code-on-copilot#fixture"
  const npx = { npm_lifecycle_event: "npx" }
  for (const [file, invoked, command] of [
    [proxyFile, {}, "node scripts/auth.mjs"],
    [cliFile, {}, "claude-code-on-copilot auth"],
    [await npxInstall(t, { _npx: { packages: [typed] } }), npx, `npx ${typed} auth`],
    // Until the npm release, the bare name would install whichever package registers it.
    [await npxInstall(t), npx, "npx github:andyzengmath/claude-code-on-copilot auth"],
    // The package command's launcher starts the proxy script with the package command's sign-in.
    [proxyFile, { COPILOT_SIGN_IN_COMMAND: `npx ${typed} auth` }, `npx ${typed} auth`],
  ]) {
    // Empty, as Compose passes it when unset, the variable leaves the proxy's own command.
    const failure = await exec(process.execPath, [file], {
      env: { ...env, npm_lifecycle_event: "", COPILOT_SIGN_IN_COMMAND: "", ...invoked }, timeout: 15000,
    }).then(() => assert.fail("startup succeeded"), (error) => error)
    assert.equal(failure.code, 1)
    assert.ok(failure.stderr.includes(`; run ${command} first`), failure.stderr)
  }
})

test("after signing in, the package command names its own launch as the next step", async (t) => {
  const env = await environment(t)
  await savePrivateJson(env.COPILOT_AUTH_FILE, { access_token: "cli-fixture-upstream-token" })
  const typed = "github:andyzengmath/claude-code-on-copilot#fixture"
  const routes = { "/user": { body: { login: "fixture-user" } }, "/models": { body: { data: [{ id: "fixture-model" }] } } }
  const { stdout } = await exec(process.execPath, ["--import", fetchFixture, await npxInstall(t, { _npx: { packages: [typed] } }), "auth"], {
    env: { ...env, npm_lifecycle_event: "npx", TEST_FETCH_ROUTES: JSON.stringify(routes) }, timeout: 15000,
  })
  assert.match(stdout, /^Copilot ready/m)
  assert.ok(stdout.endsWith(`\nStart Claude Code through the proxy: npx ${typed} launch\n`), stdout)
})

test("the package command shows its usage for --help, and fails on an unknown command or argument instead of starting", async (t) => {
  const env = await environment(t)
  assert.match((await exec(process.execPath, [cliFile, "--help"], { env, timeout: 15000 })).stdout, /^Usage: /)
  for (const args of [["atuh"], ["auth", "extra"]]) {
    // A sign-in that starts anyway fails on its first request instead of reaching GitHub.
    const typo = await exec(process.execPath, ["--import", fetchFixture, cliFile, ...args], {
      env: { ...env, TEST_FETCH_ROUTES: "{}" }, timeout: 15000,
    }).then(() => assert.fail(`${args.join(" ")} succeeded`), (error) => error)
    assert.equal(typo.code, 1)
    assert.match(typo.stderr, /^Usage: /)
  }
})

test("the package command prints its package's version", async (t) => {
  const cli = await npxInstall(t)
  const manifest = join(dirname(cli), "..", "package.json")
  await writeFile(manifest, JSON.stringify({ ...JSON.parse(await readFile(manifest, "utf8")), version: "9.8.7-fixture" }))
  assert.equal((await exec(process.execPath, [cli, "--version"], { env: await environment(t), timeout: 15000 })).stdout, "9.8.7-fixture\n")
})

test("on Windows, launch runs Git Bash by its full path, never a bash.exe from the current directory or WSL's", {
  skip: process.platform !== "win32" && "Windows only", timeout: 60000,
}, async (t) => {
  if (!gitBin) { t.skip("Git Bash is not installed"); return }
  const cli = await npxInstall(t)
  await writeFile(join(dirname(cli), "launch.sh"), 'echo "launched by $OSTYPE bash"\n')
  const folder = await mkdtemp(join(tmpdir(), "copilot-bash-"))
  t.after(() => rm(folder, { recursive: true, force: true }))
  // Empty files: Windows would fail to run them, but the old lookup picked them.
  for (const name of ["checkout", "System32", "WindowsApps", "elsewhere"]) await mkdir(join(folder, name))
  for (const name of ["checkout", "System32", "WindowsApps"]) await writeFile(join(folder, name, "bash.exe"), "")
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !/^(?:path|nodefaultcurrentdirectoryinexepath)$/i.test(name)))
  for (const [cwd, path] of [
    // Launch from Git Bash inside an untrusted checkout, which holds a bash.exe.
    [join(folder, "checkout"), [".", gitBin]],
    // MSYSTEM inherited by another shell, whose PATH has WSL's bash first.
    [join(folder, "elsewhere"), [join(folder, "WindowsApps"), join(folder, "System32"), gitBin]],
  ]) {
    const result = await exec(process.execPath, [cli, "launch"], {
      cwd, env: { ...env, MSYSTEM: "MINGW64", PATH: path.join(delimiter) }, timeout: 30000,
    }).catch((error) => error)
    // Git for Windows' Bash reports msys or, in recent releases, cygwin; WSL's reports linux-gnu.
    assert.match(result.stdout, /^launched by (?:msys|cygwin) bash\n$/, `from ${cwd}: ${result.stderr}`)
  }
})

test("the package command's launch exits with the launcher's exit code", {
  skip: process.platform === "win32" && !gitBin && "Git Bash is not installed", timeout: 60000,
}, async (t) => {
  const cli = await npxInstall(t)
  await writeFile(join(dirname(cli), "launch.sh"), "exit 3\n")
  const failure = await exec(process.execPath, [cli, "launch"], { env: await environment(t), timeout: 30000 })
    .then(() => assert.fail("launch succeeded"), (error) => error)
  assert.equal(failure.code, 3, failure.stderr)
})

// npx runs the command through this line on macOS and Linux, and npm's Windows shim reads it.
test("the package's command starts with #!/usr/bin/env node", async () => {
  const { bin } = JSON.parse(await readFile(join(root, "package.json"), "utf8"))
  const source = await readFile(join(root, bin["claude-code-on-copilot"]), "utf8")
  assert.equal(source.slice(0, source.indexOf("\n")), "#!/usr/bin/env node")
})

test("the npm package contains the command and every runtime script, and no tests", { timeout: 180000 }, async (t) => {
  // npm test sets npm_execpath to npm's own script.
  const npm = process.env.npm_execpath
  if (!npm?.endsWith(".js")) { t.skip("run through npm test to check the package contents"); return }
  // npm can take a minute to start where antivirus scans each file it loads.
  const { stdout } = await exec(process.execPath, [npm, "pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: root, timeout: 170000 })
  const packed = JSON.parse(stdout)[0].files.map((file) => file.path)
  const { bin } = JSON.parse(await readFile(join(root, "package.json"), "utf8"))
  const scripts = (await readdir(join(root, "scripts"))).filter((name) => /\.(?:mjs|sh)$/.test(name) && !name.startsWith("test-"))
  for (const path of [bin["claude-code-on-copilot"], ...scripts.map((name) => `scripts/${name}`)]) {
    assert.ok(packed.includes(path), `${path} is missing from the package`)
  }
  assert.deepEqual(packed.filter((path) => /(?:^|\/)test-/.test(path)), [])
})