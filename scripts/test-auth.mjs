import test from "node:test"
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, realpath, writeFile, rm, unlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { execFileAsync, TOKEN, OTHER_TOKEN, credentials, fixture } from "./test-helpers/credentials.mjs"
import { EventEmitter } from "node:events"
import { copilotBaseUrl, createEnterpriseTokenProvider as enterpriseProvider, findGithubCli, signInEnterprise as enterpriseSignIn } from "./enterprise.mjs"
import { readConfig } from "./config.mjs"

const authUrl = new URL("./auth.mjs", import.meta.url)
const cliFile = fileURLToPath(new URL("./cli.mjs", import.meta.url))
const enterpriseGh = process.platform === "win32" ? "C:\\trusted\\gh.exe" : "/trusted/gh"
const createEnterpriseTokenProvider = (host, options) => enterpriseProvider(host, { ghPath: enterpriseGh, ...options })
const signInEnterprise = (host, options) => enterpriseSignIn(host, { ghPath: enterpriseGh, ...options })

test("enterprise hosts select only their own Copilot endpoint and reject ambiguous hosts", () => {
  assert.equal(copilotBaseUrl(readConfig({}).githubHost), "https://api.githubcopilot.com")
  assert.equal(copilotBaseUrl(readConfig({ COPILOT_GITHUB_HOST: "Microsoft.ghe.com" }).githubHost),
    "https://copilot-api.microsoft.ghe.com")
  for (const host of ["", "https://microsoft.ghe.com", "microsoft.ghe.com:443", "microsoft.ghe.com/path",
    "microsoft.ghe.com.attacker.test", "user@microsoft.ghe.com", "other.example.com", "-bad.ghe.com", "a.b.ghe.com"]) {
    assert.throws(() => readConfig({ COPILOT_GITHUB_HOST: host }), /COPILOT_GITHUB_HOST/)
  }
})

test("enterprise tokens refresh through gh api before retrieval, coalesce requests, and renew after one minute", async () => {
  let time = 0, generation = 0
  const calls = []
  const provider = createEnterpriseTokenProvider("microsoft.ghe.com", {
    now: () => time,
    exec: async (command, args, options) => {
      calls.push(args)
      assert.equal(command, enterpriseGh)
      assert.equal(options.timeout, undefined, "never kill gh during credential rotation")
      if (args[0] === "api") { generation++; return { stdout: "" } }
      return { stdout: `enterprise-fixture-${generation}\n` }
    },
  })
  assert.deepEqual(await Promise.all([provider(), provider()]), ["enterprise-fixture-1", "enterprise-fixture-1"])
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0], ["api", "--hostname", "microsoft.ghe.com", "user", "--silent"])
  assert.deepEqual(calls[1], ["auth", "token", "--hostname", "microsoft.ghe.com"])
  time = 59999
  assert.equal(await provider(), "enterprise-fixture-1")
  assert.equal(calls.length, 2)
  time = 60000
  assert.equal(await provider(), "enterprise-fixture-2")
  assert.equal(calls.length, 4)
})

test("failed enterprise refresh never uses stale tokens or exposes command output, and can recover", async () => {
  let time = 0, fail = false
  const provider = createEnterpriseTokenProvider("microsoft.ghe.com", {
    now: () => time,
    exec: async (command, args) => {
      if (fail) throw Object.assign(new Error(`stderr contains ${TOKEN}`), { stdout: TOKEN, stderr: TOKEN })
      return { stdout: args[0] === "api" ? "" : OTHER_TOKEN }
    },
  })
  assert.equal(await provider(), OTHER_TOKEN)
  time = 60000
  fail = true
  await assert.rejects(provider(), (error) => {
    assert.match(error.message, /gh auth login --hostname microsoft.ghe.com/)
    assert.equal(error.message.includes(TOKEN), false)
    assert.equal(error.cause, undefined)
    return true
  })
  fail = false
  await assert.rejects(provider(), /Cannot read enterprise GitHub sign-in/, "failed checks have a one-minute cooldown")
  time = 120000
  assert.equal(await provider(), OTHER_TOKEN)
  const missingGh = createEnterpriseTokenProvider("microsoft.ghe.com", {
    exec: async () => { throw Object.assign(new Error(TOKEN), { code: "ENOENT" }) },
  })
  await assert.rejects(missingGh(), /GitHub CLI \(gh\) is required/)
})

test("invalid enterprise token output fails without exposing the output", async () => {
  for (const stdout of ["", "token\nother-token", "token with spaces", "\0secret"]) {
    const provider = createEnterpriseTokenProvider("microsoft.ghe.com", {
      exec: async () => ({ stdout }),
    })
    await assert.rejects(provider(), /Cannot read enterprise GitHub sign-in/)
  }
})

test("enterprise sign-in reuses the active gh credentials unless switching, and sends device login to the selected host", async () => {
  let logins = 0
  const spawnImpl = (command, args, options) => {
    logins++
    assert.equal(command, enterpriseGh)
    assert.deepEqual(args, ["auth", "login", "--hostname", "microsoft.ghe.com", "--web", "--skip-ssh-key"])
    assert.equal(options.stdio, "inherit")
    const child = new EventEmitter()
    process.nextTick(() => child.emit("exit", 0))
    return child
  }
  const exec = async (command, args) => {
    assert.deepEqual(args, ["auth", "status", "--active", "--hostname", "microsoft.ghe.com", "--json", "hosts"])
    return { stdout: JSON.stringify({ hosts: { "microsoft.ghe.com": [{ active: true, state: "success" }] } }) }
  }
  await signInEnterprise("microsoft.ghe.com", { exec, spawnImpl })
  assert.equal(logins, 0)
  await signInEnterprise("microsoft.ghe.com", { switchAccount: true, exec, spawnImpl })
  assert.equal(logins, 1)
  await signInEnterprise("microsoft.ghe.com", {
    exec: async () => { throw Object.assign(new Error("not signed in"), { code: 1, stderr: "You are not logged into any accounts on microsoft.ghe.com" }) },
    spawnImpl,
  })
  assert.equal(logins, 2)
})

