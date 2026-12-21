import test from "node:test"
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import fsPromises, { mkdtemp, readFile, writeFile, readdir, rm, stat, chmod, mkdir } from "node:fs/promises"
import { syncBuiltinESMExports } from "node:module"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { execFile } from "node:child_process"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)
const credentialsUrl = new URL("./credentials.mjs", import.meta.url)
const authUrl = new URL("./auth.mjs", import.meta.url)
const cliFile = fileURLToPath(new URL("./cli.mjs", import.meta.url))
// All values below are fixtures, never credentials from the user's environment.
const TOKEN = "test-only-oauth-fixture"
const OTHER_TOKEN = "test-only-replacement-fixture"

async function credentials() {
  assert.ok(existsSync(credentialsUrl), "the shared credentials module must exist")
  return import(credentialsUrl.href)
}

async function authentication() {
  const source = await readFile(authUrl, "utf8")
  assert.ok(/export async function authenticate\b/.test(source),
    "auth.mjs must export the real workflow without running the CLI on import")
  return import(authUrl.href)
}

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "copilot-auth-test-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return { dir, filePath: join(dir, "auth fixture & private.json") }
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

async function windowsAcl(filePath) {
  // Pass the fixture path through the environment, never interpolate it into a shell command.
  const { stdout } = await execFileAsync("powershell.exe", [
    "-NoProfile", "-NonInteractive", "-Command",
    "$ErrorActionPreference = 'Stop'; $acl = [System.IO.File]::GetAccessControl($env:COPILOT_TEST_ACL_PATH); " +
    "$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value; " +
    "$rules = @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])); " +
    "[pscustomobject]@{ Protected = $acl.AreAccessRulesProtected; " +
    "OtherPrincipals = @($rules | Where-Object { $_.IdentityReference.Value -ne $sid }).Count; " +
    "Inherited = @($rules | Where-Object { $_.IsInherited }).Count; " +
    "RuleCount = $rules.Count } | ConvertTo-Json -Compress",
  ], { env: { ...process.env, COPILOT_TEST_ACL_PATH: filePath } })
  return JSON.parse(stdout)
}

async function assertPrivate(filePath) {
  if (process.platform !== "win32") {
    assert.equal((await stat(filePath)).mode & 0o777, 0o600)
    return
  }
  const acl = await windowsAcl(filePath)
  assert.equal(acl.Protected, true, "credential ACL must disable inherited access")
  assert.equal(acl.OtherPrincipals + acl.Inherited, 0, "credential ACL must grant only the current user")
  assert.ok(acl.RuleCount > 0, "credential ACL must retain owner access")
}

test("shared credential paths honor overrides and home defaults", async () => {
  const { authFilePath, proxyKeyFilePath } = await credentials()
  assert.equal(authFilePath({}), join(homedir(), ".claude-copilot-auth.json"))
  assert.equal(proxyKeyFilePath({}), join(homedir(), ".claude-copilot-proxy-key.json"))
  assert.equal(authFilePath({ COPILOT_AUTH_FILE: "fixture-auth" }), "fixture-auth")
  assert.equal(proxyKeyFilePath({ COPILOT_PROXY_KEY_FILE: "fixture-key" }), "fixture-key")
})

test("readAuthToken reads only the specified fixture and rejects absent/invalid input without secret leakage", async (t) => {
  const { readAuthToken } = await credentials()
  const { filePath } = await fixture(t)
  await assert.rejects(readAuthToken(filePath), (err) => err.code === "ENOENT" && /auth|credential/i.test(err.message))
  for (const content of ["{", `{"access_token":"${TOKEN}"`, "null", "{}", '{"access_token":42}', '{"access_token":"  "}']) {
    await writeFile(filePath, content)
    await assert.rejects(readAuthToken(filePath), (err) =>
      /invalid|nonempty|json/i.test(err.message) && !err.message.includes(TOKEN))
  }
  await writeFile(filePath, JSON.stringify({ access_token: TOKEN }))
  assert.equal(await readAuthToken(filePath), TOKEN)
})

test("a credential file other users can read, as older versions wrote it, is restricted when read", {
  skip: process.platform === "win32" && "POSIX permissions only",
}, async (t) => {
  const { readAuthToken } = await credentials()
  const { filePath } = await fixture(t)
  await writeFile(filePath, JSON.stringify({ access_token: TOKEN }))
  await chmod(filePath, 0o644)
  assert.equal(await readAuthToken(filePath), TOKEN)
  assert.equal((await stat(filePath)).mode & 0o777, 0o600)
})

