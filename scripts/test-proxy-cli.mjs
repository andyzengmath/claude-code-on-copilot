import assert from "node:assert/strict"
import { execFile, spawn } from "node:child_process"
import { createHash, createHmac, randomBytes } from "node:crypto"
import { once } from "node:events"
import { existsSync } from "node:fs"
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, rmdir, symlink, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { delimiter, dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import test from "node:test"
import { getProxyKey, savePrivateJson } from "./credentials.mjs"
import { misspelledSettings, readConfig } from "./config.mjs"
import { BUILD, VERSION } from "./version.mjs"

const exec = promisify(execFile)
const proxyFile = fileURLToPath(new URL("./proxy.mjs", import.meta.url))
const cliFile = fileURLToPath(new URL("./cli.mjs", import.meta.url))
const root = fileURLToPath(new URL("../", import.meta.url))
// On Windows, the folder of Git for Windows' Bash, which the package command's launch runs.
const gitBin = process.platform === "win32" ? [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]].filter(Boolean)
  .map((folder) => join(folder, "Git", "bin")).find((folder) => existsSync(join(folder, "bash.exe"))) : undefined

// The developer's own settings, such as COPILOT_OAUTH_CLIENT_ID for another
// OAuth app or a search provider, would change what the commands these tests
// run do; tests set the ones they need.
const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  !/^(?:copilot_|web_search_|websearch_provider$|anthropic_|brave_api_key$|serper_api_key$|exa_api_key$|parallel_api_key$|bash_env$|env$|shellopts$|bashopts$|node_options$|node_use_env_proxy$)/i.test(name)))