test("enterprise commands ignore conflicting environment tokens, including Windows casing, without changing the parent", async () => {
  const env = {
    PATH: "fixture-path", GH_CONFIG_DIR: "fixture-config", GH_TOKEN: TOKEN, github_token: TOKEN,
    Gh_Enterprise_Token: TOKEN, GITHUB_ENTERPRISE_TOKEN: TOKEN, GH_DEBUG: "api",
  }
  const check = (options) => {
    assert.equal(options.env.PATH, env.PATH)
    assert.equal(options.env.GH_CONFIG_DIR, env.GH_CONFIG_DIR)
    assert.deepEqual(Object.keys(options.env).sort(), ["GH_CONFIG_DIR", "PATH"])
  }
  const exec = async (command, args, options) => {
    check(options)
    return { stdout: args.includes("status") ? '{"hosts":{}}' : args.includes("token") ? OTHER_TOKEN : "" }
  }
  assert.equal(await createEnterpriseTokenProvider("microsoft.ghe.com", { env, exec })(), OTHER_TOKEN)
  const spawnImpl = (command, args, options) => {
    check(options)
    const child = new EventEmitter()
    process.nextTick(() => child.emit("exit", 0))
    return child
  }
  await signInEnterprise("microsoft.ghe.com", { env, exec, spawnImpl })
  assert.equal(env.GH_TOKEN, TOKEN)
})

test("enterprise callers can time out without killing or duplicating an unfinished credential refresh", async () => {
  let release, calls = 0
  const refreshing = new Promise((resolve) => { release = resolve })
  const provider = createEnterpriseTokenProvider("microsoft.ghe.com", {
    waitMs: 10,
    exec: async (command, args, options) => {
      calls++
      assert.equal(options.timeout, undefined)
      return args[0] === "api" ? refreshing : { stdout: OTHER_TOKEN }
    },
  })
  await assert.rejects(provider(), /credential refresh is still running/)
  assert.equal(calls, 1)
  for (let attempt = 0; attempt < 3; attempt++) {
    const rejected = provider().then(() => assert.fail("stalled refresh succeeded"), () => true)
    assert.equal(await Promise.race([rejected, new Promise((resolve) => setImmediate(() => resolve(false)))]), true,
      "a stalled refresh rejects before another event-loop turn, not after another timeout")
  }
  assert.equal(calls, 1, "stalled refreshes fail immediately without spawning competing commands")
  release({ stdout: "" })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(await provider(), OTHER_TOKEN)
  assert.equal(calls, 2)
})

test("enterprise status outages and verification failures never start interactive login", async () => {
  for (const exec of [
    async () => { throw Object.assign(new Error(TOKEN), { code: 1, stderr: "network timeout" }) },
    async () => ({ stdout: JSON.stringify({ hosts: { "microsoft.ghe.com": [{ active: true, state: "error" }] } }) }),
    async () => new Promise(() => {}),
  ]) {
    let loginAttempts = 0
    await assert.rejects(signInEnterprise("microsoft.ghe.com", {
      exec, waitMs: 10, spawnImpl: () => { loginAttempts++; throw new Error("unexpected login") },
    }), /Cannot read enterprise GitHub sign-in|credential refresh is still running/)
    assert.equal(loginAttempts, 0)
  }
})

test("malformed enterprise status is never treated as missing credentials", async () => {
  for (const body of [{}, { hosts: null }, { hosts: [] }, { hosts: { "microsoft.ghe.com": null } },
    { hosts: { "microsoft.ghe.com": [null] } },
    { hosts: { "microsoft.ghe.com": [{ active: "false", state: "success" }] } },
    { hosts: { "other.ghe.com": [{ active: true, state: "success" }] } }]) {
    let loginAttempts = 0
    await assert.rejects(signInEnterprise("microsoft.ghe.com", {
      exec: async () => ({ stdout: JSON.stringify(body) }),
      spawnImpl: () => { loginAttempts++; throw new Error("unexpected login") },
    }), /Cannot read enterprise GitHub sign-in/)
    assert.equal(loginAttempts, 0)
  }
})

