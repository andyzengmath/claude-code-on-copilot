import { open, rename, link, unlink, stat, mkdir, rmdir } from "node:fs/promises"
import { randomBytes, randomUUID } from "node:crypto"
import { homedir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { normalizeGitHubHost } from "./github-host.mjs"

const execFileAsync = promisify(execFile)

export function authFilePath(env = process.env) {
  return env.COPILOT_AUTH_FILE || join(homedir(), ".claude-copilot-auth.json")
}

export function proxyKeyFilePath(env = process.env) {
  return env.COPILOT_PROXY_KEY_FILE || join(homedir(), ".claude-copilot-proxy-key.json")
}

function checkedPath(filePath) {
  if (typeof filePath !== "string" || !filePath.trim() || filePath.includes("\0")) {
    throw new TypeError("Credential file path must be a nonempty string without NUL characters.")
  }
  const absolute = resolve(filePath)
  // Alternate data streams and ambiguous Win32 names must not bypass file ACLs/publication.
  if (process.platform === "win32") {
    const withoutDrive = absolute.replace(/^[a-z]:/i, "")
    if (/[<>:"|?*\x00-\x1f]/.test(withoutDrive) ||
        withoutDrive.split(/[\\/]/).some((part) => /[. ]$/.test(part) ||
          /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
      throw new TypeError("Invalid Windows credential file path (including alternate data streams).")
    }
  }
  return absolute
}

function storageError(message, code) {
  const error = new Error(message)
  error.code = code
  return error
}

// A credential file that another user owns may hold their key or sign-in, so
// it is refused. As in OpenSSH, files root owns are trusted, since root can
// change any file; root itself is exempt too: in Docker it reads the host
// user's files.
function checkOwner(target, info, label) {
  const uid = process.getuid?.()
  if (uid === undefined || uid === 0 || info.uid === uid || info.uid === 0) return
  const remedy = label === "proxy API key" ? "Delete it; the proxy creates a new key when it next starts." : "Delete it and sign in again."
  throw storageError(`Refusing the ${label} file ${target}: another user owns it and could have chosen its contents. ${remedy} Keep credential files in a folder only you can write to.`, "ERR_CREDENTIAL_OWNER")
}

// Older versions wrote the token with default permissions (often 0644), and
// other users may be able to read or change a file at a custom path. Restrict
// such a file to the current user, or say how to. The proxy reads the sign-in
// for each request, and on Windows the check runs cacls, which is slow, so its
// result holds for the file it checked: the same inode with the same mode or,
// on Windows, where an ACL change moves only the change time, the same change
// time. A file that the check changed is checked again, as it is left.
const accessChecked = new Map()
function restrictAccess(target, info, data, handle) {
  const identity = `${info.dev}:${info.ino}:${process.platform === "win32" ? info.ctimeMs : info.mode}`
  const cached = accessChecked.get(target)
  if (cached?.identity === identity) return cached.checked
  const checked = (process.platform === "win32" ? restrictWindowsAccess(target, info, data) : restrictMode(handle, target, info.mode))
    .then((changed) => { if (changed && accessChecked.get(target)?.checked === checked) accessChecked.delete(target) })
  accessChecked.set(target, { identity, checked })
  return checked
}

// Where docker-compose.yml mounts the credential files in the container,
// read-only, once the launcher has checked them on the host.
const dockerMounts = new Set(["/run/secrets/copilot-auth.json", "/run/secrets/copilot-proxy-key.json"])

// Restricts the file open as `handle`, the one that was read, even if another
// file has replaced it at the path. Returns true if it restricted the file.
async function restrictMode(handle, target, mode) {
  if ((mode & 0o077) === 0) return
  const writable = (mode & 0o022) !== 0
  try {
    await handle.chmod(0o600)
    console.warn(`Warning: restricted ${target} to owner-only access; other users could ${writable ? "have changed" : "read"} it.`)
    return true
  } catch (error) {
    // Docker's two credential mounts can only be fixed at their source, which
    // the launcher checks on the host before Docker starts or restarts; Docker
    // Desktop shows a file mounted from Windows as mode 0777. Any other file,
    // even under /run/secrets, that can't be restricted is reported.
    if (error.code === "EROFS" && dockerMounts.has(target)) return
    const remedy = error.code === "EROFS" ? "It is on a read-only filesystem: restrict it where it is stored." : "Run: chmod 600 on that file."
    console.warn(`Warning: other users can ${writable ? "change" : "read"} ${target}, and it could not be restricted (${error.code || "error"}). ${remedy}`)
  }
}

// On Windows the file should allow no one but the current user, as new
// credential files do. cacls /S prints the DACL as SDDL, which names SIDs
// rather than localized account names. Returns true if it rewrote the file.
async function restrictWindowsAccess(target, info, data) {
  let dacl
  let sid
  try {
    const [{ stdout }, currentSid] = await Promise.all([
      execFileAsync(join(windowsSystem32(), "cacls.exe"), [target, "/S"], { windowsHide: true, timeout: 5000 }),
      currentWindowsSid(),
    ])
    dacl = stdout.match(/"(D:[^"]*)"\s*$/m)?.[1]
    sid = currentSid
  } catch (error) {
    console.warn(`Warning: cannot check who can access ${target} (${error.code || "error"}).`)
    return
  }
  if (dacl && onlyAllows(dacl, sid)) return
  try {
    // Changing the ACL in place would briefly give the file its folder's
    // inherited access, so the contents move to a file private from creation.
    if (await replacePrivately(target, data, info)) {
      console.warn(`Warning: rewrote ${target} so that only you can access it; until now, other users could read or change it.`)
      return true
    }
  } catch (error) {
    console.warn(`Warning: other users can access ${target}, and it could not be restricted (${error.code || "error"}). Remove their access in the file's Security properties.`)
  }
}

// cacls /S names some accounts by SDDL alias instead of SID: LocalSystem,
// LocalService and NetworkService, and this computer's Administrator and
// Guest accounts (RIDs 500 and 501).
function sddlAlias(sid) {
  const rid = /^S-1-5-21-\d+-\d+-\d+-(\d+)$/.exec(sid)?.[1]
  return { "S-1-5-18": "SY", "S-1-5-19": "LS", "S-1-5-20": "NS" }[sid] ?? { 500: "LA", 501: "LG" }[rid]
}

// Whether an SDDL DACL allows access to no one but `sid`. A null DACL
// (NO_ACCESS_CONTROL) allows everyone, and deny entries never widen access.
export function onlyAllows(dacl, sid) {
  const [, flags, entries] = /^D:([A-Z_]*)(.*)$/.exec(dacl) ?? []
  if (flags === undefined || flags.includes("NO_ACCESS_CONTROL")) return false
  const names = [sid, sddlAlias(sid)].filter(Boolean)
  return [...entries.matchAll(/\(([^)]*)\)/g)].every(([, entry]) => {
    const fields = entry.split(";")
    return /^[OX]?D$/.test(fields[0]) || names.includes(fields[5])
  })
}

async function readPrivateJson(target, label) {
  let handle
  let data
  let info
  try {
    handle = await open(target, "r")
    info = await handle.stat()
    data = await handle.readFile()
  } catch (error) {
    await handle?.close().catch(() => {})
    throw storageError(
      error.code === "ENOENT"
        ? `${label} file not found: ${target}. Run the corresponding setup command first.`
        : `Cannot read ${label} file: ${target} (${error.code || "I/O error"}).`,
      error.code,
    )
  }
  try {
    // Check the file that was read, through its handle, even if something
    // replaces it at the path meanwhile. Windows rewrites an exposed file
    // through its path instead, once the handle is closed.
    checkOwner(target, info, label)
    if (process.platform !== "win32") await restrictAccess(target, info, data, handle)
  } finally {
    await handle.close()
  }
  if (process.platform === "win32") await restrictAccess(target, info, data)
  try {
    return JSON.parse(data.toString("utf8"))
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    // SyntaxError messages can contain excerpts of the credential: never forward them.
    throw storageError(`Invalid JSON in ${label} file: ${target}. Repair or remove it explicitly.`, "ERR_CREDENTIAL_FORMAT")
  }
}

function privateString(value, field, target, label) {
  const text = value?.[field]
  if (typeof text !== "string" || !text || text !== text.trim() || /[^\x20-\x7e]/.test(text)) {
    throw storageError(`Invalid ${label} file: ${target}; ${field} must be a nonempty printable ASCII string without surrounding whitespace.`, "ERR_CREDENTIAL_FORMAT")
  }
  return text
}

async function readProxyKey(target) {
  const label = "proxy API key"
  return privateString(await readPrivateJson(target, label), "api_key", target, label)
}

export function tokenForHost(credential, host) {
  if (typeof credential?.accessToken !== "string" || !credential.accessToken) {
    throw storageError("Expected a GitHub sign-in with an access token.", "ERR_CREDENTIAL_FORMAT")
  }
  if ((credential.githubHost ?? "github.com") !== host) {
    throw storageError("The saved sign-in does not match the requested GitHub host.", "ERR_CREDENTIAL_HOST")
  }
  return credential.accessToken
}

/** Legacy token-only callers use GitHub.com. Enterprise callers need the host too. */
export async function readAuthToken(filePath = authFilePath()) {
  return tokenForHost(await readAuthCredential(filePath), "github.com")
}

function authCredentialHost(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw storageError("Invalid authentication credential: expected a JSON object.", "ERR_CREDENTIAL_FORMAT")
  }
  let githubHost
  if (value.github_host !== undefined) {
    try {
      githubHost = normalizeGitHubHost(value.github_host)
    } catch {
      throw storageError("Invalid authentication credential: github_host must name github.com or a SUBDOMAIN.ghe.com HTTPS host.", "ERR_CREDENTIAL_FORMAT")
    }
  }
  return githubHost
}