async function environment(t) {
  const directory = await mkdtemp(join(tmpdir(), "copilot-proxy-cli-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return {
    ...inherited,
    COPILOT_AUTH_FILE: join(directory, "auth.json"),
    COPILOT_PROXY_KEY_FILE: join(directory, "key.json"),
    COPILOT_PROXY_HOST: "127.0.0.1",
    COPILOT_PROXY_PORT: "0",
  }
}

// Starts the CLI proxy with a fixture sign-in; resolves once it is listening.
async function startProxy(t, env, file = proxyFile) {
  if (!env.COPILOT_GITHUB_HOST || env.COPILOT_GITHUB_HOST === "github.com") {
    await savePrivateJson(env.COPILOT_AUTH_FILE, { access_token: "cli-fixture-upstream-token" })
  }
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

const enterpriseFixture = `data:text/javascript,${encodeURIComponent(`
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";
childProcess.execFile = (file, args, options, callback) => {
  if (!/[\\\\/]gh(?:\\.exe)?$/.test(file) || !args.includes("microsoft.ghe.com")) throw new Error("unexpected command");
  if (process.env.TEST_GH_MISSING) {
    callback(Object.assign(new Error("fixture-private-token"), {code: "ENOENT"}));
  } else {
    callback(null, args[1] === "status" ? '{"hosts":{"microsoft.ghe.com":[{"active":true,"state":"success"}]}}'
      : args[0] === "auth" && args[1] === "token" ? "enterprise-cli-fixture-token\\n" : "", "");
  }
};
childProcess.execFile[promisify.custom] = (...args) => new Promise((resolve, reject) => {
  childProcess.execFile(...args, (error, stdout, stderr) => error ? reject(error) : resolve({stdout, stderr}));
});
syncBuiltinESMExports();
globalThis.fetch = async (input, init) => {
  const url = new URL(input);
  if (!["https://api.microsoft.ghe.com", "https://copilot-api.microsoft.ghe.com"].includes(url.origin)) {
    throw new Error("unexpected upstream " + url.origin);
  }
  if (new Headers(init.headers).get("authorization") !== "Bearer enterprise-cli-fixture-token") {
    throw new Error("unexpected credential");
  }
  if (url.pathname === "/user") return Response.json({login: "enterprise-fixture-user"});
  if (url.pathname === "/models") return Response.json({data: [{id: "claude-sonnet-5", supported_endpoints: ["/v1/messages"]}]});
  throw new Error("unexpected route");
};
`)}`

async function enterpriseEnvironment(t) {
  const env = await environment(t)
  const directory = dirname(env.COPILOT_AUTH_FILE)
  await writeFile(join(directory, process.platform === "win32" ? "gh.exe" : "gh"), "fixture gh", { mode: 0o755 })
  const inheritedPath = Object.entries(env).find(([name]) => /^path$/i.test(name))?.[1] ?? ""
  for (const name of Object.keys(env)) if (/^path$/i.test(name)) delete env[name]
  return { ...env, PATH: [directory, inheritedPath].join(delimiter) }
}

test("enterprise startup and auth use gh credentials without a GitHub.com auth file, for both entry points", async (t) => {
  for (const file of [proxyFile, cliFile]) {
    const env = { ...await enterpriseEnvironment(t), COPILOT_GITHUB_HOST: "microsoft.ghe.com", NODE_OPTIONS: `--import=${enterpriseFixture}` }
    const { key, port, output } = await startProxy(t, env, file)
    const response = await fetch(`http://127.0.0.1:${port}/v1/models`, { headers: { "x-api-key": key } })
    assert.equal(response.status, 200)
    assert.equal((await response.json()).data[0].id, "claude-sonnet-5")
    assert.match(output.stdout, /Enterprise backend: microsoft.ghe.com/)
    assert.equal(output.stdout.includes("enterprise-cli-fixture-token"), false)
    assert.equal(output.stderr.includes("enterprise-cli-fixture-token"), false)
    assert.equal(existsSync(env.COPILOT_AUTH_FILE), false)
    const authFile = file === cliFile ? cliFile : fileURLToPath(new URL("./auth.mjs", import.meta.url))
    const signedIn = await exec(process.execPath, [authFile, ...(file === cliFile ? ["auth"] : [])], { env, timeout: 15000 })
    assert.match(signedIn.stdout, /GitHub authenticated as: enterprise-fixture-user on microsoft.ghe.com/)
    assert.match(signedIn.stdout, /enterprise model catalog is accessible/)
    assert.equal(signedIn.stdout.includes("enterprise-cli-fixture-token"), false)
    assert.equal(existsSync(env.COPILOT_AUTH_FILE), false)
  }
})

test("enterprise startup fails safely when gh is missing, instead of reading GitHub.com credentials", async (t) => {
  const env = {
    ...await enterpriseEnvironment(t), COPILOT_GITHUB_HOST: "microsoft.ghe.com",
    NODE_OPTIONS: `--import=${enterpriseFixture}`, TEST_GH_MISSING: "1",
  }
  await savePrivateJson(env.COPILOT_AUTH_FILE, { access_token: "github-com-fixture-token" })
  const failure = await exec(process.execPath, [cliFile], { env, timeout: 15000 })
    .then(() => assert.fail("startup succeeded without gh"), (error) => error)
  assert.equal(failure.code, 1)
  assert.match(failure.stderr, /GitHub CLI \(gh\) is required/)
  assert.equal(failure.stderr.includes("fixture-private-token"), false)
})

test("enterprise launch rejects Docker-first mode before trying to reuse a proxy or start Claude", async (t) => {
  if (process.platform === "win32" && !gitBin) { t.skip("Git Bash is unavailable"); return }
  const env = { ...await environment(t), COPILOT_GITHUB_HOST: "microsoft.ghe.com" }
  const failure = await exec(process.execPath, [cliFile, "launch"], { env, timeout: 15000 })
    .then(() => assert.fail("enterprise launch succeeded"), (error) => error)
  assert.equal(failure.code, 1)
  assert.match(failure.stderr, /Enterprise hosts require direct Node mode/)
  assert.equal(existsSync(env.COPILOT_PROXY_KEY_FILE), false)
})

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
  // Bug reports and updates need to know which code is running.
  assert.ok(output.stdout.includes(`proxy ${VERSION} (build ${BUILD}) listening on 127.0.0.1:${port}`), output.stdout)
})