test("a credential file other users can change is restricted with a warning that they could have changed it", {
  skip: process.platform === "win32" && "POSIX permissions only",
}, async (t) => {
  const { getProxyKey } = await credentials()
  const { filePath } = await fixture(t)
  await writeFile(filePath, JSON.stringify({ api_key: "fixture-key" }))
  await chmod(filePath, 0o666)
  const warn = t.mock.method(console, "warn", () => {})
  assert.equal(await getProxyKey({ filePath, create: false }), "fixture-key")
  assert.equal((await stat(filePath)).mode & 0o777, 0o600)
  assert.equal(warn.mock.callCount(), 1)
  assert.match(warn.mock.calls[0].arguments[0], /other users could have changed it/)
})

test("a credential file another user owns is refused, unless root owns it or reads it, as in Docker", {
  skip: process.platform === "win32" && "POSIX owners only",
}, async (t) => {
  const { readAuthToken, getProxyKey, savePrivateJson } = await credentials()
  const { dir, filePath } = await fixture(t)
  const keyPath = join(dir, "key.json")
  await savePrivateJson(filePath, { access_token: TOKEN })
  const key = await getProxyKey({ filePath: keyPath })
  // Only root can give a file away, so the test reports the owners it needs.
  const me = 4242
  let owner = me + 1
  const getuid = t.mock.method(process, "getuid", () => me)
  const originalOpen = fsPromises.open
  const interceptedOpen = t.mock.method(fsPromises, "open", async (file, ...options) => {
    const handle = await originalOpen(file, ...options)
    if (file === filePath || file === keyPath) {
      const realStat = handle.stat.bind(handle)
      handle.stat = async (...args) => Object.assign(await realStat(...args), { uid: owner })
    }
    return handle
  })
  syncBuiltinESMExports()
  try {
    await assert.rejects(readAuthToken(filePath), (error) => error.code === "ERR_CREDENTIAL_OWNER" &&
      error.message.includes(filePath) && error.message.includes("Delete it and sign in again.") && !error.message.includes(TOKEN))
    await assert.rejects(getProxyKey({ filePath: keyPath }), (error) =>
      error.code === "ERR_CREDENTIAL_OWNER" && error.message.includes("the proxy creates a new key"))
    assert.equal(JSON.parse(await readFile(keyPath, "utf8")).api_key, key, "a refused key file must not be replaced")
    // As OpenSSH does, trust root's files: root can change any file anyway.
    owner = 0
    assert.equal(await readAuthToken(filePath), TOKEN)
    owner = me + 1
    getuid.mock.mockImplementation(() => 0)
    assert.equal(await readAuthToken(filePath), TOKEN)
    assert.equal(await getProxyKey({ filePath: keyPath }), key)
  } finally {
    interceptedOpen.mock.restore()
    syncBuiltinESMExports()
  }
})

test("private JSON replacement is complete and leaves directory permissions and unrelated files intact", async (t) => {
  const { savePrivateJson, readAuthToken } = await credentials()
  const { dir, filePath } = await fixture(t)
  if (process.platform !== "win32") await chmod(dir, 0o750)
  const before = (await stat(dir)).mode
  await writeFile(join(dir, ".unrelated.tmp"), "leave me")
  await savePrivateJson(filePath, { access_token: TOKEN })
  await assertPrivate(filePath)
  await savePrivateJson(filePath, { access_token: OTHER_TOKEN, complete: true })
  assert.equal(await readAuthToken(filePath), OTHER_TOKEN)
  assert.equal(JSON.parse(await readFile(filePath, "utf8")).complete, true)
  await assertPrivate(filePath)
  assert.equal((await stat(dir)).mode, before)
  assert.deepEqual((await readdir(dir)).sort(), [".unrelated.tmp", "auth fixture & private.json"])
})

