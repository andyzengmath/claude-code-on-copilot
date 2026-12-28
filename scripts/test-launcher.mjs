// Launcher tests of the local key and of reusing a running proxy; the others are in test-launcher-docker.mjs and test-launcher-node.mjs.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHmac, randomUUID } from "node:crypto"
import { once } from "node:events"
import { existsSync } from "node:fs"
import { readFile, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { join } from "node:path"
import test from "node:test"
import { savePrivateJson } from "./credentials.mjs"
import { fixture } from "./test-helpers/gateway.mjs"
import { availablePort, bash, launch, options, setup } from "./test-helpers/launcher.mjs"

test("launcher refuses a healthy service whose API key differs from its configured key", options, async (t) => {
  const f = await fixture(t, () => assert.fail("no upstream calls expected"))
  const { env } = await setup(t, f.server.address().port, "a-different-fixture-key")
  const result = await launch(t, env)
  assert.notEqual(result.code, 0)
  assert.equal(existsSync(env.TEST_CLIENT_RESULT), false)
  assert.equal((await fetch(`${f.base}/health`)).status, 200)
})

for (const [name, upstream] of [
  ["enterprise", { githubHost: "company.ghe.com" }],
  ["custom", { upstreamBaseUrl: "https://fixture.invalid" }],
]) {
  test(`a personal sign-in cannot reuse the ${name} upstream with an injected token`, options, async (t) => {
    const f = await fixture(t, () => assert.fail("no upstream calls expected"), upstream)
    const { env } = await setup(t, f.server.address().port, f.key)
    const result = await launch(t, env)
    assert.equal(result.code, 1)
    assert.match(result.stderr, /host.*restart/i)
    assert.equal(existsSync(env.TEST_CLIENT_RESULT), false)
  })
}

test("launcher gives sign-in recovery steps instead of blaming the listener for malformed host metadata", options, async (t) => {
  const f = await fixture(t, () => assert.fail("no upstream calls expected"))
  const { env } = await setup(t, f.server.address().port, f.key)
  await savePrivateJson(env.COPILOT_AUTH_FILE, { access_token: "fixture", github_host: "invalid.test" })
  const result = await launch(t, env)
  assert.equal(result.code, 1)
  assert.match(result.stderr, /COPILOT_GH_HOST.*--switch/)
  assert.equal(existsSync(env.TEST_CLIENT_RESULT), false)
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

for (const explicit of [undefined, "0"]) {
  test(`configured gateway review ${explicit ? "respects an explicit client opt-out" : "requests server review by default"}`, options, async (t) => {
    const config = { safeguardsModel: explicit ? "" : "gpt-6-luna" }
    const f = await fixture(t, () => assert.fail("no upstream calls expected"), { config })
    const { env } = await setup(t, f.server.address().port, f.key)
    env.COPILOT_SAFEGUARDS_MODEL = "gpt-6-luna"
    if (explicit === undefined) delete env.CLAUDE_CODE_AUTO_MODE_SERVER
    else env.CLAUDE_CODE_AUTO_MODE_SERVER = explicit
    const result = await launch(t, env)
    assert.equal(result.code, 0, result.stderr)
    assert.equal(JSON.parse(await readFile(env.TEST_CLIENT_RESULT, "utf8")).autoModeServer, explicit ?? "1")
  })
}

for (const safeguardsModel of ["", "another-model"]) {
  test(`launcher refuses a requested reviewer when the proxy has ${safeguardsModel || "no reviewer"}`, options, async (t) => {
    const f = await fixture(t, () => assert.fail("no upstream calls expected"), { config: { safeguardsModel } })
    const { env } = await setup(t, f.server.address().port, f.key)
    env.COPILOT_SAFEGUARDS_MODEL = "gpt-6-luna"
    delete env.CLAUDE_CODE_AUTO_MODE_SERVER
    const result = await launch(t, env)
    assert.equal(result.code, 1)
    assert.match(result.stderr, /restart.*COPILOT_SAFEGUARDS_MODEL/i)
    assert.equal(existsSync(env.TEST_CLIENT_RESULT), false)
    assert.equal((await fetch(`${f.base}/health`)).status, 200)
  })
}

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
        host_proof: createHmac("sha256", key).update(`claude-code-copilot host ${nonce} github.com`).digest("hex"),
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
      host_proof: createHmac("sha256", key).update(`claude-code-copilot host ${nonce} github.com`).digest("hex"),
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

test("launcher rejects a malformed token before reusing a proxy with the right host", options, async (t) => {
  const f = await fixture(t, () => assert.fail("no upstream calls expected"))
  const { env } = await setup(t, f.server.address().port, f.key)
  await savePrivateJson(env.COPILOT_AUTH_FILE, { access_token: " padded fixture token " })
  const result = await launch(t, env)
  assert.equal(result.code, 1, result.stderr)
  assert.match(result.stderr, /COPILOT_GH_HOST.*--switch/)
  assert.equal(existsSync(env.TEST_CLIENT_RESULT), false)
})
