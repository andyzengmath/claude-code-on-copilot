// The package version from package.json, for the package command, which
// needs it without the build ID that version.mjs computes by hashing every
// script. Undefined if package.json can't be read or names no plain version.
import { readFileSync } from "node:fs"

export function packageVersion() {
  try {
    const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
    if (typeof version === "string" && /^[0-9A-Za-z.+-]{1,64}$/.test(version)) return version
  } catch {
    // Deliberately empty: a Docker image built without package.json still runs.
  }
  return undefined
}
