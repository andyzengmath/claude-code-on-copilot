import test from "node:test"
import assert from "node:assert/strict"
import childProcess from "node:child_process"
import fsPromises, { readFile, writeFile, readdir, link, rename, rm, stat, chmod, mkdir } from "node:fs/promises"
import { syncBuiltinESMExports } from "node:module"
import { homedir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { execFileAsync, credentialsUrl, TOKEN, OTHER_TOKEN, credentials, fixture } from "./test-helpers/credentials.mjs"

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

test("enterprise grants need an enterprise host and cannot be mixed with a legacy token", async (t) => {
  const { readAuthCredential, savePrivateJson } = await credentials()
  const { filePath } = await fixture(t)
  for (const metadata of [{}, { github_host: "github.com" }, { github_host: "company.ghe.com", access_token: OTHER_TOKEN }]) {
    await savePrivateJson(filePath, { enterprise_access_token: TOKEN, ...metadata })
    await assert.rejects(readAuthCredential(filePath), { code: "ERR_CREDENTIAL_FORMAT" })
  }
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
  assert.match(warn.mock.calls[0].arguments[0], /^Warning: restricted .+; other users could have changed it\.$/)
})

// Another file can replace the one that was read before the check restricts it.
test("a credential file is restricted through the handle it was read with, not a file that replaced it since", {
  skip: process.platform === "win32" && "POSIX permissions only",
}, async (t) => {
  const { readAuthToken } = await credentials()
  const { dir, filePath } = await fixture(t)
  await writeFile(filePath, JSON.stringify({ access_token: TOKEN }))
  await chmod(filePath, 0o644)
  // Another name for the file that is read, which stays once it is replaced.
  const read = join(dir, "read.json")
  await link(filePath, read)
  const replacement = join(dir, "replacement.json")
  await writeFile(replacement, JSON.stringify({ access_token: OTHER_TOKEN }))
  await chmod(replacement, 0o644)
  const originalOpen = fsPromises.open
  const interceptedOpen = t.mock.method(fsPromises, "open", async (file, ...options) => {
    const handle = await originalOpen(file, ...options)
    if (file === filePath) {
      const readData = handle.readFile.bind(handle)
      handle.readFile = async (...args) => {
        const data = await readData(...args)
        await rename(replacement, filePath)
        return data
      }
    }
    return handle
  })
  syncBuiltinESMExports()
  t.mock.method(console, "warn", () => {})
  try {
    assert.equal(await readAuthToken(filePath), TOKEN)
  } finally {
    interceptedOpen.mock.restore()
    syncBuiltinESMExports()
  }
  assert.equal((await stat(read)).mode & 0o777, 0o600)
  assert.equal((await stat(filePath)).mode & 0o777, 0o644)
})

// The proxy reads the sign-in for each request, and a new sign-in or a copy can
// replace the file, or its permissions can change, while the proxy runs.
test("a credential file is checked again when it is replaced or its permissions change", async (t) => {
  const { getProxyKey, savePrivateJson } = await credentials()
  const { dir, filePath } = await fixture(t)
  const expose = (path) => process.platform === "win32"
    ? execFileAsync(join(process.env.SystemRoot || "C:\\Windows", "System32", "icacls.exe"), [path, "/grant", "*S-1-1-0:(R)"], { windowsHide: true })
    : chmod(path, 0o644)
  await savePrivateJson(filePath, { api_key: "fixture-key" })
  const warn = t.mock.method(console, "warn", () => {})
  const read = async (key, warnings) => {
    assert.equal(await getProxyKey({ filePath, create: false }), key)
    assert.equal(warn.mock.callCount(), warnings)
    await assertPrivate(filePath)
  }
  await read("fixture-key", 0)
  // Other users get access after a read, and again right after the restriction.
  await expose(filePath)
  await read("fixture-key", 1)
  await expose(filePath)
  await read("fixture-key", 2)
  const replacement = join(dir, "replacement.json")
  await writeFile(replacement, JSON.stringify({ api_key: "replaced-fixture-key" }))
  await expose(replacement)
  await rename(replacement, filePath)
  await read("replaced-fixture-key", 3)
  assert.ok(warn.mock.calls.every((call) => call.arguments[0].startsWith("Warning: ")))
})

// On Windows the check runs cacls, which is slow, and a file that other users
// can access but that can't be restricted would warn on every request.
test("an unchanged credential file is checked once, not on every read", async (t) => {
  const { savePrivateJson } = await credentials()
  const { filePath } = await fixture(t)
  let checks = 0
  let restore
  if (process.platform === "win32") {
    await savePrivateJson(filePath, { access_token: TOKEN })
    // Counts cacls runs, through the form that util.promisify takes from execFile.
    const { execFile } = childProcess
    childProcess.execFile = Object.assign((...args) => execFile(...args), {
      [promisify.custom]: (file, ...args) => {
        if (/cacls\.exe$/i.test(file)) checks++
        return execFile[promisify.custom](file, ...args)
      },
    })
    restore = () => { childProcess.execFile = execFile }
  } else {
    await writeFile(filePath, JSON.stringify({ access_token: TOKEN }))
    await chmod(filePath, 0o644)
    // Counts attempts to restrict it through the handle that read it, which fail.
    const { open } = fsPromises
    const intercepted = t.mock.method(fsPromises, "open", async (file, ...options) => {
      const handle = await open(file, ...options)
      if (file === filePath) {
        handle.chmod = async () => {
          checks++
          throw Object.assign(new Error("Operation not permitted"), { code: "EPERM" })
        }
      }
      return handle
    })
    restore = () => intercepted.mock.restore()
  }
  syncBuiltinESMExports()
  const warn = t.mock.method(console, "warn", () => {})
  try {
    // A copy of the module of its own, which takes execFile as it is now.
    const { readAuthToken } = await import(`${credentialsUrl.href}?checks`)
    // On Windows, the first cacls run can move the change time once.
    for (let read = 0; read < 3; read++) assert.equal(await readAuthToken(filePath), TOKEN)
    const settled = checks
    assert.ok(settled > 0)
    for (let read = 0; read < 3; read++) assert.equal(await readAuthToken(filePath), TOKEN)
    assert.equal(checks, settled)
    assert.equal(warn.mock.callCount(), process.platform === "win32" ? 0 : 1)
  } finally {
    restore()
    syncBuiltinESMExports()
  }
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

// A proxy running as root restricts a credential file like any other. In Docker
// it can't: Compose mounts the two files read-only at /run/secrets, which Docker
// Desktop shows as mode 0777, owned by root, whatever their permissions on
// Windows, and the launcher checks them on the host. Any other read-only file
// that other users can access, even under /run/secrets, is reported, once.
test("a proxy that runs as root restricts a credential file, and says nothing only about Docker's read-only mounts", {
  skip: process.platform === "win32" && "POSIX permissions only",
}, async (t) => {
  const { readAuthToken, getProxyKey } = await credentials()
  const { dir, filePath } = await fixture(t)
  const readOnly = join(dir, "read-only.json")
  const readOnlyKey = join(dir, "read-only-key.json")
  const key = "k".repeat(64)
  for (const file of [filePath, readOnly]) {
    await writeFile(file, JSON.stringify({ access_token: TOKEN }))
    await chmod(file, 0o644)
  }
  await writeFile(readOnlyKey, JSON.stringify({ api_key: key }))
  await chmod(readOnlyKey, 0o644)
  t.mock.method(process, "getuid", () => 0)
  const warn = t.mock.method(console, "warn", () => {})
  assert.equal(await readAuthToken(filePath), TOKEN)
  assert.equal((await stat(filePath)).mode & 0o777, 0o600)
  assert.equal(warn.mock.callCount(), 1)
  assert.match(warn.mock.calls[0].arguments[0], /^Warning: restricted /)
  // The two mounts and another file under /run/secrets, as the container sees
  // them, and a file on another read-only filesystem.
  const otherSecret = "/run/secrets/other-auth.json"
  const secrets = {
    "/run/secrets/copilot-auth.json": readOnly,
    "/run/secrets/copilot-proxy-key.json": readOnlyKey,
    [otherSecret]: readOnly,
  }
  const originalOpen = fsPromises.open
  let attempts = 0
  const interceptedOpen = t.mock.method(fsPromises, "open", async (file, ...options) => {
    const secret = Object.hasOwn(secrets, file)
    const handle = await originalOpen(secret ? secrets[file] : file, ...options)
    if (secret || file === readOnly) {
      const realStat = handle.stat.bind(handle)
      handle.stat = async (...args) => Object.assign(await realStat(...args), { mode: 0o100777, uid: 0, gid: 0 })
      handle.chmod = async () => {
        attempts++
        throw Object.assign(new Error("Read-only file system"), { code: "EROFS" })
      }
    }
    return handle
  })
  syncBuiltinESMExports()
  try {
    assert.equal(await readAuthToken("/run/secrets/copilot-auth.json"), TOKEN)
    assert.equal(await getProxyKey({ filePath: "/run/secrets/copilot-proxy-key.json", create: false }), key)
    assert.equal(warn.mock.callCount(), 1)
    for (let read = 0; read < 2; read++) {
      for (const file of [otherSecret, readOnly]) assert.equal(await readAuthToken(file), TOKEN)
    }
  } finally {
    interceptedOpen.mock.restore()
    syncBuiltinESMExports()
  }
  assert.equal(attempts, 4)
  assert.deepEqual(warn.mock.calls.slice(1).map((call) => call.arguments[0]), [otherSecret, readOnly].map((file) =>
    `Warning: other users can change ${file}, and it could not be restricted (EROFS). It is on a read-only filesystem: restrict it where it is stored.`))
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
  assert.match(warn.mock.calls[0].arguments[0], /^Warning: rewrote .+; until now, other users could read or change it\.$/)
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