test("enterprise gh resolution excludes current, relative, empty, and node_modules paths on Windows and POSIX", () => {
  for (const platform of ["win32", "linux"]) {
    const windows = platform === "win32"
    const cwd = windows ? "C:\\project" : "/project"
    const trusted = windows ? "C:\\trusted" : "/trusted"
    const malicious = windows ? "C:\\project\\node_modules\\.bin" : "/project/node_modules/.bin"
    const candidates = []
    const options = {
      platform, cwd, realpath: (file) => file,
      executable: (file) => { candidates.push(file); return true },
    }
    const path = [cwd, malicious, "", ".", "bin", windows ? '"C:\\trusted"' : trusted].join(windows ? ";" : ":")
    assert.equal(findGithubCli({ [windows ? "Path" : "PATH"]: path }, options), windows ? "C:\\trusted\\gh.exe" : "/trusted/gh")
    assert.equal(candidates.length, 1)
    assert.throws(() => findGithubCli({ PATH: [cwd, malicious, ".", ""].join(windows ? ";" : ":") }, options), /GitHub CLI/)
    assert.throws(() => findGithubCli({ PATH: trusted }, {
      ...options, realpath: () => windows ? "C:\\project\\gh.exe" : "/project/gh",
    }), /GitHub CLI/, "symlinks back into the project are refused")
    assert.throws(() => findGithubCli({ PATH: trusted }, {
      ...options,
      realpath: (file) => file === cwd ? cwd : windows ? "C:\\another\\node_modules\\.bin\\gh.exe" : "/another/node_modules/.bin/gh",
    }), /GitHub CLI/, "canonical paths into another project's node_modules/.bin are refused")
    assert.throws(() => findGithubCli({ PATH: trusted }, {
      ...options, cwd: windows ? "C:\\project;injected" : "/project:injected",
    }), /PATH delimiter/)
    assert.throws(() => findGithubCli({ PATH: trusted }, {
      ...options, realpath: (file) => file === cwd ? trusted : windows ? "C:\\trusted\\gh.exe" : "/trusted/gh",
    }), /GitHub CLI/, "canonical working directories are excluded too")
  }
})

test("enterprise credentials recover after an upgraded gh executable replaces the cached path", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "copilot-enterprise-upgrade-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const first = join(directory, "v1"), second = join(directory, "v2")
  await mkdir(first)
  await mkdir(second)
  const executable = process.platform === "win32" ? "gh.exe" : "gh"
  await writeFile(join(first, executable), "fixture executable", { mode: 0o755 })
  let time = 0
  const commands = []
  const provider = enterpriseProvider("microsoft.ghe.com", {
    env: { PATH: [first, second].join(process.platform === "win32" ? ";" : ":") },
    now: () => time,
    exec: async (command) => {
      commands.push(command)
      if (!existsSync(command)) throw Object.assign(new Error("fixture executable replaced"), { code: "ENOENT" })
      return { stdout: OTHER_TOKEN }
    },
  })
  assert.equal(await provider(), OTHER_TOKEN)
  await unlink(join(first, executable))
  await writeFile(join(second, executable), "fixture replacement", { mode: 0o755 })
  time = 60000
  await assert.rejects(provider(), /GitHub CLI/)
  time = 120000
  assert.equal(await provider(), OTHER_TOKEN)
  assert.equal(commands.at(-1), await realpath(join(second, executable)))
})

// The developer's own settings, such as COPILOT_OAUTH_CLIENT_ID for another
// OAuth app, would change what sign-in does here and in the commands these
// tests run, which inherit this environment; tests set the ones they need.
for (const name of Object.keys(process.env)) {
  if (/^(?:copilot_|web_search_|websearch_provider$|anthropic_|brave_api_key$|serper_api_key$|exa_api_key$|parallel_api_key$|node_options$|node_use_env_proxy$)/i.test(name)) {
    delete process.env[name]
  }
}

async function authentication() {
  const source = await readFile(authUrl, "utf8")
  assert.ok(/export async function authenticate\b/.test(source),
    "auth.mjs must export the real workflow without running the CLI on import")
  return import(authUrl.href)
}

function response(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  })
}

function device(overrides = {}) {
  return { device_code: "fixture-device", user_code: "FIXTURE", verification_uri: "https://github.com/login/device",
    interval: 1, expires_in: 120, ...overrides }
}

function scenario({ deviceData = device(), polls = [{ access_token: TOKEN }],
  userStatus = 200, modelsStatus = 200, userReply, modelsReply, deviceReply,
  stalls = [deviceReply, userReply, modelsReply, ...polls].includes(hangingRequest) } = {}) {
  let time = 0
  const sleeps = []
  const requests = []
  let pollIndex = 0
  const options = {
    now: () => time,
    sleep: async (ms) => { sleeps.push(ms); time += ms },
    // A real timer, unlike the fake clock above. A test whose request never
    // finishes (`stalls`) waits for it to fire, so it is short there. Other
    // tests must finish real file I/O before it fires: a credential read inside
    // a request took over a second on a loaded Windows machine.
    timeoutMs: stalls ? 1000 : 10000,
    fetchImpl: async (url, init) => {
      const path = new URL(url).pathname
      assert.ok(init.signal instanceof AbortSignal, "every request must have an abort signal")
      requests.push({ path, time })
      if (path === "/login/device/code") return deviceReply ? deviceReply(init) : response(deviceData)
      if (path === "/login/oauth/access_token") {
        const next = polls[pollIndex++]
        assert.ok(next, "workflow made an unexpected extra poll")
        return typeof next === "function" ? next(init) : response(next)
      }
      if (path === "/user") return userReply ? userReply(init) : response({ login: "fixture-user" }, userStatus)
      if (path === "/models") return modelsReply ? modelsReply(init) : response({ data: [{ id: "fixture-model" }] }, modelsStatus)
      assert.fail("unexpected network endpoint")
    },
  }
  return { options, sleeps, requests, advance: (ms) => { time += ms } }
}

function hangingRequest(init) {
  return new Promise((resolve, reject) => {
    init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true })
  })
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

// Runs the sign-in script, or the package command, against the fixture routes.
function signIn(args, filePath, routes) {
  return execFileAsync(process.execPath, ["--import", fetchFixture, ...args], {
    env: { ...process.env, COPILOT_AUTH_FILE: filePath, TEST_FETCH_ROUTES: JSON.stringify(routes), npm_lifecycle_event: "" },
    timeout: 15000,
  })
}

