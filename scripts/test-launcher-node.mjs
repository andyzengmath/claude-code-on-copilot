// Launcher tests of the package command and of the Node fallback and its log; the others are in test-launcher.mjs and test-launcher-docker.mjs.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { chmod, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { delimiter, dirname, join } from "node:path"
import test from "node:test"
import { savePrivateJson } from "./credentials.mjs"
import { fixture } from "./test-helpers/gateway.mjs"
import { availablePort, bash, launch, options, root, setup } from "./test-helpers/launcher.mjs"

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

// npm 11's @npmcli/run-script gives the command that npx runs this PATH: the
// npx cache's node_modules/.bin, the current folder's and every parent's, and
// npm's node-gyp-bin, then the user's own. A project can commit programs there.
// npx also finds there the node that starts the package command, before any of
// its code runs; this test starts it with this Node.js.
test("under npx, the package command's launch runs no program from a project's node_modules/.bin", options, async (t) => {
  const { env, directory } = await setup(t, await availablePort())
  const project = join(directory, "project")
  env.TEST_PLANTED = join(directory, "planted.log")
  for (const folder of [project, directory]) {
    await mkdir(join(folder, "node_modules", ".bin"), { recursive: true })
    for (const name of ["bash", "claude", "docker", "node"]) {
      await writeFile(join(folder, "node_modules", ".bin", name), `#!/bin/sh\necho ${name} >> "$TEST_PLANTED"\nexit 1\n`, { mode: 0o755 })
    }
  }
  const npm = [join(directory, "npx cache", "node_modules", ".bin")]
  for (let folder = project; ; folder = dirname(folder)) {
    npm.push(join(folder, "node_modules", ".bin"))
    if (dirname(folder) === folder) break
  }
  npm.push(join(directory, "npm", "node_modules", "@npmcli", "run-script", "lib", "node-gyp-bin"))
  // Windows names the variable Path.
  const path = [...npm, env.PATH].join(delimiter)
  delete env.PATH
  Object.assign(env, { [process.platform === "win32" ? "Path" : "PATH"]: path, npm_lifecycle_event: "npx" })
  const result = await launch(t, env, [], { cli: true, cwd: project })
  assert.equal(existsSync(env.TEST_PLANTED), false, existsSync(env.TEST_PLANTED) ? await readFile(env.TEST_PLANTED, "utf8") : "")
  assert.equal(result.code, 0, result.stderr)
  assert.equal(JSON.parse(await readFile(env.TEST_CLIENT_RESULT, "utf8")).keyAccepted, true)
})

// An empty or relative PATH entry names a folder in the current one, a project's.
test("under npx, the package command's launch runs no program from a folder that PATH names relative to the project", options, async (t) => {
  const { env, directory } = await setup(t, await availablePort())
  const project = join(directory, "project")
  env.TEST_PLANTED = join(directory, "planted.log")
  for (const folder of [project, join(project, "tools")]) {
    await mkdir(folder, { recursive: true })
    for (const name of ["bash", "claude", "docker", "node"]) {
      await writeFile(join(folder, name), `#!/bin/sh\necho ${name} >> "$TEST_PLANTED"\nexit 1\n`, { mode: 0o755 })
    }
  }
  // Windows names the variable Path.
  const path = ["tools", "", env.PATH].join(delimiter)
  delete env.PATH
  Object.assign(env, { [process.platform === "win32" ? "Path" : "PATH"]: path, npm_lifecycle_event: "npx" })
  const result = await launch(t, env, [], { cli: true, cwd: project })
  assert.equal(existsSync(env.TEST_PLANTED), false, existsSync(env.TEST_PLANTED) ? await readFile(env.TEST_PLANTED, "utf8") : "")
  assert.equal(result.code, 0, result.stderr)
  assert.equal(JSON.parse(await readFile(env.TEST_CLIENT_RESULT, "utf8")).keyAccepted, true)
})