// A switch can replace a malformed token without forgetting which host issued it.
export async function readAuthHost(filePath = authFilePath()) {
  return authCredentialHost(await readPrivateJson(checkedPath(filePath), "authentication credential"))
}

// The launcher validates the same bytes it compares with the proxy.
export function parseAuthCredential(value, target) {
  const githubHost = authCredentialHost(value)
  if (value.enterprise_access_token !== undefined && (!githubHost || githubHost === "github.com" || value.access_token !== undefined)) {
    throw storageError("Invalid authentication credential: enterprise_access_token requires an enterprise host and no access_token.", "ERR_CREDENTIAL_FORMAT")
  }
  const field = value.enterprise_access_token === undefined ? "access_token" : "enterprise_access_token"
  return {
    accessToken: privateString(value, field, target, "authentication credential"),
    clientId: typeof value.client_id === "string" ? value.client_id : undefined,
    ...(githubHost ? { githubHost } : {}),
  }
}

/** The saved sign-in and its optional OAuth app and GitHub host metadata. */
export async function readAuthCredential(filePath = authFilePath()) {
  const target = checkedPath(filePath)
  return parseAuthCredential(await readPrivateJson(target, "authentication credential"), target)
}

function windowsSystem32() {
  return join(process.env.SystemRoot || "C:\\Windows", "System32")
}