test("Windows credential protection removes unexpected explicit grants before publication", {
  skip: process.platform !== "win32",
}, async (t) => {
  const { savePrivateJson, getProxyKey } = await credentials()
  const { dir, filePath } = await fixture(t)
  const originalOpen = fsPromises.open
  const icacls = join(process.env.SystemRoot || "C:\\Windows", "System32", "icacls.exe")
  let seeded = 0
  const interceptedOpen = t.mock.method(fsPromises, "open", async (file, ...options) => {
    const handle = await originalOpen(file, ...options)
    if (typeof file === "string" && file.startsWith(dir) && file.endsWith(".tmp")) {
      try {
        assert.equal((await handle.stat()).size, 0)
        await execFileAsync(icacls, [file, "/grant:r", "*S-1-1-0:(R)"], { windowsHide: true })
        seeded++
      } catch (error) {
        await handle.close()
        throw error
      }
    }
    return handle
  })
  syncBuiltinESMExports()
  try {
    await savePrivateJson(filePath, { access_token: TOKEN })
    await assertPrivate(filePath)
    const keyPath = join(dir, "key.json")
    await getProxyKey({ filePath: keyPath })
    await assertPrivate(keyPath)
    assert.equal(seeded, 2)
  } finally {
    interceptedOpen.mock.restore()
    syncBuiltinESMExports()
  }
})

test("Windows credential temp files never inherit access from a folder other users can read", {
  skip: process.platform !== "win32",
}, async (t) => {
  const { savePrivateJson, getProxyKey } = await credentials()
  const { dir, filePath } = await fixture(t)
  const keyPath = join(dir, "key.json")
  const icacls = join(process.env.SystemRoot || "C:\\Windows", "System32", "icacls.exe")
  await execFileAsync(icacls, [dir, "/grant", "*S-1-1-0:(OI)(CI)(R)"], { windowsHide: true })
  const control = join(dir, "control.txt")
  await writeFile(control, "not secret")
  assert.ok((await windowsAcl(control)).OtherPrincipals > 0, "new files in the fixture folder must inherit Everyone")
  await rm(control)
  const originalOpen = fsPromises.open
  const atCreation = []
  const interceptedOpen = t.mock.method(fsPromises, "open", async (file, ...options) => {
    const handle = await originalOpen(file, ...options)
    if (typeof file === "string" && file.startsWith(dir) && file.endsWith(".tmp")) {
      try {
        // Another user's handle opened now would keep its access after the ACL changes.
        atCreation.push((await windowsAcl(file)).OtherPrincipals)
      } catch (error) {
        await handle.close()
        throw error
      }
    }
    return handle
  })
  syncBuiltinESMExports()
  try {
    await savePrivateJson(filePath, { access_token: TOKEN })
    await getProxyKey({ filePath: keyPath })
  } finally {
    interceptedOpen.mock.restore()
    syncBuiltinESMExports()
  }
  assert.deepEqual(atCreation, [0, 0])
  await assertPrivate(filePath)
  await assertPrivate(keyPath)
  assert.deepEqual((await readdir(dir)).sort(), ["auth fixture & private.json", "key.json"])
})

test("a Windows credential file other users can access is rewritten into a file private from creation, with a warning", {
  skip: process.platform !== "win32",
}, async (t) => {
  const { getProxyKey, readAuthToken, savePrivateJson } = await credentials()
  const { dir, filePath } = await fixture(t)
  const original = JSON.stringify({ api_key: "fixture-key", note: "kept byte for byte" })
  await writeFile(filePath, original)
  // Like a key file another user placed, granting Everyone full control.
  const icacls = join(process.env.SystemRoot || "C:\\Windows", "System32", "icacls.exe")
  await execFileAsync(icacls, [filePath, "/grant", "*S-1-1-0:(F)"], { windowsHide: true })
  const originalOpen = fsPromises.open
  const atCreation = []
  const interceptedOpen = t.mock.method(fsPromises, "open", async (file, ...options) => {
    const handle = await originalOpen(file, ...options)
    if (typeof file === "string" && file.startsWith(dir) && file.endsWith(".tmp")) {
      try {
        atCreation.push((await windowsAcl(file)).OtherPrincipals)
      } catch (error) {
        await handle.close()
        throw error
      }
    }
    return handle
  })
  syncBuiltinESMExports()
  const warn = t.mock.method(console, "warn", () => {})
  try {
    assert.equal(await getProxyKey({ filePath, create: false }), "fixture-key")
  } finally {
    interceptedOpen.mock.restore()
    syncBuiltinESMExports()
  }
  // The key moved into a new file that only the current user could ever open;
  // changing the old file's ACL in place would briefly have widened it.
  assert.deepEqual(atCreation, [0])
  assert.equal(await readFile(filePath, "utf8"), original)
  await assertPrivate(filePath)
  assert.equal(warn.mock.callCount(), 1)
  assert.match(warn.mock.calls[0].arguments[0], /until now, other users could read or change it/)
  const privatePath = join(dir, "private.json")
  await savePrivateJson(privatePath, { access_token: TOKEN })
  assert.equal(await readAuthToken(privatePath), TOKEN)
  assert.equal(warn.mock.callCount(), 1, "a file that only the current user can access must be read without a warning")
  assert.deepEqual((await readdir(dir)).sort(), ["auth fixture & private.json", "private.json"])
})

