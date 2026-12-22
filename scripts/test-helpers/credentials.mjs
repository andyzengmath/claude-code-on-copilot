import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { execFile } from "node:child_process"
import { promisify } from "node:util"

export const execFileAsync = promisify(execFile)
export const credentialsUrl = new URL("../credentials.mjs", import.meta.url)
// All values below are fixtures, never credentials from the user's environment.
export const TOKEN = "test-only-oauth-fixture"
export const OTHER_TOKEN = "test-only-replacement-fixture"

export async function credentials() {
  assert.ok(existsSync(credentialsUrl), "the shared credentials module must exist")
  return import(credentialsUrl.href)
}

export async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "copilot-auth-test-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return { dir, filePath: join(dir, "auth fixture & private.json") }
}
