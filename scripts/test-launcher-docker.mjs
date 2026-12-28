// Launcher tests of Docker restarts and of the checks before Docker starts; the others are in test-launcher.mjs and test-launcher-node.mjs.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash, createHmac } from "node:crypto"
import { once } from "node:events"
import { existsSync } from "node:fs"
import { chmod, readFile, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import test from "node:test"
import { onlyAllows, savePrivateJson } from "./credentials.mjs"
import { availablePort, bash, launch, options, root, setup } from "./test-helpers/launcher.mjs"
import { BUILD } from "./version.mjs"

// A Docker proxy keeps reading the auth file that it mounted after a new
// sign-in replaced it, until it restarts. The proxy proves which sign-in it
// reads, and the launcher asks Docker only when that isn't the one here.
// `reads`: "current", or "old" until a fake restart; `container`: whether
// Compose lists this project's container; `mounts`: the auth file it mounts;
// `restart`: "ok", "fail", "gone" (the proxy stops), "stale" (it succeeds,
// but the proxy still reads the old sign-in), "late" (it reports a failure,
// but the proxy reads the current sign-in by then), or "unproven" and
// "unproven-fail" (it succeeds or fails, and the proxy then proves no sign-in).
async function reuseProvingProxy(t, { reads, container = true, mounts, restart = "ok", prepare, legacy = false }) {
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
      host_proof: legacy ? undefined : createHmac("sha256", key).update(`claude-code-copilot host ${nonce} github.com`).digest("hex"),
      auth_proof: existsSync(env.TEST_UNPROVEN) ? undefined
        : createHmac("sha256", key).update(`claude-code-copilot auth ${nonce} ${digest}`).digest("hex"),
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
    TEST_UNPROVEN: join(fixtures.directory, "unproven"),
    TEST_STOP_URL: `http://127.0.0.1:${port}/fixture-stop`,
  })
  await writeFile(env.TEST_DOCKER_INSPECT, JSON.stringify([{
    State: { Running: true },
    NetworkSettings: { Ports: { "18080/tcp": [{ HostIp: "127.0.0.1", HostPort: String(port) }] } },
    Mounts: [{ Type: "bind", Source: mounts ?? env.COPILOT_AUTH_FILE, Destination: "/run/secrets/copilot-auth.json" }],
  }]))
  await writeFile(join(fixtures.directory, "docker"), `#!/bin/bash
printf '%s|%s|%s|%s\\n' "$("$TEST_REAL_NODE" -p 'process.cwd()')" "$COPILOT_AUTH_FILE" "\${COMPOSE_PROJECT_NAME-}" "$*" >> "$TEST_DOCKER_CALLS"
case "$1 $2" in
  "compose ps") printf '%s\\n' "$TEST_DOCKER_PS" ;;
  "inspect fixture-container") cat "$TEST_DOCKER_INSPECT" ;;
  "compose restart")
    if [[ "$TEST_DOCKER_RESTART" == ok ]]; then : > "$TEST_RESTARTED"; exit 0; fi
    if [[ "$TEST_DOCKER_RESTART" == late ]]; then : > "$TEST_RESTARTED"; exit 1; fi
    if [[ "$TEST_DOCKER_RESTART" == stale ]]; then exit 0; fi
    if [[ "$TEST_DOCKER_RESTART" == unproven ]]; then : > "$TEST_UNPROVEN"; exit 0; fi
    if [[ "$TEST_DOCKER_RESTART" == unproven-fail ]]; then : > "$TEST_UNPROVEN"; exit 1; fi
    if [[ "$TEST_DOCKER_RESTART" == gone ]]; then "$TEST_REAL_NODE" -e 'fetch(process.argv[1]).catch(() => {})' "$TEST_STOP_URL"; fi
    exit 1 ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 })
  // `prepare` can return false to skip the launch, when the setup it needs isn't possible here.
  if (await prepare?.(env) === false) return null
  const result = await launch(t, env)
  const calls = existsSync(env.TEST_DOCKER_CALLS) ? (await readFile(env.TEST_DOCKER_CALLS, "utf8")).trim().split("\n") : []
  // Compose finds this project from the checkout's folder, with the launcher's credential paths and project name.
  const ran = (args) => calls.includes(`${resolve(root)}|${env.COPILOT_AUTH_FILE}|${env.COMPOSE_PROJECT_NAME ?? ""}|${args}`)
  assert.equal(calls.some((call) => /^(?:compose )?(?:up|down|stop|rm|kill)\b/.test(call.split("|").pop())), false, calls.join("\n"))
  return { result, calls, ran, port, env }
}

test("launcher reuses a proxy that proves it reads the current sign-in without asking Docker", options, async (t) => {
  const { result, calls } = await reuseProvingProxy(t, { reads: "current" })
  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(calls, [])
  assert.doesNotMatch(result.stdout, /doesn't read the sign-in/)
})

for (const github_host of ["github.com", "company.ghe.com"]) {
  test(`launcher requires proof of ${github_host} even when an older proxy reads the same file`, options, async (t) => {
    const { result, env } = await reuseProvingProxy(t, {
      reads: "current", legacy: true,
      prepare: github_host === "github.com" ? undefined
        : (env) => savePrivateJson(env.COPILOT_AUTH_FILE, { access_token: "fixture", github_host }),
    })
    assert.equal(result.code, 1)
    assert.match(result.stderr, /host.*restart/i)
    assert.equal(existsSync(env.TEST_CLIENT_RESULT), false)
  })
}

test("launcher stops when it cannot read the selected sign-in to check its host", {
  ...options, skip: process.getuid?.() === 0 ? "root can read any file" : options.skip,
}, async (t) => {
  const outcome = await reuseProvingProxy(t, {
    reads: "old",
    prepare: async (env) => {
      if (process.platform === "win32") {
        const icacls = join(process.env.SystemRoot || "C:\\Windows", "System32", "icacls.exe")
        assert.equal(spawnSync(icacls, [env.COPILOT_AUTH_FILE, "/deny", "*S-1-1-0:(RD)"], { windowsHide: true }).status, 0)
      } else {
        await chmod(env.COPILOT_AUTH_FILE, 0)
      }
      // An administrator's processes started from Git Bash, as on CI's Windows
      // runners, hold the backup privilege, with which Node reads through the rule.
      return spawnSync(bash, ["-c", 'exec "$TEST_REAL_NODE" -e "require(\'node:fs\').readFileSync(process.argv[1])" "$COPILOT_AUTH_FILE"'],
        { env, stdio: "ignore", windowsHide: true }).status !== 0
    },
  })
  if (!outcome) { t.skip("this account's processes can read a file it denies itself"); return }
  const { result, calls, env } = outcome
  assert.equal(result.code, 1, result.stderr)
  assert.deepEqual(calls, [])
  assert.match(result.stderr, /cannot read.*COPILOT_AUTH_FILE/i)
  assert.equal(existsSync(env.TEST_CLIENT_RESULT), false)
})

// A restart that reports a failure may still have given the proxy the current sign-in.
for (const restart of ["ok", "late"]) {
  test(`launcher restarts this project's Docker proxy that still reads an old sign-in, then reuses it${restart === "late" ? ", also when the restart reports a failure" : ""}`, options, async (t) => {
    const { result, ran, port, env } = await reuseProvingProxy(t, { reads: "old", restart })
    assert.equal(result.code, 0, result.stderr)
    assert.ok(ran("compose ps -q proxy") && ran("compose restart proxy"), result.stderr)
    assert.match(result.stdout, new RegExp(`^The proxy on port ${port} doesn't read the sign-in in .+; checking whether it is this project's Docker container\\.\\.\\.\\n` +
      "It is, and it still reads the auth file from before a new sign-in replaced it; restarting it\\.\\.\\.\\n✓ The Docker proxy reads the current sign-in\\n✓ Reusing compatible proxy", "m"))
    assert.equal(JSON.parse(await readFile(env.TEST_CLIENT_RESULT, "utf8")).keyAccepted, true)
  })
}