test("rewriting a Windows credential file doesn't undo a save made after it was read, even while a rename is retried", {
  skip: process.platform !== "win32",
}, async (t) => {
  const { getProxyKey } = await credentials()
  const { dir, filePath } = await fixture(t)
  const retried = join(dir, "retried.json")
  const icacls = join(process.env.SystemRoot || "C:\\Windows", "System32", "icacls.exe")
  for (const path of [filePath, retried]) {
    await writeFile(path, JSON.stringify({ api_key: "fixture-key" }))
    await execFileAsync(icacls, [path, "/grant", "*S-1-1-0:(F)"], { windowsHide: true })
  }
  const newer = JSON.stringify({ api_key: "newer-fixture-key" })
  // The private copy of filePath is created in a staging folder named after it.
  const filePathCopy = join(dir, ".auth fixture & private.json.")
  const originalOpen = fsPromises.open
  const interceptedOpen = t.mock.method(fsPromises, "open", async (file, ...options) => {
    const handle = await originalOpen(file, ...options)
    // Another process saves while this one prepares its private copy.
    if (typeof file === "string" && file.startsWith(filePathCopy) && file.endsWith(".tmp")) await writeFile(filePath, newer)
    return handle
  })
  // Here the save lands while the first rename fails, as when a reader holds the file.
  const originalRename = fsPromises.rename
  let renames = 0
  const interceptedRename = t.mock.method(fsPromises, "rename", async (from, to) => {
    if (to === retried && !renames++) {
      await writeFile(retried, newer)
      throw Object.assign(new Error("Simulated sharing violation"), { code: "EPERM" })
    }
    return originalRename(from, to)
  })
  syncBuiltinESMExports()
  t.mock.method(console, "warn", () => {})
  try {
    assert.equal(await getProxyKey({ filePath, create: false }), "fixture-key")
    assert.equal(await getProxyKey({ filePath: retried, create: false }), "fixture-key")
  } finally {
    interceptedOpen.mock.restore()
    interceptedRename.mock.restore()
    syncBuiltinESMExports()
  }
  assert.equal(renames, 1, "a file that changed must not be renamed over on a retry")
  assert.equal(await readFile(filePath, "utf8"), newer)
  assert.equal(await readFile(retried, "utf8"), newer)
  assert.deepEqual((await readdir(dir)).sort(), ["auth fixture & private.json", "retried.json"])
})

test("the Windows ACL check knows the current account by SID or SDDL alias, and counts everyone else", async () => {
  const { onlyAllows } = await credentials()
  const user = "S-1-5-21-1-2-3-1001"
  for (const [dacl, sid, expected] of [
    ["D:PAI(A;;FA;;;S-1-5-21-1-2-3-1001)", user, true],
    ["D:AI(A;ID;FA;;;S-1-5-21-1-2-3-1001)", user, true],
    ["D:AI(D;ID;FA;;;WD)(OD;;FA;;;BA)(A;;FA;;;S-1-5-21-1-2-3-1001)", user, true],
    ["D:P", user, true],
    ["D:PAI(A;;FA;;;S-1-5-21-1-2-3-1001)(A;;FR;;;WD)", user, false],
    ["D:AI(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;FA;;;S-1-5-21-1-2-3-1001)", user, false],
    ["D:NO_ACCESS_CONTROL", user, false],
    ["D:P(A;;FA)", user, false],
    ["not a DACL", user, false],
    ["D:PAI(A;;FA;;;SY)", "S-1-5-18", true],
    ["D:PAI(A;;FR;;;LS)", "S-1-5-19", true],
    ["D:PAI(A;;FA;;;NS)", "S-1-5-20", true],
    ["D:PAI(A;;FA;;;LA)", "S-1-5-21-1-2-3-500", true],
    ["D:AI(A;ID;FR;;;LG)", "S-1-5-21-1-2-3-501", true],
    ["D:PAI(A;;FA;;;LA)(A;ID;FA;;;SY)", "S-1-5-21-1-2-3-500", false],
    ["D:PAI(A;;FA;;;LA)", user, false],
    ["D:PAI(A;;FA;;;SY)", user, false],
    ["D:PAI(A;;FA;;;LA)", "S-1-12-1-1-2-3-500", false],
  ]) {
    assert.equal(onlyAllows(dacl, sid), expected, `${dacl} for ${sid}`)
  }
})