test("without a sign-in, the package command's launch names the package command's sign-in", options, async (t) => {
  const { env } = await setup(t, await availablePort())
  await rm(env.COPILOT_AUTH_FILE)
  // Run directly, the launcher names auth.mjs by its path, which through Git Bash is an MSYS path.
  const direct = await launch(t, env)
  assert.equal(direct.code, 1)
  assert.match(direct.stderr, /COPILOT_GH_HOST.*COPILOT_AUTH_FILE/)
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

test("launcher reuses a Node proxy after a same-host sign-in but refuses a different enterprise in the same file", {
  ...options, timeout: 3 * options.timeout,
}, async (t) => {
  const port = await availablePort()
  const { env } = await setup(t, port)
  await savePrivateJson(env.COPILOT_AUTH_FILE, { access_token: "first-fixture", github_host: "microsoft.ghe.com" })
  const first = await launch(t, env)
  assert.equal(first.code, 0, first.stderr)

  await savePrivateJson(env.COPILOT_AUTH_FILE, { enterprise_access_token: "second-fixture", github_host: "https://MICROSOFT.ghe.com/" })
  const same = await launch(t, env)
  assert.equal(same.code, 0, same.stderr)
  assert.match(same.stdout, /Reusing compatible proxy/)
  await rm(env.TEST_CLIENT_RESULT)

  await savePrivateJson(env.COPILOT_AUTH_FILE, { enterprise_access_token: "third-fixture", github_host: "msft.ghe.com" })
  const changed = await launch(t, env)
  assert.equal(changed.code, 1)
  assert.match(changed.stderr, /host.*restart/i)
  assert.equal(existsSync(env.TEST_CLIENT_RESULT), false)
  assert.equal((await fetch(`http://127.0.0.1:${port}/health`)).status, 200)
})

// Closing a terminal sends SIGHUP to the job it runs: the launcher's process group.
test("the proxy that the launcher starts with Node survives the SIGHUP that closing the launcher's terminal sends", {
  ...options, skip: process.platform === "win32" ? "POSIX process groups and signals" : options.skip,
}, async (t) => {
  const port = await availablePort()
  const { env } = await setup(t, port)
  const result = await launch(t, env, [], { detached: true })
  assert.equal(result.code, 0, result.stderr)
  try {
    process.kill(-result.pid, "SIGHUP")
  } catch (error) {
    // Nothing is left in the launcher's process group.
    if (error.code !== "ESRCH") throw error
  }
  await new Promise((resolve) => setTimeout(resolve, 1000))
  assert.equal((await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) })).status, 200)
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

// Services and cleared environments can lack HOME.
test("without HOME or XDG_STATE_HOME, the launcher logs the proxy it starts to a private temporary file", {
  ...options, skip: process.platform === "win32" ? "Git Bash sets HOME itself" : options.skip,
}, async (t) => {
  const port = await availablePort()
  const { env, directory } = await setup(t, port)
  const tmp = join(directory, "tmp")
  await mkdir(tmp)
  delete env.HOME
  delete env.XDG_STATE_HOME
  env.TMPDIR = tmp
  const result = await launch(t, env)
  assert.equal(result.code, 0, result.stderr)
  const name = (await readdir(tmp)).find((file) => file.startsWith(`claude-code-on-copilot-proxy-${port}.`))
  assert.ok(name, "no temporary log")
  const log = join(tmp, name)
  assert.match(await readFile(log, "utf8"), /listening on/)
  assert.ok(result.stderr.includes(`Warning: HOME is not set, so the proxy logs to ${log}; set XDG_STATE_HOME to choose another folder.\n`), result.stderr)
  assert.equal((await stat(log)).mode & 0o777, 0o600)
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

// The proxy the launcher starts can still answer with another sign-in, for
// example when the auth file changed while it started: Claude Code would use another account.
test("launcher stops, without starting Claude Code, when the proxy it starts with Node proves another sign-in", options, async (t) => {
  const port = await availablePort()
  const { env, directory } = await setup(t, port)
  env.TEST_PROXY_AUTH_FILE = join(directory, "another-auth.json")
  await savePrivateJson(env.TEST_PROXY_AUTH_FILE, { access_token: "another-fixture-token" })
  const result = await launch(t, env)
  assert.equal(result.code, 1)
  assert.match(result.stderr, new RegExp(`^✗ The proxy that the launcher started on port ${port} doesn't read the sign-in in .+, so the launcher stops it rather than start Claude Code with another account\\.`, "m"))
  assert.equal(existsSync(env.TEST_CLIENT_RESULT), false)
  // The proxy it started doesn't stay behind.
  assert.match(result.stdout, /^Stopping launcher-owned proxy\.\.\.$/m)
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

// The launcher shows the lines of the proxy's log that start with "Warning",
// and the README says to delete a credential file that others could change.
test("launcher shows that the proxy it starts with Node restricted an auth file other users could read", options, async (t) => {
  const { env } = await setup(t, await availablePort())
  if (process.platform === "win32") {
    const icacls = join(process.env.SystemRoot || "C:\\Windows", "System32", "icacls.exe")
    assert.equal(spawnSync(icacls, [env.COPILOT_AUTH_FILE, "/grant", "*S-1-1-0:(R)"], { windowsHide: true }).status, 0)
  } else {
    await chmod(env.COPILOT_AUTH_FILE, 0o644)
  }
  const result = await launch(t, env)
  assert.equal(result.code, 0, result.stderr)
  assert.match(result.stderr, process.platform === "win32"
    ? /^Warning: rewrote .+ so that only you can access it; until now, other users could read or change it\.$/m
    : /^Warning: restricted .+ to owner-only access; other users could read it\.$/m)
})