test("importing auth has no network, filesystem, or CLI side effects", async (t) => {
  await authentication()
  const { filePath } = await fixture(t)
  const code = `globalThis.fetch = () => { throw new Error("import must not fetch") };
    await import(process.env.COPILOT_TEST_MODULE); console.log("imported");`
  const result = await execFileAsync(process.execPath, ["--input-type=module", "-e", code], {
    env: { ...process.env, COPILOT_AUTH_FILE: filePath, COPILOT_TEST_MODULE: authUrl.href },
    timeout: 5000,
  })
  assert.equal(result.stdout.trim(), "imported")
  assert.equal(result.stderr, "")
  assert.equal(existsSync(filePath), false)
})

test("slow_down permanently adds five seconds to every later polling interval", async (t) => {
  const { authenticate } = await authentication()
  const { filePath } = await fixture(t)
  const run = scenario({ polls: [
    { error: "slow_down" }, { error: "authorization_pending" }, { error: "slow_down" },
    { error: "authorization_pending" }, { access_token: TOKEN },
  ] })
  const seen = []
  const result = await authenticate({ filePath, ...run.options, onDeviceCode: (data) => seen.push(data.user_code) })
  assert.deepEqual(run.sleeps, [1000, 6000, 6000, 11000, 11000])
  assert.deepEqual(seen, ["FIXTURE"])
  assert.equal(result.github.status, "authenticated")
  assert.equal(result.copilot.status, "ready")
  assert.equal(JSON.parse(await readFile(filePath, "utf8")).access_token, TOKEN)
})

test("polling stops at local expiry even if the server never expires the device code", async (t) => {
  const { authenticate } = await authentication()
  const { filePath } = await fixture(t)
  const run = scenario({ deviceData: device({ expires_in: 3 }),
    polls: [{ error: "authorization_pending" }, { error: "authorization_pending" }] })
  await assert.rejects(authenticate({ filePath, ...run.options }), /expired/i)
  assert.deepEqual(run.sleeps, [1000, 1000, 1000])
  assert.equal(run.requests.filter((request) => request.path.endsWith("access_token")).length, 2)
  assert.equal(existsSync(filePath), false)
})

test("device initiation and user prompt time count against the local deadline", async (t) => {
  const { authenticate } = await authentication()
  const { filePath } = await fixture(t)
  const run = scenario({ deviceReply: () => { run.advance(2000); return response(device({ expires_in: 3 })) } })
  await assert.rejects(authenticate({ filePath, ...run.options, onDeviceCode: () => run.advance(1000) }), /expired/i)
  assert.deepEqual(run.sleeps, [])
  assert.equal(run.requests.length, 1)
})

for (const error of ["access_denied", "expired_token"]) {
  test(`server ${error} is terminal and never saves a credential`, async (t) => {
    const { authenticate } = await authentication()
    const { filePath } = await fixture(t)
    const run = scenario({ polls: [{ error }] })
    await assert.rejects(authenticate({ filePath, ...run.options }), error === "access_denied" ? /denied/i : /expired/i)
    assert.equal(run.requests.length, 2)
    assert.equal(existsSync(filePath), false)
  })
}

test("device initiation has an explicit timeout", async (t) => {
  const { authenticate } = await authentication()
  const { filePath } = await fixture(t)
  const run = scenario({ deviceReply: hangingRequest })
  await assert.rejects(authenticate({ filePath, ...run.options }), /timed out|timeout/i)
  assert.equal(run.requests.length, 1)
})

test("polling timeouts back off all later polls and still respect local expiry", async (t) => {
  const { authenticate } = await authentication()
  const { filePath } = await fixture(t)
  const run = scenario({ deviceData: device({ expires_in: 7 }),
    polls: [hangingRequest, hangingRequest] })
  await assert.rejects(authenticate({ filePath, ...run.options }), /expired/i)
  assert.deepEqual(run.sleeps, [1000, 2000, 4000])
  assert.equal(run.requests.filter((request) => request.path.endsWith("access_token")).length, 2)
})

test("timeout covers response body consumption, not only response headers", async (t) => {
  const { authenticate } = await authentication()
  const { filePath } = await fixture(t)
  const run = scenario({ deviceReply: () => new Response(new ReadableStream({ start() {} })), stalls: true })
  await assert.rejects(authenticate({ filePath, ...run.options }), /timed out|timeout/i)
})

test("invalid device responses and unknown OAuth errors fail explicitly", async (t) => {
  const { authenticate } = await authentication()
  const { filePath } = await fixture(t)
  for (const deviceData of [device({ expires_in: undefined }), device({ expires_in: 0 }),
    device({ interval: -1 }), device({ device_code: "" })]) {
    const run = scenario({ deviceData })
    await assert.rejects(authenticate({ filePath, ...run.options }), /invalid.*device/i)
    assert.equal(run.requests.length, 1)
  }
  const run = scenario({ polls: [{ error: "unexpected", error_description: TOKEN }] })
  await assert.rejects(authenticate({ filePath, ...run.options }),
    (err) => /unexpected|unrecognized/i.test(err.message) && !err.message.includes(TOKEN))
})