test("readers never observe partial JSON during replacements", async (t) => {
  const { savePrivateJson } = await credentials()
  const { filePath } = await fixture(t)
  await savePrivateJson(filePath, { revision: 0, padding: "x".repeat(65536) })
  let finished = false
  let reads = 0
  const reader = (async () => {
    while (!finished) {
      const data = JSON.parse(await readFile(filePath, "utf8"))
      assert.equal(data.padding.length, 65536)
      assert.ok(Number.isInteger(data.revision))
      reads++
    }
  })()
  try {
    for (let revision = 1; revision <= 4; revision++) {
      await savePrivateJson(filePath, { revision, padding: "x".repeat(65536) })
    }
  } finally {
    finished = true
    await reader
  }
  assert.ok(reads > 0)
})

test("failed writes preserve existing contents and remove only owned temporary files", async (t) => {
  const { savePrivateJson } = await credentials()
  const { dir, filePath } = await fixture(t)
  await writeFile(filePath, "original")
  const circular = {}
  circular.self = circular
  await assert.rejects(savePrivateJson(filePath, circular), /json|serializ/i)
  assert.equal(await readFile(filePath, "utf8"), "original")
  const targetDirectory = join(dir, "not-a-file")
  await mkdir(targetDirectory)
  await assert.rejects(savePrivateJson(targetDirectory, { access_token: TOKEN }))
  assert.deepEqual((await readdir(dir)).sort(), ["auth fixture & private.json", "not-a-file"])
})

test("proxy keys are random, private, persistent, and never regenerated on corrupt input", async (t) => {
  const { getProxyKey } = await credentials()
  const { filePath, dir } = await fixture(t)
  await assert.rejects(getProxyKey({ filePath, create: false }), /missing|not found|exist/i)
  const key = await getProxyKey({ filePath })
  assert.match(key, /^[a-f0-9]{64,}$/)
  assert.equal(await getProxyKey({ filePath }), key)
  assert.equal(await getProxyKey({ filePath, create: false }), key)
  await assertPrivate(filePath)
  const second = await getProxyKey({ filePath: join(dir, "second.json") })
  assert.notEqual(second, key)
  for (const content of ["{", "null", "{}", '{"api_key":true}', '{"api_key":" "}']) {
    await writeFile(filePath, content)
    await assert.rejects(getProxyKey({ filePath }), /invalid|json|nonempty/i)
    assert.equal(await readFile(filePath, "utf8"), content)
  }
})

test("concurrent first-time proxy key creators agree on the committed key", async (t) => {
  const { getProxyKey } = await credentials()
  const { filePath, dir } = await fixture(t)
  const keys = await Promise.all(Array.from({ length: 12 }, () => getProxyKey({ filePath })))
  assert.equal(new Set(keys).size, 1)
  assert.equal(JSON.parse(await readFile(filePath, "utf8")).api_key, keys[0])
  assert.deepEqual(await readdir(dir), ["auth fixture & private.json"])
})

test("independent processes agree on one non-overwritten proxy key without printing it", async (t) => {
  await credentials()
  const { filePath } = await fixture(t)
  const code = `import assert from "node:assert/strict";
    import { readFile } from "node:fs/promises";
    const { getProxyKey } = await import(process.env.COPILOT_TEST_MODULE);
    const key = await getProxyKey({ filePath: process.env.COPILOT_TEST_FILE });
    await new Promise(resolve => setTimeout(resolve, 100));
    const stored = JSON.parse(await readFile(process.env.COPILOT_TEST_FILE, "utf8")).api_key;
    assert.ok(key === stored, "all creators must use the committed key");
    console.log("ok");`
  const results = await Promise.all(Array.from({ length: 6 }, () =>
    execFileAsync(process.execPath, ["--input-type=module", "-e", code], {
      env: { ...process.env, COPILOT_TEST_MODULE: credentialsUrl.href, COPILOT_TEST_FILE: filePath },
      timeout: 15000,
    })))
  for (const result of results) {
    assert.equal(result.stdout.trim(), "ok")
    assert.equal(result.stderr, "")
  }
})