// The current user's SID, from whoami, looked up once per process.
let windowsSid
function currentWindowsSid() {
  windowsSid ??= execFileAsync(join(windowsSystem32(), "whoami.exe"), ["/user", "/fo", "csv", "/nh"], {
    windowsHide: true, timeout: 5000,
  }).then(({ stdout }) => {
    const sid = stdout.match(/"(S-\d+(?:-\d+)+)"\s*$/m)?.[1]
    if (!sid) throw new Error("Cannot determine the current Windows SID for private credential storage.")
    return sid
  })
  return windowsSid
}

// `permissions` is "(F)" for a file, or "(OI)(CI)(F)" for a directory whose new entries inherit it.
async function protectWindowsPath(path, permissions) {
  const system32 = windowsSystem32()
  try {
    const sid = await currentWindowsSid()
    // Nothing secret has been written yet. Reset explicit default-token grants
    // before removing inherited access and granting only the current user.
    // execFile arguments (not shell interpolation) safely handle spaces/metacharacters.
    await execFileAsync(join(system32, "icacls.exe"), [path, "/reset"], {
      windowsHide: true, timeout: 5000,
    })
    await execFileAsync(join(system32, "icacls.exe"), [
      path, "/inheritance:r", "/grant:r", `*${sid}:${permissions}`,
    ], { windowsHide: true, timeout: 5000 })
  } catch (error) {
    if (!error.code && !error.killed && !error.signal) throw error
    // Refuse to write secret content if Windows ACL protection is unavailable.
    throw storageError("Cannot protect the Windows credential file ACL; no secret was written.", "ERR_CREDENTIAL_ACL")
  }
}

async function removeOwnedTemp(filePath) {
  try {
    await unlink(filePath)
  } catch (error) {
    if (error.code !== "ENOENT") throw error
  }
}

async function removeOwnedDirectory(directory) {
  try {
    await rmdir(directory)
  } catch (error) {
    if (error.code !== "ENOENT") throw error
  }
}

function jsonText(value) {
  try {
    const text = JSON.stringify(value, null, 2)
    if (text === undefined) throw new TypeError("No JSON value")
    return `${text}\n`
  } catch (error) {
    if (!(error instanceof TypeError)) throw error
    throw storageError("Cannot serialize credential value as complete JSON.", "ERR_CREDENTIAL_FORMAT")
  }
}