test("existing GitHub 401 permits reauthentication and replaces the fixture only after authorization", async (t) => {
  const { authenticate } = await authentication()
  const { filePath } = await fixture(t)
  await writeFile(filePath, JSON.stringify({ access_token: OTHER_TOKEN }))
  let userCalls = 0
  const run = scenario({ userReply: () => response({ login: "fixture-user" }, ++userCalls === 1 ? 401 : 200) })
  const result = await authenticate({ filePath, ...run.options })
  assert.equal(result.source, "device")
  assert.equal(result.replaced, true)
  assert.equal(result.github.status, "authenticated")
  assert.equal(JSON.parse(await readFile(filePath, "utf8")).access_token, TOKEN)
})

test("auth --switch starts the device flow despite a valid saved token", async (t) => {
  const { authenticate } = await authentication()
  const { filePath } = await fixture(t)
  await writeFile(filePath, JSON.stringify({ access_token: OTHER_TOKEN }))
  const run = scenario()
  const result = await authenticate({ filePath, ...run.options, switchAccount: true })
  assert.equal(result.source, "device")
  assert.deepEqual(run.requests.map(({ path }) => path), ["/login/device/code", "/login/oauth/access_token", "/user", "/models"])
  assert.equal(JSON.parse(await readFile(filePath, "utf8")).access_token, TOKEN)
})

test("auth --switch refuses an unusable auth file path before the device flow, and replaces a malformed file", async (t) => {
  const { authenticate } = await authentication()
  for (const filePath of ["bad\0path", ...(process.platform === "win32" ? ["C:\\fixture.json:stream"] : [])]) {
    const run = scenario()
    await assert.rejects(authenticate({ filePath, ...run.options, switchAccount: true }), /path/i)
    assert.deepEqual(run.requests, [])
  }
  const { filePath } = await fixture(t)
  await writeFile(filePath, "{")
  const run = scenario()
  const result = await authenticate({ filePath, ...run.options, switchAccount: true })
  assert.equal(result.replaced, true)
  assert.equal(JSON.parse(await readFile(filePath, "utf8")).access_token, TOKEN)
})

for (const status of [403, 429, 500, 503]) {
  test(`existing GitHub HTTP ${status} preserves the token and does not start a device flow`, async (t) => {
    const { authenticate } = await authentication()
    const { filePath } = await fixture(t)
    const original = JSON.stringify({ access_token: TOKEN })
    await writeFile(filePath, original)
    const run = scenario({ userStatus: status })
    await assert.rejects(authenticate({ filePath, ...run.options }), new RegExp(String(status)))
    assert.deepEqual(run.requests.map(({ path }) => path), ["/user"])
    assert.equal(await readFile(filePath, "utf8"), original)
  })
}

for (const mode of ["network", "timeout"]) {
  test(`existing GitHub ${mode} failure preserves the token without reauthentication`, async (t) => {
    const { authenticate } = await authentication()
    const { filePath } = await fixture(t)
    const original = JSON.stringify({ access_token: TOKEN })
    await writeFile(filePath, original)
    const run = scenario({ userReply: mode === "timeout" ? hangingRequest : () => { throw new TypeError("offline") } })
    await assert.rejects(authenticate({ filePath, ...run.options }), /network|timed out|timeout/i)
    assert.deepEqual(run.requests.map(({ path }) => path), ["/user"])
    assert.equal(await readFile(filePath, "utf8"), original)
  })
}

test("corrupt saved auth is reported instead of silently starting OAuth", async (t) => {
  const { authenticate } = await authentication()
  const { filePath } = await fixture(t)
  await writeFile(filePath, "{")
  const run = scenario()
  await assert.rejects(authenticate({ filePath, ...run.options }), /invalid|json/i)
  assert.equal(run.requests.length, 0)
})

test("valid existing GitHub auth is reused and Copilot 401 is not success", async (t) => {
  const { authenticate } = await authentication()
  const { filePath } = await fixture(t)
  await writeFile(filePath, JSON.stringify({ access_token: TOKEN }))
  const run = scenario({ modelsStatus: 401 })
  const result = await authenticate({ filePath, ...run.options })
  assert.equal(result.source, "existing")
  assert.equal(result.github.status, "authenticated")
  assert.equal(result.copilot.status, "unauthorized")
  assert.deepEqual(run.requests.map(({ path }) => path), ["/user", "/models"])
})

for (const status of [401, 403, 429, 500, 503]) {
  test(`new OAuth grant is already persisted when Copilot returns HTTP ${status}`, async (t) => {
    const { authenticate } = await authentication()
    const { filePath } = await fixture(t)
    const run = scenario({ modelsReply: async () => {
      assert.equal(JSON.parse(await readFile(filePath, "utf8")).access_token, TOKEN)
      return response({}, status)
    } })
    const result = await authenticate({ filePath, ...run.options })
    assert.equal(result.github.status, "authenticated")
    assert.equal(result.copilot.status, status === 401 ? "unauthorized" : status === 403 ? "forbidden" : "unavailable")
    assert.equal(result.copilot.httpStatus, status)
    assert.equal(JSON.parse(await readFile(filePath, "utf8")).access_token, TOKEN)
  })
}

for (const mode of ["network", "timeout", "invalid-json"]) {
  test(`Copilot ${mode} failure is explicit and nonfatal to the saved OAuth grant`, async (t) => {
    const { authenticate } = await authentication()
    const { filePath } = await fixture(t)
    const modelsReply = mode === "timeout" ? hangingRequest :
      mode === "invalid-json" ? () => new Response("{") : () => { throw new TypeError("offline") }
    const run = scenario({ modelsReply })
    const result = await authenticate({ filePath, ...run.options })
    assert.equal(result.github.status, "authenticated")
    assert.equal(result.copilot.status, "unavailable")
    assert.equal(JSON.parse(await readFile(filePath, "utf8")).access_token, TOKEN)
    assert.ok(!JSON.stringify(result).includes(TOKEN), "workflow results must not expose the token")
  })
}