test("credential paths reject unsafe input without starting external commands", async () => {
  const { savePrivateJson, readAuthToken, getProxyKey } = await credentials()
  for (const filePath of ["", "bad\0path", 42]) {
    await assert.rejects(savePrivateJson(filePath, {}), /path/i)
    await assert.rejects(readAuthToken(filePath), /path/i)
    await assert.rejects(getProxyKey({ filePath }), /path/i)
  }
  if (process.platform === "win32") {
    await assert.rejects(savePrivateJson("C:\\fixture.json:stream", {}), /path|stream/i)
  }
})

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
  const note = "A proxy already running in Docker keeps the previous sign-in until you recreate it (see README: Switching accounts).\n"
  // A switch replaces the saved file, even when GitHub then fails to verify the new token;
  // a first sign-in leaves no previous one.
  for (const [saved, args, userStatus] of [[true, ["--switch"], 200], [true, ["--switch"], 503], [false, [], 200]]) {
    const routes = {
      "/login/device/code": { body: device({ interval: 0.01 }) },
      "/login/oauth/access_token": { body: { access_token: TOKEN } },
      "/user": { status: userStatus, body: { login: "fixture-user" } },
      "/models": { body: { data: [{ id: "fixture-model" }] } },
    }
    const { filePath } = await fixture(t)
    if (saved) await writeFile(filePath, JSON.stringify({ access_token: OTHER_TOKEN }))
    const { stdout } = await signIn([fileURLToPath(authUrl), ...args], filePath, routes).catch((error) => error)
    assert.match(stdout, /^Token saved to: /m)
    assert.equal(stdout.includes(note), saved, stdout)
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

test("Windows ACL setup failure refuses secret writes and cleans owned temporary files", {
  skip: process.platform !== "win32",
}, async (t) => {
  await credentials()
  const { filePath, dir } = await fixture(t)
  await writeFile(filePath, "original fixture")
  // Initialize Node's random generator before SystemRoot changes: on Node 26,
  // OpenSSL locates Windows' entropy source through SystemRoot on first use.
  const code = `import assert from "node:assert/strict";
    import { randomUUID } from "node:crypto";
    randomUUID();
    process.env.SystemRoot = process.env.COPILOT_TEST_ROOT;
    const { savePrivateJson } = await import(process.env.COPILOT_TEST_MODULE);
    await assert.rejects(savePrivateJson(process.env.COPILOT_TEST_FILE, {access_token:"never-written-fixture"}),
      error => error.code === "ERR_CREDENTIAL_ACL");
    console.log("refused");`
  const result = await execFileAsync(process.execPath, ["--input-type=module", "-e", code], {
    env: { ...process.env, COPILOT_TEST_ROOT: dir, COPILOT_TEST_MODULE: credentialsUrl.href, COPILOT_TEST_FILE: filePath },
    timeout: 15000,
  })
  assert.equal(result.stdout.trim(), "refused")
  assert.equal(result.stderr, "")
  assert.equal(await readFile(filePath, "utf8"), "original fixture")
  assert.deepEqual(await readdir(dir), ["auth fixture & private.json"])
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

test("stored credentials reject values that cannot safely round-trip through HTTP headers and key output", async (t) => {
  const { readAuthToken, getProxyKey } = await credentials()
  const { filePath } = await fixture(t)
  for (const field of ["access_token", "api_key"]) {
    for (const value of [` ${TOKEN}`, `${TOKEN} `, `${TOKEN}\nline`, `${TOKEN}\u0000`, `${TOKEN}\u0100`]) {
      const original = JSON.stringify({ [field]: value })
      await writeFile(filePath, original)
      await assert.rejects(field === "access_token" ? readAuthToken(filePath) : getProxyKey({ filePath }),
        (error) => error.code === "ERR_CREDENTIAL_FORMAT" && !error.message.includes(TOKEN))
      assert.equal(await readFile(filePath, "utf8"), original)
    }
  }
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