async function writePrivateFile(filePath, text, protect) {
  // Exclusive creation also ensures cleanup can never remove someone else's temp file.
  const handle = await open(filePath, "wx", 0o600)
  try {
    try {
      await protect(handle)
      await handle.writeFile(text, "utf8")
      await handle.sync()
    } finally {
      await handle.close()
    }
  } catch (error) {
    await removeOwnedTemp(filePath)
    throw error
  }
}

/** Writes `text` to a new private temporary file; returns its path and how to remove it. */
async function privateTemp(target, text) {
  const name = `.${basename(target)}.${randomUUID()}.tmp`
  if (process.platform !== "win32") {
    const path = join(dirname(target), name)
    await writePrivateFile(path, text, (handle) => handle.chmod(0o600))
    return { path, cleanup: () => removeOwnedTemp(path) }
  }
  // A new Windows file starts with its folder's inherited ACL, and a handle
  // opened before that ACL is replaced keeps its access. So the file is
  // created in a staging directory that is private before the file exists.
  const staging = join(dirname(target), name)
  const path = join(staging, "credential.tmp")
  await mkdir(staging)
  try {
    await protectWindowsPath(staging, "(OI)(CI)(F)")
    // Protect the file itself too, so its ACL stays private outside the staging directory.
    await writePrivateFile(path, text, () => protectWindowsPath(path, "(F)"))
  } catch (error) {
    await removeOwnedDirectory(staging)
    throw error
  }
  return {
    path,
    cleanup: async () => {
      await removeOwnedTemp(path)
      await removeOwnedDirectory(staging)
    },
  }
}

// Windows reports replacing a directory with EPERM, the same code as a held
// handle. A directory never becomes replaceable, so it must not be retried.
async function isDirectory(target) {
  try {
    return (await stat(target)).isDirectory()
  } catch {
    return false
  }
}

/**
 * Atomically replaces `target` with a new private file holding `data`; never
 * changes parent directory permissions. Given the stats of `target` as it was
 * read, it leaves a file that has changed since alone and returns false, so it
 * doesn't undo a save made meanwhile, short of one landing between its last
 * check and the rename.
 */
async function replacePrivately(target, data, readInfo) {
  const temporary = await privateTemp(target, data)
  try {
    // Windows can temporarily deny replacement while readers/antivirus hold a
    // handle. Retry only sharing/access errors, bounded in time; never unlink
    // the destination or fall back to an in-place (partial) write. Measured on
    // Windows 11 under a hot reader loop: p90 2.6s, max 2.9s blocked, so 2s
    // failed about one write in eight. 10s still fails fast on a real lock.
    const retryDeadline = Date.now() + 10000
    for (;;) {
      // Before every attempt: a save can land while a rename is retried.
      if (readInfo) {
        const current = await stat(target).catch(() => null)
        if (!current || current.ino !== readInfo.ino || current.size !== readInfo.size ||
            current.mtimeMs !== readInfo.mtimeMs) return false
      }
      try {
        await rename(temporary.path, target)
        return true
      } catch (error) {
        if (process.platform !== "win32" || !["EPERM", "EACCES", "EBUSY"].includes(error.code) ||
            Date.now() >= retryDeadline || await isDirectory(target)) throw error
        await new Promise((done) => setTimeout(done, 25))
      }
    }
  } finally {
    await temporary.cleanup()
  }
}

/** Atomic complete-JSON replacement; never changes parent directory permissions. */
export async function savePrivateJson(filePath, value) {
  await replacePrivately(checkedPath(filePath), jsonText(value))
}

export async function getProxyKey({ filePath = proxyKeyFilePath(), create = true } = {}) {
  const target = checkedPath(filePath)
  try {
    return await readProxyKey(target)
  } catch (error) {
    if (error.code !== "ENOENT" || !create) throw error
  }
  const apiKey = randomBytes(32).toString("hex")
  const temporary = await privateTemp(target, jsonText({ api_key: apiKey }))
  try {
    try {
      // Hard-link publication is atomic and MUST NOT overwrite an existing winner.
      // Unsupported filesystems fail explicitly rather than risking divergent keys.
      await link(temporary.path, target)
    } catch (error) {
      if (error.code !== "EEXIST") throw error
    }
    return await readProxyKey(target)
  } finally {
    await temporary.cleanup()
  }
}
