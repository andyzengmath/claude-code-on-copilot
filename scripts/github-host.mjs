export function normalizeGitHubHost(value = "github.com") {
  const match = typeof value === "string" &&
    /^(?:https:\/\/)?(github\.com|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ghe\.com)\/?$/i.exec(value)
  if (!match) throw new Error("GitHub host must be github.com or a SUBDOMAIN.ghe.com HTTPS host, without credentials, port, path, query or fragment.")
  return match[1].toLowerCase()
}

export function githubEndpoints(host) {
  host = normalizeGitHubHost(host)
  return {
    host,
    oauth: `https://${host}`,
    api: host === "github.com" ? "https://api.github.com" : `https://api.${host}`,
    copilot: host === "github.com" ? "https://api.githubcopilot.com" : `https://copilot-api.${host}`,
  }
}