// One commit has the same build ID as a clone, an npm package and a Docker
// image, so tests and line endings don't count; any change to the code does.
test("the version comes from package.json, and the build ID from the runtime scripts only", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "copilot-version-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const sources = Object.fromEntries(await Promise.all(["version.mjs", "package-version.mjs"].map(async (file) =>
    [file, await readFile(fileURLToPath(new URL(`./${file}`, import.meta.url)), "utf8")])))
  async function copy(name, files, packageJson) {
    const scripts = join(directory, name, "scripts")
    await mkdir(scripts, { recursive: true })
    if (packageJson) await writeFile(join(directory, name, "package.json"), JSON.stringify(packageJson))
    for (const [file, text] of Object.entries({ ...sources, ...files })) await writeFile(join(scripts, file), text)
    return import(pathToFileURL(join(scripts, "version.mjs")).href)
  }
  const clone = await copy("clone", { "proxy.mjs": "export const a = 1\n", "test-proxy.mjs": "a test\n", "launch.sh": "#!/bin/bash\n" }, { version: "9.8.7-fixture" })
  assert.equal(clone.VERSION, "9.8.7-fixture")
  assert.equal(clone.USER_AGENT, "claude-code-copilot-provider/9.8.7-fixture")
  assert.match(clone.BUILD, /^[0-9a-f]{12}$/)
  // An image built without package.json, from a Windows checkout with CRLF line endings.
  const image = await copy("image", { "proxy.mjs": "export const a = 1\r\n" })
  assert.equal(image.VERSION, "unknown")
  assert.equal(image.BUILD, clone.BUILD)
  // Emacs leaves a lock file such as ".#proxy.mjs" next to a script with unsaved changes.
  const editing = await copy("editing", { "proxy.mjs": "export const a = 1\n", ".#proxy.mjs": "user@host.1234:1700000000" }, { version: "9.8.7-fixture" })
  assert.equal(editing.BUILD, clone.BUILD)
  const changed = await copy("changed", { "proxy.mjs": "export const a = 2\n" }, { version: "9.8.7-fixture" })
  assert.notEqual(changed.BUILD, clone.BUILD)
})

// A misspelled privacy switch would otherwise leave third-party search on without a word.
test("startup warns about a misspelled setting and names the setting it resembles", { timeout: 20000 }, async (t) => {
  const { output } = await startProxy(t, {
    ...await environment(t), WEB_SEARCH_THIRDPARTY: "0", WEB_SEARCH_PROVIDER: "github", COPILOT_MODEL: "another-tool",
  })
  for (let waited = 0; !output.stderr.includes("WEB_SEARCH_THIRDPARTY") && waited < 5000; waited += 20) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.match(output.stderr, /the proxy does not read WEB_SEARCH_THIRDPARTY, so it has no effect; did you mean WEB_SEARCH_THIRD_PARTY\?/)
  // An alias that is read, and another tool's variable, are not misspellings.
  assert.doesNotMatch(output.stderr, /WEB_SEARCH_PROVIDER|COPILOT_MODEL/)
})

test("misspelled settings are named with the setting they resemble, unlike other tools' variables", () => {
  const warnings = misspelledSettings({
    WEB_SEARCH_THIRDPARTY: "secret-1", COPILOT_MAX_RETRY: "secret-2", WEB_SEARCH_FOO: "secret-3", COPILOT_TIMEOUT_MS: "secret-4",
    COPILOT_PROXY_PORT: "18080", WEB_SEARCH_PROVIDER: "exa", COPILOT_MODEL: "x", COPILOT_GITHUB_TOKEN: "x", XAI_API_KEY: "x", E2B_API_KEY: "x",
  })
  assert.deepEqual(warnings.map((warning) => /does not read (\w+), so it has no effect; (?:did you mean (\w+)\?|docs\/configuration\.md)/.exec(warning)?.slice(1)), [
    ["WEB_SEARCH_THIRDPARTY", "WEB_SEARCH_THIRD_PARTY"], ["COPILOT_MAX_RETRY", "COPILOT_MAX_RETRIES"], ["WEB_SEARCH_FOO", undefined],
    ["COPILOT_TIMEOUT_MS", undefined],
  ])
  assert.equal(warnings.some((warning) => warning.includes("secret-")), false)
  // Windows reads environment names regardless of case.
  assert.equal(misspelledSettings({ web_search_third_party: "0" }).length, process.platform === "win32" ? 0 : 1)
})

