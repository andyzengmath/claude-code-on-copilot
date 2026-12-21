// The package version, and a build ID that tells builds of one version apart,
// such as two commits of main: a short hash of the proxy's scripts. The
// launcher compares build IDs to find a reused proxy that runs other code.
import { createHash } from "node:crypto"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

function packageVersion() {
  try {
    const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
    if (typeof version === "string" && /^[0-9A-Za-z.+-]{1,64}$/.test(version)) return version
  } catch {
    // A Docker image built without package.json still runs.
  }
  return "unknown"
}

// A clone, the npm package and the Docker image hold the same runtime scripts:
// tests are left out, and Windows line endings don't count. Other entries,
// such as an editor's lock file ".#proxy.mjs", are skipped, and a scripts
// directory that cannot be read gives "unknown" rather than a failed start.
// The hash is taken at startup, because npx replaces a running proxy's files
// when it installs a newer version in the same place.
function scriptsHash() {
  try {
    const directory = fileURLToPath(new URL("./", import.meta.url))
    const names = readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isFile() && /^[A-Za-z0-9][\w.-]*\.mjs$/.test(entry.name) && !entry.name.startsWith("test-"))
      .map((entry) => entry.name).sort()
    const hash = createHash("sha256")
    for (const name of names) hash.update(`${name}\0${readFileSync(join(directory, name), "utf8").replaceAll("\r\n", "\n")}\0`)
    return hash.digest("hex").slice(0, 12)
  } catch {
    return "unknown"
  }
}

export const VERSION = packageVersion()
export const BUILD = scriptsHash()
export const USER_AGENT = `claude-code-copilot-provider/${VERSION}`