test("new OAuth grant survives a subsequent GitHub verification outage without claiming readiness", async (t) => {
  const { authenticate } = await authentication()
  const { filePath } = await fixture(t)
  const run = scenario({ userStatus: 503 })
  const result = await authenticate({ filePath, ...run.options })
  assert.equal(result.github.status, "unavailable")
  assert.equal(result.copilot.status, "not_checked")
  assert.equal(JSON.parse(await readFile(filePath, "utf8")).access_token, TOKEN)
})

test("save failures are fatal and do not continue to access checks", async (t) => {
  const { authenticate } = await authentication()
  const { dir, filePath } = await fixture(t)
  const run = scenario()
  await assert.rejects(authenticate({
    filePath, ...run.options,
    onDeviceCode: async () => { await rm(dir, { recursive: true }) },
  }), /save|write|directory|ENOENT/i)
  assert.deepEqual(run.requests.map(({ path }) => path), ["/login/device/code", "/login/oauth/access_token"])
})

test("auth CLI errors are safe and nonzero, using only a corrupt fixture", async (t) => {
  await authentication()
  const { filePath } = await fixture(t)
  await writeFile(filePath, `{"access_token":"${TOKEN}"`)
  await assert.rejects(execFileAsync(process.execPath, [fileURLToPath(authUrl)], {
    env: { ...process.env, COPILOT_AUTH_FILE: filePath }, timeout: 5000,
  }), (err) => err.code === 1 && /invalid|json/i.test(err.stderr) && !err.stderr.includes(TOKEN))
})

test("an existing token without Copilot names how to sign in with another account", async (t) => {
  const { filePath } = await fixture(t)
  await writeFile(filePath, JSON.stringify({ access_token: TOKEN }))
  for (const status of [403, 401]) {
    const routes = { "/user": { body: { login: "octocat-personal" } }, "/models": { status, body: {} } }
    for (const [args, command] of [[[fileURLToPath(authUrl)], "node scripts/auth.mjs"], [[cliFile, "auth"], "claude-code-on-copilot auth"]]) {
      const failure = await signIn(args, filePath, routes).then(() => assert.fail("auth succeeded"), (error) => error)
      assert.equal(failure.code, 1)
      assert.ok(failure.stderr.includes("Copilot refused the saved GitHub account, octocat-personal."), failure.stderr)
      assert.ok(failure.stderr.includes(`run: ${command} --switch\n`), failure.stderr)
      assert.ok(failure.stderr.includes(`set COPILOT_AUTH_FILE to a new path for both the sign-in and the proxy, then run: ${command}\n`), failure.stderr)
      // Starting Claude Code would not help.
      assert.doesNotMatch(failure.stdout, /^Start /m)
    }
  }
})

test("auth --switch signs in again through the sign-in script and the package command", async (t) => {
  const routes = {
    "/login/device/code": { body: device({ interval: 0.01 }) },
    "/login/oauth/access_token": { body: { access_token: TOKEN } },
    "/user": { body: { login: "fixture-user" } },
    "/models": { body: { data: [{ id: "fixture-model" }] } },
  }
  for (const args of [[fileURLToPath(authUrl), "--switch"], [cliFile, "auth", "--switch"]]) {
    const { filePath } = await fixture(t)
    await writeFile(filePath, JSON.stringify({ access_token: OTHER_TOKEN }))
    const { stdout } = await signIn(args, filePath, routes)
    assert.match(stdout, /^Enter the device code: FIXTURE$/m)
    assert.equal(JSON.parse(await readFile(filePath, "utf8")).access_token, TOKEN)
  }
  // A mistyped option never starts a sign-in.
  const { filePath } = await fixture(t)
  const failure = await signIn([fileURLToPath(authUrl), "--swtich"], filePath, routes)
    .then(() => assert.fail("auth succeeded"), (error) => error)
  assert.equal(failure.code, 1)
  assert.match(failure.stderr, /^Usage: node scripts\/auth\.mjs \[--switch\]/)
  assert.equal(existsSync(filePath), false)
})

test("after replacing a saved sign-in, auth says that a proxy in Docker keeps the previous one", async (t) => {
  const note = (launch) => `A proxy already running in Docker keeps the previous sign-in until it restarts; ${launch} restarts this project's container for you (see README: Switching accounts).\n`
  // A switch replaces the saved file, even when GitHub then fails to verify the new token;
  // a first sign-in leaves no previous one. The package command names its own launch.
  for (const [saved, args, userStatus, launch] of [
    [true, [fileURLToPath(authUrl), "--switch"], 200, "./scripts/launch.sh"],
    [true, [fileURLToPath(authUrl), "--switch"], 503, "./scripts/launch.sh"],
    [true, [cliFile, "auth", "--switch"], 200, "claude-code-on-copilot launch"],
    [false, [fileURLToPath(authUrl)], 200],
  ]) {
    const routes = {
      "/login/device/code": { body: device({ interval: 0.01 }) },
      "/login/oauth/access_token": { body: { access_token: TOKEN } },
      "/user": { status: userStatus, body: { login: "fixture-user" } },
      "/models": { body: { data: [{ id: "fixture-model" }] } },
    }
    const { filePath } = await fixture(t)
    if (saved) await writeFile(filePath, JSON.stringify({ access_token: OTHER_TOKEN }))
    const { stdout } = await signIn(args, filePath, routes).catch((error) => error)
    assert.match(stdout, /^Token saved to: /m)
    assert.equal(stdout.includes("A proxy already running in Docker"), saved, stdout)
    if (saved) assert.ok(stdout.includes(note(launch)), stdout)
  }
})