// Claude Code would otherwise use another account than the one signed in here.
test("launcher stops, without starting Claude Code, when a proxy that isn't this project's container reads another sign-in", options, async (t) => {
  const { result, ran, port, env } = await reuseProvingProxy(t, { reads: "old", container: false })
  assert.equal(result.code, 1)
  assert.ok(ran("compose ps -q proxy"), result.stderr)
  assert.equal(ran("compose restart proxy"), false)
  assert.match(result.stderr, new RegExp(`^✗ The proxy on port ${port} reads another sign-in, and it isn't this project's Docker container, so the launcher leaves it as it is\\.\\n` +
    " {2}Restart or recreate that proxy with COPILOT_AUTH_FILE set to .+, or set COPILOT_AUTH_FILE to the file it reads; then run the launcher again\\.$", "m"))
  assert.equal(existsSync(env.TEST_CLIENT_RESULT), false)
})

// A second proxy in Docker has a Compose project of its own, which the
// command to recreate it must name: under the first one's, it would replace the first proxy.
test("launcher stops when this project's container mounts another auth file, and says how to recreate it", options, async (t) => {
  const other = join(tmpdir(), "another account's auth.json")
  const { result, ran, env } = await reuseProvingProxy(t, {
    reads: "old", mounts: other, prepare: (env) => { env.COMPOSE_PROJECT_NAME = "claude-copilot-work" },
  })
  assert.equal(result.code, 1)
  assert.ok(ran("compose ps -q proxy"), result.stderr)
  assert.equal(ran("compose restart proxy"), false)
  assert.ok(result.stderr.includes(`✗ This project's Docker proxy reads ${other}, so restarting it wouldn't help.\n` +
    "  Run the launcher again with COPILOT_AUTH_FILE set to that file, or recreate the proxy with "), result.stderr)
  assert.match(result.stderr, /^ {15}COMPOSE_PROJECT_NAME=claude-copilot-work \\\n {15}docker compose -f \S*docker-compose\.yml up -d --build --force-recreate --no-deps proxy$/m)
  assert.equal(existsSync(env.TEST_CLIENT_RESULT), false)
})