test("WEB_SEARCH_PROVIDER is read when WEBSEARCH_PROVIDER is not set, and errors name it", () => {
  assert.equal(readConfig({ WEB_SEARCH_PROVIDER: "exa" }).websearchProvider, "exa")
  assert.equal(readConfig({ WEBSEARCH_PROVIDER: "github", WEB_SEARCH_PROVIDER: "exa" }).websearchProvider, "github")
  assert.throws(() => readConfig({ WEB_SEARCH_PROVIDER: "exa", WEB_SEARCH_THIRD_PARTY: "0" }), {
    message: "WEB_SEARCH_PROVIDER must be github or empty when WEB_SEARCH_THIRD_PARTY=0",
  })
})

// Compose gives the proxy in Docker only WEBSEARCH_PROVIDER, so it has to choose
// between the two names as the proxy does, also when WEBSEARCH_PROVIDER is empty.
test("Docker Compose gives the proxy the search provider that the proxy would read itself", { timeout: 120000 }, async (t) => {
  // Neither the developer's Compose settings nor a .env file may change the result.
  const env = Object.fromEntries(Object.entries(inherited).filter(([name]) => !/^compose_/i.test(name)))
  const help = await exec("docker", ["compose", "config", "--help"], { env, timeout: 30000 }).then(({ stdout }) => stdout, () => "")
  if (!help.includes("--format")) {
    t.skip("Docker Compose with `config --format` is not available")
    return
  }
  const directory = await mkdtemp(join(tmpdir(), "copilot-compose-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  for (const name of ["auth.json", "key.json", "empty.env"]) await writeFile(join(directory, name), "")
  const scenarios = [{}, { WEB_SEARCH_PROVIDER: "exa" }, { WEBSEARCH_PROVIDER: "", WEB_SEARCH_PROVIDER: "exa" },
    { WEBSEARCH_PROVIDER: "github", WEB_SEARCH_PROVIDER: "exa" }]
  // `config` only renders the file: it creates nothing and needs no Docker daemon.
  const rendered = await Promise.all(scenarios.map(async (scenario) => {
    const { stdout } = await exec("docker", ["compose", "--project-name", "copilot-config-test", "--file", join(root, "docker-compose.yml"),
      "--env-file", join(directory, "empty.env"), "config", "--format", "json"], {
      env: { ...env, ...scenario, COPILOT_AUTH_FILE: join(directory, "auth.json"), COPILOT_PROXY_KEY_FILE: join(directory, "key.json") },
      timeout: 60000,
    })
    return JSON.parse(stdout).services.proxy.environment
  }))
  for (const [index, scenario] of scenarios.entries()) {
    assert.equal(readConfig(rendered[index]).websearchProvider, readConfig(scenario).websearchProvider, JSON.stringify(scenario))
  }
})

test("on 127.0.0.1 the proxy also holds [::1], so clients using localhost cannot reach another process", { timeout: 20000 }, async (t) => {
  if (!await hasIPv6Loopback()) { t.skip("this host has no IPv6 loopback"); return }
  const { key, port } = await startProxy(t, await environment(t))
  // Only this proxy holds the key that the health proof is computed with.
  const nonce = randomBytes(16).toString("hex")
  const health = await (await fetch(`http://[::1]:${port}/health?nonce=${nonce}`)).json()
  assert.equal(health.key_proof, createHmac("sha256", key).update(`claude-code-copilot health ${nonce}`).digest("hex"))
})

// In Docker the proxy reads a mounted copy of the auth file, which can still be
// the file from before a new sign-in replaced it; the launcher compares this
// proof with the file it sees.
test("the key-proven health response proves which auth file contents the proxy reads now", { timeout: 20000 }, async (t) => {
  const env = await environment(t)
  const { key, port } = await startProxy(t, env)
  const check = async (digest) => {
    const nonce = randomBytes(16).toString("hex")
    const text = await (await fetch(`http://127.0.0.1:${port}/health?nonce=${nonce}`)).text()
    assert.equal(JSON.parse(text).auth_proof, createHmac("sha256", key).update(`claude-code-copilot auth ${nonce} ${digest}`).digest("hex"))
    // Only the keyed proof leaves the proxy, never the file's digest itself.
    assert.equal(text.includes(digest), false)
  }
  const digest = async () => createHash("sha256").update(await readFile(env.COPILOT_AUTH_FILE)).digest("hex")
  await check(await digest())
  await savePrivateJson(env.COPILOT_AUTH_FILE, { access_token: "cli-fixture-new-sign-in" })
  await check(await digest())
  await rm(env.COPILOT_AUTH_FILE)
  await check("missing")
  assert.equal((await (await fetch(`http://127.0.0.1:${port}/health`)).json()).auth_proof, undefined)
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
    [await npxInstall(t), npx, `npx github:andyzengmath/claude-code-on-copilot#v${VERSION} auth`],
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

// The command reaches the proxy's log, Docker's settings and error responses,
// and a Git URL that npx installs from can hold a token.
test("under npx, the package command names itself as typed only for a package name or GitHub shorthand", async (t) => {
  const cli = await npxInstall(t)
  const manifest = join(dirname(cli), "..", "..", "..", "package.json")
  const pinned = `npx github:andyzengmath/claude-code-on-copilot#v${VERSION}`
  const secret = "fixture-secret-token"
  for (const [typed, shown = `npx ${typed}`] of [
    ["claude-code-on-copilot"],
    ["claude-code-on-copilot@1.1.0"],
    ["@fork/claude-code-on-copilot@next"],
    ["andyzengmath/claude-code-on-copilot"],
    ["github:andyzengmath/claude-code-on-copilot#v1.1.0"],
    ["github:octocat_example/claude-code-on-copilot#feature/fixture"],
    [`git+https://x-access-token:${secret}@github.com/andyzengmath/claude-code-on-copilot.git`, pinned],
    [`https://${secret}@codeload.github.com/andyzengmath/claude-code-on-copilot/tar.gz/v1.1.0`, pinned],
    ["github:andyzengmath/claude-code-on-copilot#semver:^1.1", pinned],
    ["file:../claude-code-on-copilot", pinned],
  ]) {
    await writeFile(manifest, JSON.stringify({ _npx: { packages: [typed] } }))
    const { stdout } = await exec(process.execPath, [cli, "--help"], { env: { ...inherited, npm_lifecycle_event: "npx" }, timeout: 15000 })
    assert.equal(stdout.slice(0, stdout.indexOf("\n")), `Usage: ${shown} [command]`)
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
  const help = (await exec(process.execPath, [cliFile, "--help"], { env, timeout: 15000 })).stdout
  assert.match(help, /^Usage: /)
  // The settings of the version that runs, not of main.
  assert.ok(help.includes(`/blob/v${VERSION}/docs/configuration.md`), help)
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

// The README's commands install a tagged release, so raising the version must move them to its tag.
test("the README's npx commands, release tags and download link name this version's release", async () => {
  const readme = await readFile(join(root, "README.md"), "utf8")
  const specs = readme.match(/github:andyzengmath\/claude-code-on-copilot(?:#[\w.+-]*\w)?/gi) ?? []
  const tags = readme.match(/#v\d[\w.+-]*\w/g) ?? []
  const downloads = readme.match(/claude-code-on-copilot\/(?:archive|zipball|tarball|zip|tar\.gz)\/[^\s`"',)]*/gi) ?? []
  assert.ok(specs.length > 0 && downloads.length > 0)
  assert.deepEqual(new Set(specs), new Set([`github:andyzengmath/claude-code-on-copilot#v${VERSION}`]))
  assert.deepEqual(new Set(tags), new Set([`#v${VERSION}`]))
  assert.deepEqual(new Set(downloads), new Set([`claude-code-on-copilot/archive/refs/tags/v${VERSION}.zip`]))
})

test("on Windows, launch runs Git Bash by its full path, never a bash.exe from the current directory, WSL's or node_modules", {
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
  const projectBin = join(folder, "checkout", "node_modules", ".bin")
  await mkdir(projectBin, { recursive: true })
  await writeFile(join(projectBin, "bash.exe"), "")
  const env = Object.fromEntries(Object.entries(inherited).filter(([name]) =>
    !/^(?:path|nodefaultcurrentdirectoryinexepath)$/i.test(name)))
  for (const [cwd, path, variables] of [
    // Launch from Git Bash inside an untrusted checkout, which holds a bash.exe.
    [join(folder, "checkout"), [".", gitBin]],
    // MSYSTEM inherited by another shell, whose PATH has WSL's bash first.
    [join(folder, "elsewhere"), [join(folder, "WindowsApps"), join(folder, "System32"), gitBin]],
    // npx run from Git Bash in that checkout puts its node_modules/.bin first.
    [join(folder, "checkout"), [projectBin, gitBin], { npm_lifecycle_event: "npx" }],
  ]) {
    const result = await exec(process.execPath, [cli, "launch"], {
      cwd, env: { ...env, MSYSTEM: "MINGW64", PATH: path.join(delimiter), ...variables }, timeout: 30000,
    }).catch((error) => error)
    // Git for Windows' Bash reports msys or, in recent releases, cygwin; WSL's reports linux-gnu.
    assert.match(result.stdout, /^launched by (?:msys|cygwin) bash\n$/, `from ${cwd}: ${result.stderr}`)
  }
})

// Windows allows a PATH entry in quotes, as Git's may be where it is installed
// in a folder of the user's choice.
test("on Windows, launch runs the Git Bash that a PATH entry in quotes names", {
  skip: process.platform !== "win32" && "Windows only", timeout: 60000,
}, async (t) => {
  if (!gitBin) { t.skip("Git Bash is not installed"); return }
  const cli = await npxInstall(t)
  // Git for Windows' bin\bash.exe sets EXEPATH to its own folder.
  await writeFile(join(dirname(cli), "launch.sh"), 'echo "launched by the Git Bash in $EXEPATH"\n')
  // Git, as another copy in a custom folder: its bin\bash.exe, and the rest of
  // the installation through junctions. The usual installation remains, where
  // launch looks when PATH names no Git Bash.
  const folder = await mkdtemp(join(tmpdir(), "copilot-git-"))
  const junctions = []
  t.after(async () => {
    // The junctions lead into the real Git installation: remove them, not what they lead to, first.
    for (const junction of junctions) await rmdir(junction).catch(() => {})
    await rm(folder, { recursive: true, force: true })
  })
  const custom = join(folder, "custom Git")
  await mkdir(join(custom, "bin"), { recursive: true })
  await copyFile(join(gitBin, "bash.exe"), join(custom, "bin", "bash.exe"))
  for (const entry of await readdir(dirname(gitBin), { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name !== "bin") {
      await symlink(join(dirname(gitBin), entry.name), join(custom, entry.name), "junction")
      junctions.push(join(custom, entry.name))
    }
  }
  const env = Object.fromEntries(Object.entries(inherited).filter(([name]) => !/^path$/i.test(name)))
  for (const variables of [{}, { npm_lifecycle_event: "npx" }]) {
    const result = await exec(process.execPath, [cli, "launch"], {
      env: { ...env, MSYSTEM: "MINGW64", PATH: `"${join(custom, "bin")}"`, ...variables }, timeout: 30000,
    }).catch((error) => error)
    assert.match(result.stdout, /^launched by the Git Bash in \S.*[\\/]custom Git[\\/]bin\n$/, `${JSON.stringify(variables)}: ${result.stderr}`)
  }
})

// Under npx, npm's entry for the current folder's node_modules/.bin would split
// at the PATH delimiter, and put a piece of that folder's path first on PATH.
test("under npx, the package command won't launch from a folder whose path contains the PATH delimiter", { timeout: 60000 }, async (t) => {
  const cli = await npxInstall(t)
  await writeFile(join(dirname(cli), "launch.sh"), 'echo "the launcher ran"\n')
  const parent = await mkdtemp(join(tmpdir(), "copilot-delimiter-"))
  t.after(() => rm(parent, { recursive: true, force: true }))
  const folder = join(parent, `a${delimiter}b`, "project")
  await mkdir(folder, { recursive: true })
  const failure = await exec(process.execPath, [cli, "launch"], {
    cwd: folder, env: { ...await environment(t), npm_lifecycle_event: "npx" }, timeout: 30000,
  }).then(() => assert.fail("launch succeeded"), (error) => error)
  assert.equal(failure.code, 1)
  assert.doesNotMatch(failure.stdout, /the launcher ran/)
  // macOS reports the temporary folder by its real path, under /private.
  assert.match(failure.stderr, new RegExp(`^Launch failed: the path of the current folder, \\S.*a${delimiter}b[\\\\/]project, contains "${delimiter}", which separates the folders in PATH`, "m"))
})

// Empty and relative entries name folders in the current one, a project's.
test("under npx, the package command fails clearly when PATH lists no folder but npm's and relative ones", { timeout: 60000 }, async (t) => {
  const cli = await npxInstall(t)
  await writeFile(join(dirname(cli), "launch.sh"), 'echo "the launcher ran"\n')
  const env = Object.fromEntries(Object.entries(await environment(t)).filter(([name]) => !/^path$/i.test(name)))
  const failure = await exec(process.execPath, [cli, "launch"], {
    env: { ...env, npm_lifecycle_event: "npx", PATH: [join(root, "node_modules", ".bin"), "", "bin"].join(delimiter) }, timeout: 30000,
  }).then(() => assert.fail("launch succeeded"), (error) => error)
  assert.equal(failure.code, 1)
  assert.doesNotMatch(failure.stdout, /the launcher ran/)
  assert.match(failure.stderr, /^Launch failed: PATH lists no folder once npx's node_modules\/\.bin folders and empty or relative entries are left out/m)
})

// On macOS and Linux, programs read PATH by that name only, and with an empty
// one, Node.js runs a program from the current folder, here a project's bash.
test("under npx, the package command checks PATH itself, not another spelling, on macOS and Linux", {
  skip: process.platform === "win32" && "Windows passes one spelling of PATH", timeout: 60000,
}, async (t) => {
  const cli = await npxInstall(t)
  await writeFile(join(dirname(cli), "launch.sh"), 'echo "the launcher ran"\n')
  const project = await mkdtemp(join(tmpdir(), "copilot-project-"))
  t.after(() => rm(project, { recursive: true, force: true }))
  await writeFile(join(project, "bash"), "#!/bin/sh\necho \"the project's bash ran\"\n", { mode: 0o755 })
  const env = Object.fromEntries(Object.entries(await environment(t)).filter(([name]) => !/^path$/i.test(name)))
  const failure = await exec(process.execPath, [cli, "launch"], {
    cwd: project, env: { ...env, npm_lifecycle_event: "npx", PATH: "", Path: "/opt/bin" }, timeout: 30000,
  }).then(({ stdout }) => assert.fail(`launch succeeded: ${stdout}`), (error) => error)
  assert.equal(failure.code, 1)
  assert.equal(failure.stdout, "")
  assert.match(failure.stderr, /^Launch failed: PATH lists no folder once npx's node_modules\/\.bin folders and empty or relative entries are left out/m)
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

test("the package command's history sync explains that it runs only on macOS", async (t) => {
  if (process.platform === "darwin") { t.skip("this is macOS"); return }
  const failure = await exec(process.execPath, [cliFile, "history-sync", "--status"], { env: await environment(t), timeout: 15000 })
    .then(() => assert.fail("the history sync ran"), (error) => error)
  assert.equal(failure.code, 1)
  assert.match(failure.stderr, /^The history sync runs only on macOS\.$/m)
})

test("on macOS, the package command's history sync passes its arguments to the script and returns its exit code", async (t) => {
  if (process.platform !== "darwin") { t.skip("the history sync runs only on macOS"); return }
  const env = await environment(t)
  // Under npx, a project's node_modules/.bin comes first on PATH; its python3 must not run.
  const project = await mkdtemp(join(tmpdir(), "copilot-project-"))
  t.after(() => rm(project, { recursive: true, force: true }))
  const projectBin = join(project, "node_modules", ".bin")
  await mkdir(projectBin, { recursive: true })
  await writeFile(join(projectBin, "python3"), "#!/bin/sh\nexit 7\n", { mode: 0o755 })
  for (const [cwd, variables] of [[root, {}], [project, { npm_lifecycle_event: "npx", PATH: `${projectBin}${delimiter}${env.PATH}` }]]) {
    // The script rejects --left without --right before it reads any Desktop data.
    const failure = await exec(process.execPath, [cliFile, "history-sync", "--left", "/nonexistent"], {
      cwd, env: { ...env, ...variables }, timeout: 15000,
    }).then(() => assert.fail("the history sync succeeded"), (error) => error)
    assert.equal(failure.code, 2)
    assert.match(failure.stderr, /--left and --right must be supplied together/)
  }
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