test("malformed catalog entries never report Copilot ready", async (t) => {
  const { authenticate } = await authentication()
  const { filePath } = await fixture(t)
  await writeFile(filePath, JSON.stringify({ access_token: TOKEN }))
  for (const data of [[], [null], [{}], [{ id: "" }]]) {
    const run = scenario({ modelsReply: () => response({ data }) })
    const result = await authenticate({ filePath, ...run.options })
    assert.equal(result.github.status, "authenticated")
    assert.equal(result.copilot.status, "unavailable")
  }
})

test("a polling response arriving after local expiry cannot save a late grant", async (t) => {
  const { authenticate } = await authentication()
  const { filePath } = await fixture(t)
  const run = scenario({ deviceData: device({ expires_in: 2 }), polls: [
    () => { run.advance(2000); return response({ access_token: TOKEN }) },
  ] })
  await assert.rejects(authenticate({ filePath, ...run.options }), /expired/i)
  assert.equal(existsSync(filePath), false)
})

test("server OAuth errors on HTTP 400 remain terminal", async (t) => {
  const { authenticate } = await authentication()
  const { filePath } = await fixture(t)
  const run = scenario({ polls: [() => response({ error: "expired_token" }, 400)] })
  await assert.rejects(authenticate({ filePath, ...run.options }), /expired/i)
  assert.equal(run.requests.length, 2)
})

test("an omitted device interval uses the RFC five-second default", async (t) => {
  const { authenticate } = await authentication()
  const { filePath } = await fixture(t)
  const run = scenario({ deviceData: device({ interval: undefined }) })
  await authenticate({ filePath, ...run.options })
  assert.deepEqual(run.sleeps, [5000])
})

test("a denied replacement flow leaves the previous GitHub 401 credential untouched", async (t) => {
  const { authenticate } = await authentication()
  const { filePath } = await fixture(t)
  const original = JSON.stringify({ access_token: OTHER_TOKEN })
  await writeFile(filePath, original)
  const run = scenario({ userStatus: 401, polls: [{ error: "access_denied" }] })
  await assert.rejects(authenticate({ filePath, ...run.options }), /denied/i)
  assert.equal(await readFile(filePath, "utf8"), original)
})

test("a denied switch leaves the saved sign-in untouched", async (t) => {
  const { authenticate } = await authentication()
  const { filePath } = await fixture(t)
  const original = JSON.stringify({ access_token: OTHER_TOKEN })
  await writeFile(filePath, original)
  const run = scenario({ polls: [{ error: "access_denied" }] })
  await assert.rejects(authenticate({ filePath, ...run.options, switchAccount: true }), /denied/i)
  assert.equal(await readFile(filePath, "utf8"), original)
})

test("unexpected implementation errors are not converted to outage or fallback success", async (t) => {
  const { authenticate } = await authentication()
  const { filePath } = await fixture(t)
  await writeFile(filePath, JSON.stringify({ access_token: TOKEN }))
  const run = scenario({ modelsReply: () => { throw new Error("fixture implementation failure") } })
  await assert.rejects(authenticate({ filePath, ...run.options }), /fixture implementation failure/)
})

test("authentication requests never follow redirects with OAuth grants or authorization headers", async (t) => {
  const { authenticate } = await authentication()
  const { filePath } = await fixture(t)
  const run = scenario()
  const fetchImpl = run.options.fetchImpl
  await authenticate({
    filePath, ...run.options,
    fetchImpl: (url, init) => {
      assert.equal(init.redirect, "error", "all authentication endpoints must reject HTTP redirects")
      return fetchImpl(url, init)
    },
  })
  assert.equal(run.requests.length, 4)
})

// Sign-in reads COPILOT_OAUTH_CLIENT_ID from this process's environment.
function oauthClientIdSetter(t) {
  const original = process.env.COPILOT_OAUTH_CLIENT_ID
  const set = (value) => {
    if (value === undefined) delete process.env.COPILOT_OAUTH_CLIENT_ID
    else process.env.COPILOT_OAUTH_CLIENT_ID = value
  }
  t.after(() => set(original))
  return set
}