for (const [restart, stale] of [
  ["fail", "The Docker proxy could not be restarted, so it still reads the auth file from before a new sign-in replaced it\\."],
  ["stale", "After its restart, the Docker proxy still doesn't read the sign-in in .+\\. See: docker compose logs proxy, in .+"],
]) {
  test(`launcher stops when this project's Docker proxy ${restart === "fail" ? "can't be restarted" : "is restarted"} and still reads the old sign-in`, options, async (t) => {
    const { result, ran, env } = await reuseProvingProxy(t, { reads: "old", restart })
    assert.equal(result.code, 1)
    assert.ok(ran("compose restart proxy"))
    assert.match(result.stderr, new RegExp(`^✗ ${stale}\\n {2}Recreate it, then run the launcher again:\\n {4}Docker: `, "m"))
    assert.match(result.stderr, /docker compose -f \S*docker-compose\.yml up -d --build --force-recreate --no-deps proxy/)
    assert.equal(existsSync(env.TEST_CLIENT_RESULT), false)
  })
}

// Once the proxy proved another sign-in, a proxy that proves none may still read the other.
for (const restart of ["unproven", "unproven-fail"]) {
  test(`launcher stops when this project's Docker proxy proved another sign-in and proves none after ${restart === "unproven" ? "its restart" : "a failed restart"}`, options, async (t) => {
    const { result, ran, env } = await reuseProvingProxy(t, { reads: "old", restart })
    assert.equal(result.code, 1)
    assert.ok(ran("compose restart proxy"))
    assert.match(result.stderr, /^✗ The launcher can't confirm that the Docker proxy now reads the sign-in in .+: it can't read that file, or the proxy doesn't say which sign-in it reads\.\n {2}Check that you can read that file, or recreate the proxy, then run the launcher again:\n {4}Docker: /m)
    assert.doesNotMatch(result.stdout, /✓ The Docker proxy reads the current sign-in/)
    assert.equal(existsSync(env.TEST_CLIENT_RESULT), false)
  })
}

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

// The proxy that answers once a start is ready can read another sign-in, such
// as one that took the port first. Here docker compose up starts the real proxy,
// with the launcher's key, but reading another sign-in.
test("launcher stops, without starting Claude Code, when the proxy it starts via Docker proves another sign-in", options, async (t) => {
  const port = await availablePort()
  const { env, directory } = await setup(t, port)
  env.TEST_PROXY_AUTH_FILE = join(directory, "another-auth.json")
  await savePrivateJson(env.TEST_PROXY_AUTH_FILE, { access_token: "another-fixture-token" })
  env.TEST_PROXY_SCRIPT = join(root, "scripts", "proxy.mjs")
  await writeFile(join(directory, "docker"), `#!/bin/bash
if [[ "$1" == info || ( "$1" == compose && "$2" == version ) ]]; then exit 0; fi
if [[ "$1" == compose && "$2" == up ]]; then
  "$TEST_REAL_NODE" --import "$TEST_PROXY_HOOK" "$TEST_PROXY_SCRIPT" < /dev/null > /dev/null 2>&1 &
  exit 0
fi
exit 1
`, { mode: 0o755 })
  const result = await launch(t, env)
  assert.equal(result.code, 1)
  assert.match(result.stderr, new RegExp(`^✗ The proxy on port ${port} reads another sign-in, and it isn't this project's Docker container`, "m"))
  assert.equal(existsSync(env.TEST_CLIENT_RESULT), false)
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
    assert.match(result.stderr, /^Warning: rewrote .+ so that only you can access it/m)
  } else {
    assert.equal(access, "600")
    assert.match(result.stderr, /^Warning: restricted .+ to owner-only access/m)
  }
})