test("device sign-in uses and names OpenCode's OAuth app, as the README does, unless COPILOT_OAUTH_CLIENT_ID sets another", async (t) => {
  const { main } = await authentication()
  const setClientId = oauthClientIdSetter(t)
  // main() is the CLI: it uses global fetch, the real clock and COPILOT_AUTH_FILE.
  const authFile = process.env.COPILOT_AUTH_FILE
  t.after(() => {
    if (authFile === undefined) delete process.env.COPILOT_AUTH_FILE
    else process.env.COPILOT_AUTH_FILE = authFile
  })
  let fetchImpl
  t.mock.method(globalThis, "fetch", (url, init) => fetchImpl(url, init))
  const log = t.mock.method(console, "log", () => {})
  const notice = "GitHub will ask you to authorize OpenCode: this project signs in through OpenCode's public OAuth app."
  for (const [setting, expected] of [[undefined, "Ov23li8tweQw6odWQebz"], ["", "Ov23li8tweQw6odWQebz"],
    ["Iv1.fixture_app-01", "Iv1.fixture_app-01"]]) {
    setClientId(setting)
    const { filePath } = await fixture(t)
    process.env.COPILOT_AUTH_FILE = filePath
    const run = scenario({ deviceData: device({ interval: 0.001 }) })
    const clientIds = []
    fetchImpl = (url, init) => {
      if (init.body) clientIds.push(JSON.parse(init.body).client_id)
      return run.options.fetchImpl(url, init)
    }
    log.mock.resetCalls()
    await main()
    assert.deepEqual(clientIds, [expected, expected], "the device code request and the poll must both use the chosen app")
    assert.equal(JSON.parse(await readFile(filePath, "utf8")).client_id, expected, "the auth file must record the app")
    const lines = log.mock.calls.map(({ arguments: [line] }) => line)
    const code = lines.indexOf("Enter the device code: FIXTURE")
    assert.ok(code >= 0, "sign-in must print the device code")
    assert.equal(lines.indexOf(notice), expected === "Ov23li8tweQw6odWQebz" ? code + 1 : -1,
      "the OpenCode notice must follow the device code, and only when the sign-in uses OpenCode's app")
  }
  const readme = await readFile(new URL("../README.md", import.meta.url), "utf8")
  assert.ok(readme.includes("https://github.com/settings/connections/applications/Ov23li8tweQw6odWQebz"),
    "the README must link to the page where users revoke the app the sign-in uses")
})

test("a saved sign-in from another app is replaced only after signing in with the configured app", async (t) => {
  const { authenticate } = await authentication()
  const { readAuthToken } = await credentials()
  const setClientId = oauthClientIdSetter(t)
  const { filePath } = await fixture(t)
  // Saved before the auth file recorded the app, so from OpenCode's.
  const original = JSON.stringify({ access_token: OTHER_TOKEN })
  await writeFile(filePath, original)
  const notices = []
  const onNotice = (message) => notices.push(message)
  setClientId("Iv1.fixture_app-01")
  const denied = scenario({ polls: [{ error: "access_denied" }] })
  await assert.rejects(authenticate({ filePath, ...denied.options, onNotice }), /denied/i)
  assert.deepEqual(denied.requests.map(({ path }) => path), ["/login/device/code", "/login/oauth/access_token"])
  assert.equal(await readFile(filePath, "utf8"), original)
  assert.equal((await authenticate({ filePath, ...scenario().options, onNotice })).source, "device")
  const saved = JSON.parse(await readFile(filePath, "utf8"))
  assert.equal(saved.access_token, TOKEN)
  assert.equal(saved.client_id, "Iv1.fixture_app-01")
  assert.equal(await readAuthToken(filePath), TOKEN, "the proxy uses whichever sign-in is saved")
  assert.equal((await authenticate({ filePath, ...scenario().options, onNotice })).source, "existing")
  setClientId(undefined)
  const back = scenario({ polls: [{ access_token: OTHER_TOKEN }] })
  assert.equal((await authenticate({ filePath, ...back.options, onNotice })).source, "device")
  assert.equal(JSON.parse(await readFile(filePath, "utf8")).client_id, "Ov23li8tweQw6odWQebz")
  assert.deepEqual(notices, [
    "The saved sign-in is from OpenCode; signing in with the app from COPILOT_OAUTH_CLIENT_ID.",
    "The saved sign-in is from OpenCode; signing in with the app from COPILOT_OAUTH_CLIENT_ID.",
    "The saved sign-in is from another app; signing in with OpenCode's app, since COPILOT_OAUTH_CLIENT_ID is unset.",
  ])
})

test("an invalid COPILOT_OAUTH_CLIENT_ID stops sign-in with a clear message before any request", async (t) => {
  const { authenticate } = await authentication()
  const setClientId = oauthClientIdSetter(t)
  const { filePath } = await fixture(t)
  for (const value of ["fixture app", "fixture/app", "fixture\napp", "x".repeat(65)]) {
    setClientId(value)
    const run = scenario()
    await assert.rejects(authenticate({ filePath, ...run.options }), (error) =>
      /^COPILOT_OAUTH_CLIENT_ID must be a GitHub OAuth app client ID/.test(error.message) && !error.message.includes(value))
    assert.equal(run.requests.length, 0)
  }
  assert.equal(existsSync(filePath), false)
})

test("OAuth polling honors the complete HTTP Retry-After hint without changing later normal polling", async (t) => {
  const { authenticate } = await authentication()
  const { filePath } = await fixture(t)
  const run = scenario({ polls: [
    () => new Response("busy", { status: 429, headers: { "retry-after": "90" } }),
    { error: "authorization_pending" },
    { access_token: TOKEN },
  ] })
  await authenticate({ filePath, ...run.options })
  assert.deepEqual(run.sleeps, [1000, 90000, 2000])
})

test("a polling Retry-After beyond expiry never causes an early extra authorization attempt", async (t) => {
  const { authenticate } = await authentication()
  const { filePath } = await fixture(t)
  const run = scenario({ deviceData: device({ expires_in: 7 }), polls: [
    () => new Response("busy", { status: 429, headers: { "retry-after": "90" } }),
  ] })
  await assert.rejects(authenticate({ filePath, ...run.options }), /expired/i)
  assert.deepEqual(run.sleeps, [1000, 6000])
  assert.equal(run.requests.filter((request) => request.path.endsWith("access_token")).length, 1)
})
