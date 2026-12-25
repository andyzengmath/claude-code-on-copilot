<p align="center">
  <img src="docs/images/hero.svg" width="100%" alt="Claude Code on Copilot. Run Claude Code on the GitHub Copilot plan you already have: on your machine, Claude Code sends its requests to a local proxy at 127.0.0.1:18080, which forwards them to GitHub Copilot and streams the replies back.">
</p>

<p align="center">
  <a href="https://github.com/andyzengmath/claude-code-on-copilot/actions/workflows/test.yml"><img alt="Tests" src="https://github.com/andyzengmath/claude-code-on-copilot/actions/workflows/test.yml/badge.svg?branch=main"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue"></a>
  <a href="https://nodejs.org/"><img alt="Node.js 22 or later" src="https://img.shields.io/badge/node-%E2%89%A5%2022-5FA04E?logo=nodedotjs&amp;logoColor=white"></a>
  <img alt="Zero dependencies" src="https://img.shields.io/badge/dependencies-0-brightgreen">
  <img alt="Runs on macOS, Linux and Windows" src="https://img.shields.io/badge/platform-macOS%20%7C%20Linux%20%7C%20Windows-lightgrey">
</p>

**Use Claude Code with your GitHub Copilot subscription.** This small proxy runs on your machine and sends Claude Code's requests to Copilot's own Anthropic-compatible endpoint, so thinking, tool use, prompt caching, the 1M-token context and WebSearch all work. You don't need an Anthropic API key.

> [!IMPORTANT]
> Requests use your Copilot plan: its model access, quotas, premium-request allowances and billing apply, as do [GitHub's terms](NOTICE.md#github-copilot-use). This is not full Anthropic API parity: supported models and features depend on your Copilot account and on what Copilot's endpoints support.

## Highlights

- **Native, not translated.** Requests reach Copilot's `/v1/messages` endpoint in Claude's own format. The proxy changes only the few fields Copilot would reject.
- **The full context window.** Opus 5.6, Sonnet 5.6, Opus 5.5, Sonnet 5.5, Sonnet 5 and Haiku 5.5 get 1M tokens, the limit Copilot enforces for the 5.5 models and Sonnet 5. Token counts come from Copilot, so `/context` is exact.
- **WebSearch that works.** Copilot rejects Claude's built-in search tool, so the proxy answers it, by default with one hosted search on GPT-6 Luna in about 3–10 seconds.
- **Safe by default.** The proxy listens only on loopback and requires a random local API key, and the launcher never sends that key to a process that can't prove it holds it.
- **Nothing to install.** Run it with `npx`, or from a clone without `npm install`: it uses only Node.js built-ins. Over 430 tests run on Linux and Windows with Node.js 22, 24 and 26, and on macOS with Node.js 22.
- **Runs where you work.** macOS, Linux and Windows, with Node.js or Docker. Desktop apps that start Claude Code, such as Orca, and Claude Desktop through CC Switch can use it too.
- **Your Claude Desktop Code history, in both modes.** Claude Desktop keeps a separate session list for its subscription and Gateway modes, so switching to the proxy normally leaves you with an empty list. On macOS, an optional [synchronizer](#share-local-code-history-between-modes-macos) keeps both lists in step every five seconds, with subsessions, forks and Git/PR badges, so you can switch to Copilot and pick up where you left off. copilot-api and similar proxies don't sync Desktop history.
- **No slowdown.** Long Opus 5.5 replies stream at about 115 tokens per second, the same rate as in Copilot CLI.

## How it works

<p align="center">
  <img src="docs/images/how-it-works.svg" width="100%" alt="Request flow. On your machine, Claude Code sends ordinary Anthropic API requests, with ANTHROPIC_BASE_URL set to 127.0.0.1:18080 and the local API key, to the local proxy. The proxy checks the key, finds the model in your Copilot catalog (claude-opus-5-5 becomes claude-opus-5.5), fits the request to the model, answers WebSearch itself, and streams the reply back with usage and errors unchanged. It calls GitHub Copilot at api.githubcopilot.com with your sign-in.">
</p>

Claude Code reaches the proxy through two settings, `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN`. The proxy checks the local key, finds the requested model in your live Copilot catalog, and calls Copilot with the GitHub sign-in from `scripts/auth.mjs`. Replies stream back unchanged, token usage included. The proxy never swaps in a different model or version.

## Quick start

You need:

- a GitHub account with Copilot access to the requested model; organization policy may restrict access;
- [Node.js](https://nodejs.org/) 22 or later, also with Docker, because signing in and creating the local key run on your machine;
- [Claude Code](https://code.claude.com/docs/en/setup);
- [Git](https://git-scm.com/downloads): until the package is on npm, `npx` gets it from GitHub with Git. Without Git, [download the code as a ZIP file](https://github.com/andyzengmath/claude-code-on-copilot/archive/refs/tags/v1.1.2.zip), extract it, and run the commands for a clone from that folder;
- Bash for the launcher: on macOS and Linux, or Git for Windows, whose Bash the `npx` launcher also finds from PowerShell. Without it, follow [Windows (PowerShell)](#windows-powershell) instead;
- optionally, [Docker](https://www.docker.com/) with the `docker compose` plugin.

Sign in to GitHub once, with a device code. Then `launch` starts Claude Code, and the proxy first if it isn't running:

```bash
npx github:andyzengmath/claude-code-on-copilot#v1.1.2 auth
npx github:andyzengmath/claude-code-on-copilot#v1.1.2 launch
```

Arguments after `launch` go to Claude Code, and `--help` lists the other commands. These commands install the release that `#v1.1.2` names, from GitHub; the package isn't on npm yet. Once it is published, `npx claude-code-on-copilot` will install the latest release instead. In zsh with `EXTENDED_GLOB` set, quote the package, as in `npx 'github:andyzengmath/claude-code-on-copilot#v1.1.2' auth`. From a clone, the same two steps are:

```bash
git clone https://github.com/andyzengmath/claude-code-on-copilot.git
cd claude-code-on-copilot
node scripts/auth.mjs
./scripts/launch.sh
```

<p align="center">
  <img src="docs/images/terminal.svg" width="100%" alt="Terminal output. node scripts/auth.mjs asks you to open https://github.com/login/device and enter a device code, then saves the token, confirms the GitHub account and reports that the Copilot model catalog is accessible. ./scripts/launch.sh starts the proxy with Node.js, notes that it stays available for other sessions, and starts Claude Code via Copilot.">
</p>

`scripts/auth.mjs`, or `npx github:andyzengmath/claude-code-on-copilot#v1.1.2 auth`, guides you through GitHub's device-code flow and stores the OAuth token privately at `~/.claude-copilot-auth.json`, or at `COPILOT_AUTH_FILE` if set. GitHub's authorization page names **OpenCode**: this project has no OAuth app of its own and signs in through OpenCode's public app.

<details>
<summary>Why GitHub shows OpenCode, and how to revoke access</summary>

The sign-in uses the device flow of [OpenCode](https://github.com/anomalyco/opencode)'s public OAuth app (client ID `Ov23li8tweQw6odWQebz`), with the `read:user` scope, and the proxy's requests to Copilot identify as VS Code Chat; `COPILOT_EDITOR_VERSION` and `COPILOT_INTEGRATION_ID` change that. So GitHub lists OpenCode among your authorized apps, and an organization's or enterprise's decision to approve, restrict or block OpenCode applies to this proxy too. OpenCode's developers control the app: if they disable it, signing in stops working.

To revoke access, open GitHub's **Settings > Applications > Authorized OAuth Apps**, choose **OpenCode** ([direct link](https://github.com/settings/connections/applications/Ov23li8tweQw6odWQebz)) and click **Revoke**, then delete the auth file. Revoking also signs out OpenCode itself if you use it with the same GitHub account.

To sign in through an OAuth app that you or your organization registered instead, enable device flow in the app's settings and set `COPILOT_OAUTH_CLIENT_ID` to its client ID when you sign in. The auth file records which app issued the sign-in. When that isn't the configured app, which is OpenCode's while the variable is unset, signing in asks you to authorize the configured app and replaces the saved sign-in only after you do; the proxy uses whichever sign-in is saved. To go back, unset `COPILOT_OAUTH_CLIENT_ID` and sign in again. Copilot doesn't necessarily accept tokens from every app; if it doesn't, the sign-in reports `Copilot not ready`.

</details>

The launcher creates a persistent local API key on first use. It reuses a running proxy only if that proxy proves it holds the same key. The proof is an HMAC of a fresh nonce, so the launcher never sends its key to a listener that doesn't already hold it. Otherwise it starts a proxy, trying Docker before Node, waits up to 30 seconds for it to be ready, and cleans up its Node child if startup fails. It never stops an existing proxy, except that it restarts this project's Docker container when that proxy proves that it still reads the auth file from before a new sign-in replaced it. When the proxy on the port proves that it reads another sign-in and such a restart can't fix that, the launcher stops with the steps to fix it, rather than start Claude Code with another account. Claude Code then starts with the key in `ANTHROPIC_AUTH_TOKEN` and with `ANTHROPIC_API_KEY` removed from its environment. Under `npx`, the package command keeps every `node_modules/.bin` folder, including any you added to your `PATH` yourself, and every empty or relative entry off the `PATH` of the programs it starts, such as the launcher, Claude Code and Docker, so a project can't put its own `bash`, `claude`, `node` or `docker` in their place; `launch` and `history-sync` won't run from a folder whose path contains the character that separates `PATH` entries, `:`, or `;` on Windows. It can't do that for the `node` that runs the package command itself: npx starts it with the first `node` on the `PATH` it builds, which puts the project's `node_modules/.bin`, and each parent folder's, ahead of yours, and on Windows `cmd.exe` also looks in the current folder first. So in a folder you don't trust, run a clone's `scripts/launch.sh` from Bash (Git Bash on Windows), or install the package with `npm install -g github:andyzengmath/claude-code-on-copilot#v1.1.2` and run `claude-code-on-copilot launch` from PowerShell or a POSIX shell, not from `cmd.exe`. A Node proxy the launcher started stays available when Claude Code exits, and on macOS and Linux also when you close the terminal it was started from, so other sessions aren't interrupted; it writes its log to a file whose path the launcher prints (see [Troubleshooting](#troubleshooting)), and you stop it with the `kill` command the launcher prints, or on Windows from PowerShell with the `Stop-Process` command it prints too. A proxy the launcher reuses keeps the code and settings it started with; if it runs a different build, for example after an update, the launcher warns and prints how to restart it, as described under [Updating](#updating). Export configuration variables before launching: the launcher doesn't read `.env`.

### Enterprise Managed Users and Microsoft Entra ID

Enterprise Managed User (EMU) accounts, whose usernames end with an underscore and the enterprise's short code (for example, `octocat_example`), use the same device code sign-in:

1. Run `npx github:andyzengmath/claude-code-on-copilot#v1.1.2 auth`, or `node scripts/auth.mjs` from a clone, and open the displayed URL.
2. If GitHub asks you to sign in, enter the managed username and choose **Sign in with your identity provider** ([GitHub documentation](https://docs.github.com/enterprise-cloud@latest/authentication/authenticating-with-single-sign-on/authenticating-with-a-managed-user-account)). Your identity provider, such as Microsoft Entra ID, completes the sign-in.
3. Enter the code and authorize **OpenCode**, whose public OAuth app the sign-in uses (see [Quick start](#quick-start)). If your enterprise or organization restricts OAuth apps, its policy for OpenCode applies, and an owner may need to approve the app. The sign-in then checks that the account can reach Copilot. A managed account gets Copilot only through a Copilot Business or Copilot Enterprise seat from its enterprise; without one, the sign-in reports `Copilot not ready` and the reason.

If your organization requires a registered device, Microsoft Entra ID may show a device registration or enrollment page instead of signing you in. Sign in from a normal browser window on a registered device; private or incognito windows usually can't pass the device check. If that browser is already signed in to GitHub with another account, sign out of GitHub or use another browser profile first.

To switch to another account later, or to keep a managed account next to a personal one, see [Switching accounts](#switching-accounts).

These steps cover managed users on GitHub.com. For accounts that sign in at `SUBDOMAIN.ghe.com`, see [Enterprise accounts](#enterprise-accounts).

GitHub Copilot CLI and VS Code can also sign in with Microsoft Entra ID directly ([changelog](https://blog.github.com/changelog/2026-11-17-github-copilot-cli-adds-microsoft-entra-sign-in-as-a-preview/)). That sign-in uses [Enterprise-Managed Authorization](https://docs.github.com/enterprise-cloud@latest/admin/managing-iam/configuring-authentication-for-enterprise-managed-users/about-enterprise-managed-authorization), which GitHub currently limits to those apps, so the proxy can't reuse it. Copilot CLI's Microsoft 365 Copilot license option sends requests to Microsoft 365 instead of GitHub Copilot and isn't supported by the proxy.

### Enterprise accounts

For GitHub Enterprise Cloud accounts hosted at `SUBDOMAIN.ghe.com`, install a recent [GitHub CLI](https://cli.github.com/) (`gh`) supporting `gh auth status --active --json hosts`, and set `COPILOT_GITHUB_HOST` for both authentication and the proxy. It must be installed on an absolute `PATH` entry outside the working directory and `node_modules/.bin`; the proxy resolves its absolute executable path rather than allowing a project-local `gh` to run. From an updated clone, on Windows:

```powershell
$env:COPILOT_GITHUB_HOST = "microsoft.ghe.com"
node scripts\auth.mjs
node scripts\proxy.mjs
```

On macOS or Linux:

```bash
export COPILOT_GITHUB_HOST="YOURSUBDOMAIN.ghe.com"
node scripts/auth.mjs
node scripts/proxy.mjs
```

Authentication uses GitHub CLI's enterprise device sign-in, not OpenCode's GitHub.com OAuth app. It keeps the enterprise credentials in GitHub CLI's credential store, separate from `COPILOT_AUTH_FILE`. Enterprise commands ignore inherited `GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN`, and `GITHUB_ENTERPRISE_TOKEN`, so they use the stored account rather than a shell's token override. The proxy checks and refreshes them through `gh` at most once a minute, coalescing concurrent checks and caching failed checks for one minute, and sends catalog, inference, and hosted-search requests to `https://copilot-api.YOURSUBDOMAIN.ghe.com`. A caller stops waiting after 30 seconds, but `gh` can finish an in-progress credential rotation; later callers share that operation rather than starting competing refreshes. A failed credential check does not fall back to your GitHub.com account. The host must be `github.com` or a single-label `*.ghe.com` hostname, without a scheme, port, or path; GitHub Enterprise Server is not supported.

If a credential refresh remains unfinished after 30 seconds, new requests fail immediately with a message to wait for `gh` to finish; they do not add more waiters or start competing refreshes. The proxy resumes using the result once it finishes. A standalone authentication or startup command may remain alive until its `gh` child finishes, even after reporting a timeout, because killing credential rotation can lose the sign-in. If it stays stalled, check the GitHub CLI process before restarting the proxy; do not repeatedly start authentication while a refresh is running.

**Use direct Node mode.** Docker and the Docker-first `launch` command do not support enterprise credentials; `launch` refuses an enterprise host before reusing any proxy. The package command without a subcommand also supports direct enterprise mode. Start Claude Code separately as under [Windows (PowerShell)](#windows-powershell) or [Run the proxy yourself](#run-the-proxy-yourself), or configure [Orca](#desktop-apps-such-as-orca). Its local URL and key do not change. The host variable belongs to the proxy, not to Claude Code or Orca.

Enterprise routing does not disable third-party provider search. Set `WEB_SEARCH_THIRD_PARTY=0` before starting the proxy when enterprise policy requires GitHub-only provider search; this limits provider fallback, not Copilot's hosted search.

To change the enterprise account, stop the proxy, run `node scripts/auth.mjs --switch` with the same host set, and restart it: a running proxy can retain its previous account for up to a minute. To change hosts, stop your proxy and restart it with the new `COPILOT_GITHUB_HOST`; unsetting it restores the default GitHub.com backend and its saved auth file. Export the host before **every** enterprise startup; without it, the proxy selects GitHub.com. Enterprise health proofs bind the selected host into the HMAC (`claude-code-copilot health <nonce> <host>`), so even older GitHub.com launchers refuse to reuse an enterprise proxy with the same local key. The nonce response also identifies that host as `github_host`.

### Switching accounts

The sign-in keeps a saved account that still works instead of asking again. To replace it with another account, add `--switch`: `npx github:andyzengmath/claude-code-on-copilot#v1.1.2 auth --switch`, or `node scripts/auth.mjs --switch` from a clone. The saved file is replaced only once the new sign-in succeeds.

A Node proxy uses the new sign-in from its next request. A proxy in Docker can keep seeing the old file until its container restarts, because Compose mounts the file by itself. The `launch` command asks the proxy which sign-in it reads, and restarts this project's container when it reads an old one, so run it again. If the proxy reads another file, or still the old one after that restart, `launch` stops with the steps to fix it rather than start Claude Code with the other account. Without the launcher, run `docker compose restart proxy` from the checkout, with `COPILOT_AUTH_FILE` and `COPILOT_PROXY_KEY_FILE` exported as under [Docker](#docker).

To keep a managed account next to a personal one, give it its own file: set `COPILOT_AUTH_FILE` to a new path, such as `~/.claude-copilot-auth-work.json`, for both the sign-in and the proxy. A running proxy keeps reading the `COPILOT_AUTH_FILE` path it started with, so the launcher stops when the proxy on its port reads another file. To switch, restart the proxy with the other file, or run a second proxy with its own `COPILOT_PROXY_PORT` and `COPILOT_PROXY_KEY_FILE`, such as `~/.claude-copilot-proxy-key-work.json`, and launch with both. With a key of its own, one proxy per key, as [Security and privacy](#security-and-privacy) advises, a client set up for one proxy is refused by the other rather than using its account. With Docker, also give the second proxy a Compose project of its own, by setting `COMPOSE_PROJECT_NAME`, such as `claude-copilot-work`, wherever you set its port and key file: in the same project, Compose would recreate the first proxy's container with the second's settings, which stops the first. Switching between saved files doesn't require signing in again.

### Run the proxy yourself

Start the proxy:

```bash
node scripts/proxy.mjs
```

In another terminal, from the same checkout and using the same credential-path environment:

```bash
export ANTHROPIC_BASE_URL="http://127.0.0.1:${COPILOT_PROXY_PORT:-18080}"
export ANTHROPIC_AUTH_TOKEN="$(node scripts/proxy.mjs --print-api-key)"
unset ANTHROPIC_API_KEY
claude
```

`--print-api-key` explicitly writes only the key to stdout; capture it rather than displaying it. It works without a GitHub auth file and never contacts GitHub. Normal startup does not print the key. Keep both credentials files private and out of version control. Without a clone, use `npx --yes github:andyzengmath/claude-code-on-copilot#v1.1.2` in place of `node scripts/proxy.mjs` in both commands. `--yes` matters where the key is captured: whenever npx has to install the package, it first asks for confirmation on standard output, where the capture would hide the question and then store it with the key.

> [!TIP]
> Give Claude Code the key as `ANTHROPIC_AUTH_TOKEN`, as the launcher does, and leave `ANTHROPIC_API_KEY` unset. Interactive Claude Code uses `ANTHROPIC_API_KEY` only after asking "Do you want to use this API key?", where the default answer is No, and it remembers the answer. `ANTHROPIC_AUTH_TOKEN` needs no confirmation, takes precedence over a claude.ai login, and is sent as `Authorization: Bearer`, which the proxy accepts. With both variables set, Claude Code can still ask about the API key. Set the token only together with `ANTHROPIC_BASE_URL`: without the base URL, Claude Code sends it to Anthropic.

### Windows (PowerShell)

Use Node.js 22+ and the actual `scripts\proxy.mjs` entry point. Without a clone, use `npx github:andyzengmath/claude-code-on-copilot#v1.1.2 auth` and `npx --yes github:andyzengmath/claude-code-on-copilot#v1.1.2` in place of `node scripts\auth.mjs` and `node scripts\proxy.mjs`, here and below; `--yes` keeps npx's installation question out of the captured key. With Git for Windows installed, `npx github:andyzengmath/claude-code-on-copilot#v1.1.2 launch` also works from PowerShell, in place of these steps.

```powershell
# First terminal: authenticate and start the proxy.
git clone https://github.com/andyzengmath/claude-code-on-copilot.git
cd claude-code-on-copilot
node scripts\auth.mjs
node scripts\proxy.mjs
```

```powershell
# Second terminal, from the same checkout:
$key = node scripts\proxy.mjs --print-api-key
if ($LASTEXITCODE -ne 0 -or $key -isnot [string]) { throw "Unable to read the local API key; run the command alone to see its output" }
$env:ANTHROPIC_BASE_URL = "http://127.0.0.1:18080"
$env:ANTHROPIC_AUTH_TOKEN = $key
Remove-Item Env:ANTHROPIC_API_KEY -ErrorAction Ignore
$env:CLAUDE_CODE_AUTO_MODE_SERVER = "0"
claude
```

To have new terminals use the proxy, store the key in your user environment, only together with the base URL, and remove any stored `ANTHROPIC_API_KEY`:

```powershell
$key = node scripts\proxy.mjs --print-api-key
if ($LASTEXITCODE -ne 0 -or $key -isnot [string]) { throw "Unable to read the local API key; run the command alone to see its output" }
[Environment]::SetEnvironmentVariable("ANTHROPIC_BASE_URL", "http://127.0.0.1:18080", "User")
[Environment]::SetEnvironmentVariable("ANTHROPIC_AUTH_TOKEN", $key, "User")
[Environment]::SetEnvironmentVariable("ANTHROPIC_API_KEY", [NullString]::Value, "User")
```

Every new Claude Code session then goes through the proxy. To undo this, remove `ANTHROPIC_AUTH_TOKEN` before `ANTHROPIC_BASE_URL`, so the key is never stored without the URL. Remove a variable with `[NullString]::Value`, as above: PowerShell passes `$null` as an empty string, which PowerShell 7.5 and later store as an empty value instead of removing the variable.

<details>
<summary>Docker Desktop on Windows</summary>

For Docker Desktop, authenticate first, then replace direct proxy startup with:

```powershell
if (!$env:COPILOT_AUTH_FILE) {
    $env:COPILOT_AUTH_FILE = Join-Path $HOME ".claude-copilot-auth.json"
}
if (!$env:COPILOT_PROXY_KEY_FILE) {
    $env:COPILOT_PROXY_KEY_FILE = Join-Path $HOME ".claude-copilot-proxy-key.json"
}
$key = node scripts\proxy.mjs --print-api-key
if ($LASTEXITCODE -ne 0 -or $key -isnot [string]) { throw "Unable to create/read the local API key; run the command alone to see its output" }
docker compose up -d --build proxy
$port = if ($env:COPILOT_PROXY_PORT) { $env:COPILOT_PROXY_PORT } else { "18080" }
$env:ANTHROPIC_BASE_URL = "http://127.0.0.1:$port"
$env:ANTHROPIC_AUTH_TOKEN = $key
Remove-Item Env:ANTHROPIC_API_KEY -ErrorAction Ignore
claude
```

</details>

When using a custom port or host in direct mode, set the same base URL in Claude Code. For wildcard binds, use a reachable local address (`127.0.0.1` for `0.0.0.0`, `[::1]` for `::`), not the wildcard address as the client URL. Exposing direct mode beyond loopback requires your own network access controls and TLS.

### Docker

Create both host credential files **before** starting the container: run `node scripts/auth.mjs` first if the auth file does not exist, and `--print-api-key` below creates the key file. The following preserves custom paths already exported in your shell:

```bash
export COPILOT_AUTH_FILE="${COPILOT_AUTH_FILE:-$HOME/.claude-copilot-auth.json}"
export COPILOT_PROXY_KEY_FILE="${COPILOT_PROXY_KEY_FILE:-$HOME/.claude-copilot-proxy-key.json}"
key="$(node scripts/proxy.mjs --print-api-key)"
chmod 600 "$COPILOT_AUTH_FILE" "$COPILOT_PROXY_KEY_FILE"
docker compose up -d --build proxy
export ANTHROPIC_BASE_URL="http://127.0.0.1:${COPILOT_PROXY_PORT:-18080}"
export ANTHROPIC_AUTH_TOKEN="$key"
unset ANTHROPIC_API_KEY key
claude
```

Use absolute host paths for custom credential files. Compose requires both path variables and mounts the files read-only at `/run/secrets/copilot-auth.json` and `/run/secrets/copilot-proxy-key.json`; it does not create missing source files. Never copy credentials into the image. The proxy in the container can't restrict the credential files through the read-only mounts, so it doesn't warn about who can access them: Docker Desktop shows a file mounted from Windows as mode 0777, owned by root, whatever its permissions on Windows. `chmod 600` above restricts them on your machine. The launcher checks both files on your machine before it starts or restarts the Docker proxy, with the checks the proxy makes in Node mode, so it restricts a file that other users can read or change, and refuses one that is invalid or that another user owns.

<details>
<summary>Ports, container hardening and <code>.env</code></summary>

Inside the container the proxy listens on `0.0.0.0:18080`, but Compose publishes **only** `127.0.0.1:${COPILOT_PROXY_PORT:-18080}`. `COPILOT_PROXY_HOST` only controls direct Node mode, not container publishing. `restart: always` keeps the proxy available when Docker restarts. The container has a read-only root filesystem and `no-new-privileges`, and drops every capability except `DAC_OVERRIDE`, which lets it read the credential files that your user owns.

Compose reads `.env` for explicitly mapped configuration, including provider API keys. Direct Node mode and the launcher use exported shell variables; when using the launcher, export port and credential paths there too. `.env*` and the default credential filenames are Git-ignored; keep custom credential files outside the checkout. The Docker context allowlist excludes these secrets. After changing configuration, recreate **only this service** with `docker compose up -d --build --force-recreate --no-deps proxy`. A replaced credential file, as after a new sign-in, needs only a restart: `docker compose restart proxy`, which `launch` does for this project's container when its proxy still reads the old sign-in.

</details>

### Desktop apps, such as Orca

The launcher and the manual steps above set the variables for one Claude Code process or one terminal, so a desktop app doesn't get them. Orca, for example, starts Claude Code with the environment of your login shell, which it reads by running the shell. Without the variables, Claude Code reports no credentials, and Orca refuses to send with "Claude isn't signed in". Put both values in the `env` block of Claude Code's settings instead; Claude Code reads that file however it starts. From the checkout, in Bash or zsh, with the same credential-path environment as the proxy:

```bash
node -e '
const fs = require("fs"), os = require("os"), path = require("path")
const file = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "settings.json")
const settings = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {}
const key = require("child_process").execFileSync(process.execPath, ["scripts/proxy.mjs", "--print-api-key"], { encoding: "utf8" }).trim()
settings.env = { ...settings.env, ANTHROPIC_BASE_URL: "http://127.0.0.1:" + (process.env.COPILOT_PROXY_PORT || 18080), ANTHROPIC_AUTH_TOKEN: key }
delete settings.env.ANTHROPIC_API_KEY
fs.mkdirSync(path.dirname(file), { recursive: true })
fs.writeFileSync(file, JSON.stringify(settings, null, 2) + "\n", { mode: 0o600 })
fs.chmodSync(file, 0o600)
'
```

Without a clone, run it from any folder, with `"npx", ["--yes", "github:andyzengmath/claude-code-on-copilot#v1.1.2", "--print-api-key"]` in place of `process.execPath, ["scripts/proxy.mjs", "--print-api-key"]`. This works on macOS and Linux; on Windows, Node.js can't start npx without a shell.

The command keeps your other settings, removes `ANTHROPIC_API_KEY` from them, doesn't print the key, and leaves the file readable only by you. Don't commit the file to a dotfiles repository. From then on, every Claude Code session uses the proxy, including those started in a terminal.

- **Keep the proxy running.** The app doesn't start it: use `node scripts/proxy.mjs` or [Docker](#docker).
- **Start a new chat** in the app after changing the settings.
- **Orca's managed accounts** (Claude Accounts settings) each use their own `CLAUDE_CONFIG_DIR`. To configure one, run the command with that variable set.
- **Shell startup files:** exporting the two variables in a file such as `~/.zshrc` also works for Orca, which reads them from your shell. It doesn't work for apps that don't read your shell, and it puts the key in every shell.
- **On Windows,** apps started after the [Windows (PowerShell)](#windows-powershell) steps already see the variables.

### Claude Desktop, with CC Switch

Claude Desktop can use the proxy as a [third-party gateway](https://claude.com/docs/third-party/claude-desktop/gateway). Its Chat, Cowork and Code sessions then run on Copilot. [CC Switch](https://github.com/farion1231/cc-switch) writes that configuration for you and switches between the proxy and your claude.ai sign-in.

1. Keep the proxy running, with `node scripts/proxy.mjs` or [Docker](#docker). Claude Desktop doesn't start it.
2. Install CC Switch and open it once, so that it handles `ccswitch://` links.
3. From the checkout, with the same credential-path environment as the proxy, send the provider to CC Switch. On macOS or Linux:

   ```bash
   node -e '
   const { execFileSync } = require("child_process")
   const key = execFileSync(process.execPath, ["scripts/proxy.mjs", "--print-api-key"], { encoding: "utf8" }).trim()
   const link = "ccswitch://v1/import?" + new URLSearchParams({
     resource: "provider", app: "claude-desktop", name: "Copilot Proxy (local)", apiFormat: "anthropic",
     endpoint: "http://127.0.0.1:" + (process.env.COPILOT_PROXY_PORT || 18080), apiKey: key,
   })
   execFileSync(process.platform === "darwin" ? "open" : "xdg-open", [link])
   '
   ```

   Without a clone, run it from any folder, with `"npx", ["--yes", "github:andyzengmath/claude-code-on-copilot#v1.1.2", "--print-api-key"]` in place of `process.execPath, ["scripts/proxy.mjs", "--print-api-key"]`.

   The command doesn't print the key. CC Switch shows an import dialog, which warns that the address points to this machine; that's expected. Leave the switch toggle on and confirm. The link does put the key on the command line of `open` or `xdg-open`, where other users of the computer can see it for a moment, so on a shared computer add the provider by hand instead.

   On Windows, or to add it by hand: in CC Switch, select **Claude Desktop**, then **Add Provider** → **Custom configuration**. Enter the endpoint `http://127.0.0.1:18080`, without `/v1`, and the key from `node scripts/proxy.mjs --print-api-key`, or without a clone from `npx --yes github:andyzengmath/claude-code-on-copilot#v1.1.2 --print-api-key`. Keep **Connection Mode** on **Direct**: the proxy speaks the Messages API and lists Claude model IDs at `/v1/models`, so no model mapping is needed.
4. Fully quit Claude Desktop and reopen it. It shows "You're using Gateway", and its model menu lists the Claude models in your Copilot catalog.

Without CC Switch, use Claude Desktop's own [configuration window](https://claude.com/docs/third-party/claude-desktop/in-app-configuration): **Help → Troubleshooting → Enable Developer Mode**, then **Developer → Configure Third-Party Inference…**. Set **Inference provider** to **Gateway**, **Credential kind** to **Static API key**, the base URL and key as above, and **Gateway auth scheme** to **Bearer**, then **Apply Changes**.

- **Your claude.ai projects and chats don't appear.** In gateway mode, Claude Desktop keeps conversations, projects, memory and uploads [on the device](https://claude.com/docs/third-party/claude-desktop/admin-console#where-your-data-goes), apart from your claude.ai account. To reach them, switch to **Claude Desktop Official** in CC Switch and restart Claude Desktop; switch back the same way.
- **Restart Claude Desktop after every switch.** It reads the configuration only at startup.
- **The key is stored in plain text** in CC Switch's database and in Claude Desktop's configuration (`~/Library/Application Support/Claude-3p/` on macOS, `%LOCALAPPDATA%\Claude-3p\` on Windows). If you replace the key file, import the provider again.
- **CC Switch's Claude entry is separate.** It manages Claude Code's `~/.claude/settings.json`; the steps in [Desktop apps, such as Orca](#desktop-apps-such-as-orca) cover that.

#### Share local Code history between modes (macOS)

Claude Desktop keeps a separate list of Code sessions for subscription mode and for Gateway mode. The conversations themselves are shared, in `~/.claude/projects/`, but without this synchronizer, Gateway mode opens with an empty session list, and sessions you start there are missing when you switch back.

The optional history synchronizer makes local **Code** sessions available in both subscription and Gateway mode. They appear in Desktop's **Code** tab; the Chat tab's Recents list is not affected. It preserves nested parent/subsession relationships, forks, earlier conversation segments, historical cross-session messages and delivery receipts, and Git/PR badges and branch associations. It mirrors session metadata only. It also finds a session's transcript when its repository was opened through a symlink, or has since been moved or deleted. A project folder or transcript in `~/.claude/projects/` that is itself a symlink still counts as missing, so the session is skipped. It does not import cloud chats, Cowork data, remote sessions, credentials, connectors, or scheduled tasks, and it does not replay queued messages or restart pending work. Repository trust and PR auto-fix permissions stay local to each profile.

Each session's approval mode (Manual, Auto, Accept edits or Plan) follows it between modes, so a session you set to Auto stays in Auto after you switch. A session in bypass-permissions mode on either side is left alone, and a mode changed differently on both sides is not overwritten until you set the same mode in both. After an interrupted run, a session can also keep different modes in the two profiles until you set the same mode in both. The model is chosen separately in each mode, because a gateway may not serve every model: a session starts on the model it had where it was created, and later model changes stay in the mode where you made them. Earlier versions started every copy in Manual, so on the first run after you update, a copy still in Manual takes the other side's mode, which can be Auto or Accept edits. A session found on both sides with different modes and no baseline, as on a fresh install, is held until the modes agree, instead of being assumed to have started in Manual. Sessions copied before you update keep the model they have.

##### One-time setup

Requires macOS and Python 3.9 or later; no Python packages are needed. Open subscription mode and Gateway mode once, quitting Desktop between switches, so both local profiles exist. Then fully quit Desktop before installing. Preview what the sync would do, install it to synchronize every five seconds, and check its status:

```bash
npx github:andyzengmath/claude-code-on-copilot#v1.1.2 history-sync --dry-run
npx github:andyzengmath/claude-code-on-copilot#v1.1.2 history-sync --install
npx github:andyzengmath/claude-code-on-copilot#v1.1.2 history-sync --status
```

From a clone, use `python3 scripts/desktop-history-sync.py` in place of `npx github:andyzengmath/claude-code-on-copilot#v1.1.2 history-sync`, here and below.

The script uses Python's standard library because its BSD file locks interoperate with Claude Desktop's native profile lock; the proxy itself still needs only Node.js. Installation copies the standalone script into `~/.local/share/claude-code-copilot/desktop-history-sync/` and registers a per-user launchd agent, which runs it with the Python that ran `--install`, by that Python's unresolved path, so patch upgrades of that Python don't stop it. If that Python is removed, `--status` reports `stale`. It depends on neither the npx cache nor a clone.

Setup pins one subscription account/org namespace and one Gateway namespace. It refuses to guess when identities are ambiguous. To select the pair explicitly, replace the UUID placeholders with the actual metadata directory names:

```bash
npx github:andyzengmath/claude-code-on-copilot#v1.1.2 history-sync --install \
  --left "$HOME/Library/Application Support/Claude/claude-code-sessions/<account-UUID>/<org-UUID>" \
  --right "$HOME/Library/Application Support/Claude-3p/claude-code-sessions/<gateway-account-UUID>/<gateway-org-UUID>"
```

It does not automatically merge other accounts. To update the standalone copy, for example after updating your clone, rerun `--install`; that keeps its baseline and backups. Do this after every update: once a newer version has run, through `npx` or a clone, an older installed copy stops with an error rather than misread the newer state.

If Copilot doesn't offer a model your subscription does, map it to one that Copilot offers, for new sessions copied into Gateway mode. Replace the placeholders with model IDs:

```bash
npx github:andyzengmath/claude-code-on-copilot#v1.1.2 history-sync --install --model-map 'right:<subscription-model>=<copilot-model>'
```

For example, before Copilot offered Opus 5.6, `right:claude-opus-5-6=claude-opus-5-5` mapped it to Opus 5.5.

`right` is Gateway mode and `left` is subscription mode. `--install` saves the mapping, and rerunning it, with or without `--left` and `--right`, keeps saved mappings; a mapping applies only when a session is first copied into that mode. To stop mapping a model, map it to itself, for example `--model-map right:claude-opus-5-6=claude-opus-5-6`.

##### Switching with CC Switch

1. Fully quit Claude Desktop with `Cmd+Q`; closing its window is not enough. Finish or stop any running Code work first.
2. Leave Desktop closed for at least five seconds so the service can mirror the latest metadata.
3. Select **Claude Desktop Official** or your proxy provider in CC Switch, then reopen Desktop. The same local sessions, nested subsessions, historical messages, and Git/PR badges should appear.

To synchronize immediately instead of waiting, run this while Desktop is closed; it works from any directory:

```bash
python3 "$HOME/.local/share/claude-code-copilot/desktop-history-sync/desktop-history-sync.py" --once
```

**Use one Desktop mode at a time.** The synchronizer never writes into a running profile; while both modes are open, changes wait. Do not run the same conversation in both modes simultaneously: its transcript is shared. Other destination-specific permissions and settings are preserved.

Session identities, parent/task links, fork relationships, and recorded inter-session messages and receipts are preserved. This does not migrate running agent processes or replay queued messages. New live cross-session delivery through Gateway has not been tested end-to-end.

##### Status, backups, and conflicts

```bash
python3 "$HOME/.local/share/claude-code-copilot/desktop-history-sync/desktop-history-sync.py" --status
```

`last_result` reports `copied`, `updated`, `deferred`, `skipped`, and `conflicts`. Deferred work waits for a busy profile or synchronizer to become available; skipped records can be nonlocal, malformed, or missing their transcript. If history is missing, fully quit Desktop, run `--once`, and reopen it. Service logs are `sync.log` and `sync.err.log` under the installation directory. While the service is installed, `stale` is `true` when it hasn't finished a run for over a minute, for example because the Python it runs was removed or a newer version has run: check `sync.err.log` (it stays empty if launchd couldn't start Python), then rerun `--install`. If the command above stops with "Invalid sync state", the installed copy is older than the last version that ran; rerun `--install` to update it.

Overwritten metadata is backed up privately under the installation's `backups/` directory, retaining the latest 20 ordinary backups per session. Conflicting edits are backed up without automatic deletion and neither side is overwritten. Snapshots labeled `left-conflict` and `right-conflict` sit under a `local_<session-UUID>` folder identifying the affected Desktop record. With Desktop closed, choose that record's metadata explicitly, `left` for the subscription mode's or `right` for Gateway mode's:

```bash
npx github:andyzengmath/claude-code-on-copilot#v1.1.2 history-sync --resolve 'local_<session-UUID>=left'
```

Use the Desktop record ID, not its separate CLI transcript UUID.

This never deletes either conversation transcript. Deletions are not propagated, and a previously mirrored record deleted from one profile is not recreated there. The integration uses Desktop's internal local-session format, so keep its backups when updating Desktop.

##### Stopping automatic synchronization

To stop automatic synchronization without deleting history or backups:

```bash
npx github:andyzengmath/claude-code-on-copilot#v1.1.2 history-sync --uninstall
```

## Choosing a model

Claude Code 2.1.354 starts on **Claude Opus 5.6** by default. Its Claude API ID, `claude-opus-5-6`, normalizes to Copilot's `claude-opus-5.6` when your catalog offers it; if your catalog doesn't, choose Opus 5.5 with `/model claude-opus-5-5`. Claude Code versions before v2.1.280 don't support Opus 5.5, and Opus 5.6 needs a version that knows it, such as 2.1.354; run `claude update` to upgrade.

These Claude models were in Copilot's catalog in December 2026. Your plan or organization may offer a different set.

| Model | ID for `/model` or `--model` | Context window |
|---|---|---|
| Claude Opus 5.6 | `claude-opus-5-6` | 1M tokens |
| Claude Sonnet 5.6 | `claude-sonnet-5-6` | 1M tokens |
| Claude Opus 5.5 | `claude-opus-5-5` | 1M tokens |
| Claude Sonnet 5.5 | `claude-sonnet-5-5` | 1M tokens |
| Claude Haiku 5.5 | `claude-haiku-5-5` | 1M tokens |
| Claude Sonnet 5 | `claude-sonnet-5` | 1M tokens |
| Claude Haiku 4.5 | `claude-haiku-4-5` | 200K tokens |

Discover model identifiers through the authenticated catalog. `printf` is a shell builtin, so the key reaches curl through stdin rather than a command line other local users can list:

```bash
printf 'Authorization: Bearer %s\n' "$ANTHROPIC_AUTH_TOKEN" |
  curl --fail --silent --show-error -H @- "$ANTHROPIC_BASE_URL/v1/models"
```

Use a returned supported identifier with Claude Code's `/model`. The account/integrator catalog is authoritative; an absent model does not establish your plan's entitlements. Aliases only normalize spelling within the **same version**: the proxy never silently upgrades a tier or model version.

To choose among the proxy's models inside Claude Code, start it with `CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1` (export it before running the launcher). Claude Code then reads the proxy's `/v1/models` at startup, caches the list in its configuration directory, and offers those models, with their dashed IDs, in `/model`.

<details>
<summary>Model IDs, transports and context windows in detail</summary>

The catalog lists Claude models by their Claude API IDs, such as `claude-sonnet-5-5`, rather than Copilot's dotted IDs, such as `claude-sonnet-5.5`. Both spellings route to the same model, but use the dashed one: older Claude Code versions, such as 2.1.286, recognize only that form. For a dotted ID they send requests in an older shape and can assume a 200K context window instead of 1M, as they did for `claude-opus-4.7`. Claude Code 2.1.328 and later handle both spellings alike.

The catalog lists only models that serve native Messages, which every Claude Code request needs. Models that Copilot offers only through Chat Completions, such as MAI Code 2, are left out, because the legacy Chat adapter rejects Claude Code's requests. Requests that name them still go to Chat Completions, and the catalog lists them when `COPILOT_TRANSPORT=chat`.

Claude Code sizes the context window from the model ID: Claude Code 2.1.332 uses 1M tokens for Opus 5.5, Sonnet 5.5, Sonnet 5 and Haiku 5.5, and 200K for Haiku 4.5. These are the limits Copilot enforces. Copilot's catalog lists a lower `max_prompt_tokens` for some models, such as 936K for Sonnet 5.5, but Copilot accepts prompts up to the full window, so `CLAUDE_CODE_AUTO_COMPACT_WINDOW` isn't needed. Claude Code 2.1.354 gives Opus 5.6 and Sonnet 5.6 1M tokens as well; how large a prompt Copilot accepts for them hasn't been tested yet.

</details>

## Web search

<p align="center">
  <img src="docs/images/web-search.svg" width="100%" alt="WebSearch flow. Claude Code's WebSearch request (web_search_20250305) goes to hosted search when it is a search-only request: one Copilot /responses call in which GPT-6 Luna searches the web and returns sources and a cited answer in about 3 to 10 seconds. Other requests, or a hosted search that fails, go to provider search: GitHub search, then Exa or Parallel, then DuckDuckGo, after which Claude writes the answer. Both return standard web_search_tool_result blocks.">
</p>

Claude Code's WebSearch asks for a server-side search tool that Copilot's endpoint rejects, so the proxy answers these requests itself:

- **Hosted search (default).** A search-only request, which is what WebSearch sends, becomes one Copilot `/responses` call in which GPT-6 Luna runs OpenAI's web search: about 3–10 seconds, typically under 10,000 input tokens. The search model, not Claude, writes the summary that Claude Code passes back, and Copilot bills its tokens at that model's rates.
- **Provider search (fallback).** Other requests, or a hosted search that fails, use GitHub's own web search first, then Exa or Parallel, Brave and Serper when their keys are set, and DuckDuckGo. Claude then writes the answer. Each search round may use additional Copilot requests.
- **Third-party providers.** Only GitHub's search receives your Copilot sign-in. Set `WEB_SEARCH_THIRD_PARTY=0` to keep queries away from the other providers.

[Web search](docs/web-search.md) has the full rules, limits and fallbacks.

## Performance

<p align="center">
  <img src="docs/images/speed.svg" width="100%" alt="Speed charts for Claude Opus 5.5 on Copilot, real sessions in November 2026. Replies of 2,000 or more tokens reached a median of 115.6 output tokens per second through the proxy and 115.1 in Copilot CLI, and the proxy adds no measurable latency. Mean time per Claude Code call through the proxy was 22.5 seconds at max effort, 16.4 seconds at xhigh and 12.1 seconds at medium.">
</p>

Measured on 2026-11-26 with Claude Opus 5.5, the proxy adds no measurable latency, and Copilot streams tokens at the same rate to Claude Code through the proxy as to Copilot CLI: about 110 tokens per second in real sessions. Claude Code's turns take longer mainly because of its effort level. Calls at `max` effort averaged 22.5 s and 2,530 output tokens, against 12.1 s and 1,295 tokens at `medium`, so use `/effort medium` or `high` for routine work. Details: [Speed comparison: 2026-11-26](docs/speed-comparison-2026-11-26.md).

## Security and privacy

- The proxy listens on `127.0.0.1` by default, and also holds `[::1]` on the same port. Every route except the health check requires the local API key.
- Your GitHub sign-in and the local key are kept in private files on your disk.
- Signing in authorizes OpenCode's public GitHub OAuth app, because this project has none of its own; [Quick start](#quick-start) explains what that means and how to revoke it.
- Prompts go to GitHub Copilot, and searches go to Copilot or the search providers. A local proxy doesn't mean your data stays on your machine.

<details>
<summary>Local authentication, key proof and credential files</summary>

Every non-health route requires the persistent local key in `x-api-key` or `Authorization: Bearer <key>`. There is no wildcard CORS access. Public `GET`/`HEAD` requests to `/health` and `/` remain healthy independently of temporary upstream catalog failures; GET returns:

```json
{"status":"ok","provider":"github-copilot","api_key_required":true}
```

With `?nonce=` followed by 32 to 128 lowercase hex characters, the response also includes `key_proof`: an HMAC-SHA256 of the nonce under the local key. The launcher checks it before it sends the key, so a process that occupies the port cannot collect the key or Claude Code's prompts. The proof is not bound to the address, though: a program listening on the probed port could relay the nonce to another proxy that holds the same key. Run one proxy per key, and use the same `COPILOT_PROXY_PORT` for that proxy and every launch. This response also includes the proxy's `version` and `build`, which the launcher compares with its own. A proxy that reads the auth file itself adds `auth_proof`: an HMAC-SHA256, under the local key, of `claude-code-copilot auth <nonce> <digest>`, where the digest is the SHA-256 of the auth file as the proxy reads it now, or `missing` if it can't. Like `key_proof`, it reveals nothing about the file's contents to anyone without the key, though asking twice with the same nonce shows whether the file changed in between. The launcher compares it with the auth file it sees, and asks Docker only when they differ.

OAuth credentials and the local API key are persisted privately on disk. On Windows, credential files, including their temporary copies, grant access only to you from the moment they are created. A credential file that other users can read or change, such as one written by an older version, is restricted to you when it is read, with a warning, and checked again whenever it is replaced or its permissions change. On macOS and Linux, a credential file owned by a user other than you or root is refused, unless the proxy runs as root, as in the Docker container, which reads your files. The container's two credential files, read-only mounts at `/run/secrets/copilot-auth.json` and `/run/secrets/copilot-proxy-key.json`, can't be restricted there, so the proxy doesn't warn about them: Docker Desktop shows a file mounted from Windows as mode 0777, owned by root. With Docker, the launcher checks both files on your machine before it starts or restarts the container. Any other credential file that other users can access and that can't be restricted, for example on a read-only filesystem, gets a warning. On Windows the check covers who a file grants access to, not who owns it: a file that another user created and restricted to you passes without a warning, and that user can change its permissions later, so delete any credential file you didn't create. Still keep custom credential paths in a folder only you can write to, not one created directly under `C:\`: there every signed-in user can create files, so another user could place a key file before the proxy creates its own, and would still know the key after it is restricted. If a warning says that other users could change a credential file, delete it unless you are sure of its contents: the proxy then creates a new key, and signing in again creates a new auth file. Model metadata and query results are cached in memory; query logging is disabled by default, but operational/error logs can still be emitted. Prompts go to GitHub Copilot. Hosted search sends the search request, including Claude Code's search prompt, to Copilot's `/responses` endpoint, where the search model runs OpenAI's web search. Provider search sends queries to GitHub's search first and then to configured or fallback providers, unless `WEB_SEARCH_THIRD_PARTY=0` limits it to GitHub's search. Their data handling policies apply. Do not put secrets in queries, publish credential files, or assume that a local proxy means data stays on your machine.

</details>

## Compatibility

By default the proxy uses Copilot's native Messages endpoint whenever the catalog offers it for the model. It never replays a request through another transport, and an explicit legacy Chat Completions adapter remains available. See [Transports](docs/configuration.md#transports). The proxy was last verified with Claude Code 2.1.354 in December 2026.

### Auto mode

Claude Code's auto mode can ask the API to run its permission classifier server-side. Copilot doesn't support that, so Claude Code shows a notice that the session isn't eligible and runs the classifier itself, sending those requests through the proxy as before. `scripts/launch.sh` sets `CLAUDE_CODE_AUTO_MODE_SERVER=0` to skip the notice; set it yourself when you start `claude` another way.

This depends on that fallback, which Claude Code calls its built-in safety check and may end. Claude Code 2.1.328 said an upcoming release would remove it, and Claude Code 2.1.354 says: "If that check has ended for your organization, you'll be asked to approve those actions instead." Expect auto mode through the proxy to work that way once it ends. Set `CLAUDE_CODE_AUTO_MODE_SERVER=0` only for sessions that use the proxy, as the launcher does for the Claude Code it starts. Don't set it in `~/.claude/settings.json`: there it also turns off the server-side check in sessions that use Anthropic directly.

## Troubleshooting

<details>
<summary><b>Interactive Claude Code gets 401 "A valid local proxy API key is required" while <code>claude -p</code> works</b></summary>

Claude Code asked "Do you want to use this API key?" about `ANTHROPIC_API_KEY`, and the answer was No, the default. It remembers that answer for the key and sends your claude.ai login to the proxy instead, so `/login` does not help. Pass the key as `ANTHROPIC_AUTH_TOKEN` with `ANTHROPIC_API_KEY` unset, as the launcher and the steps above do, or turn on "Use custom API key" in `/config`. Without a claude.ai login, Claude Code reports "ANTHROPIC_API_KEY not used here" instead.

</details>

<details>
<summary><b>Login screen, or "Unable to connect to Anthropic services", when Claude Code starts for the first time</b></summary>

With `ANTHROPIC_API_KEY`, first-run setup checks the connection to Anthropic, asks about the key and, if you decline it, shows the login screen. With `ANTHROPIC_AUTH_TOKEN` and `ANTHROPIC_BASE_URL` set and `ANTHROPIC_API_KEY` unset, setup skips all three. Never overwrite `~/.claude.json` to get past setup: it also holds your folder trust, login and API-key answers.

</details>

<details>
<summary><b>A desktop app, such as Orca, says "Claude isn't signed in"</b></summary>

The Claude Code it started didn't get the proxy's variables, which the launcher and the manual steps set only for one process or terminal. It then reports no credentials, and Orca checks this before sending. Put the variables in Claude Code's settings, as under [Desktop apps, such as Orca](#desktop-apps-such-as-orca), keep the proxy running, and start a new chat.

</details>

<details>
<summary><b>Claude Desktop shows no projects or past chats after switching to the proxy</b></summary>

That's how gateway mode works: Claude Desktop keeps a separate, local workspace and doesn't sign in to claude.ai, so your claude.ai projects and chats aren't available. Switch to **Claude Desktop Official** in CC Switch and restart Claude Desktop to see them. Local **Code** history can be [synchronized separately on macOS](#share-local-code-history-between-modes-macos). See [Claude Desktop, with CC Switch](#claude-desktop-with-cc-switch).

</details>

<details>
<summary><b>401 from the proxy</b></summary>

The request did not carry the proxy's local key; the error says "A valid local proxy API key is required". Only a missing or wrong local key gets 401, sent with `x-should-retry: false` so that Claude Code does not retry it. Use the key from the key file of the running proxy (`COPILOT_PROXY_KEY_FILE`), passed as `ANTHROPIC_AUTH_TOKEN`. Health is intentionally public and does not validate your key.

</details>

<details>
<summary><b>502 "Copilot rejected the saved GitHub sign-in"</b></summary>

The proxy accepted your key, but GitHub rejected the OAuth token in the auth file, for example because it expired or was revoked. Rerun `node scripts/auth.mjs`, or `npx github:andyzengmath/claude-code-on-copilot#v1.1.2 auth`, with the intended `COPILOT_AUTH_FILE`. A Node proxy uses the new sign-in from its next request; a proxy in Docker can keep the old one until its container restarts, which the `launch` command does, as under [Switching accounts](#switching-accounts). Do not delete unrelated credentials.

</details>

<details>
<summary><b>503 "The proxy cannot read the saved GitHub sign-in"</b></summary>

The auth file is missing or unreadable. Run `node scripts/auth.mjs`, or `npx github:andyzengmath/claude-code-on-copilot#v1.1.2 auth`, with the intended `COPILOT_AUTH_FILE`. Like the 502, it is sent with `x-should-retry: false`, because retrying cannot fix it.

</details>

<details>
<summary><b>Port occupied / incompatible service</b></summary>

If the launcher reports an older claude-code-copilot proxy that accepts requests without an API key, remove it as described under [Upgrading from earlier versions](#upgrading-from-earlier-versions). Don't avoid it with another `COPILOT_PROXY_PORT`: it keeps answering anyone who can reach it, and the old Compose file published it on all network interfaces. For any other service, identify the owning process/container and stop or restart only that resource, or choose a different `COPILOT_PROXY_PORT`. The launcher never kills a shared proxy or restarts unrelated Docker services.

</details>

<details>
<summary><b>Unknown model / unsupported feature</b></summary>

Inspect authenticated `/v1/models`, select an available identifier, and check the transport restrictions above. No automatic tier/version substitution is performed.

</details>

<details>
<summary><b>429, queue overload, or timeout</b></summary>

Inspect the returned error and `Retry-After`, reduce parallelism, or adjust documented bounds. Raising retries cannot safely repair ambiguous network failures. "Copilot is cooling down" means Copilot recently answered another request with a 429 or 503 and a `Retry-After`; the proxy holds requests back for that time, at most a minute.

A 504 "Copilot request timed out after 120000ms" means Copilot did not answer within `COPILOT_REQUEST_TIMEOUT_MS`. The proxy then logs `Copilot did not answer in time; new requests use a new connection` and sends later requests over a new connection, so Claude Code's retry normally succeeds. On Node 26, earlier versions kept using a connection that had stopped answering, and every request timed out until the proxy was restarted. When Node.js reaches Copilot through an HTTP proxy (`NODE_USE_ENV_PROXY=1` with `HTTPS_PROXY`), or through another global dispatcher with settings of its own, the proxy keeps that dispatcher and cannot open new connections. It then logs, once, `Copilot did not answer in time; the configured dispatcher (EnvHttpProxyAgent) is kept, so restart the proxy if requests keep timing out` instead.

</details>

<details>
<summary><b>Claude Code reports "Connection lost mid-response"</b></summary>

The connection to the proxy closed while a reply was streaming. The proxy log's outcome line for that request says why: `<- client stopped reading` means Claude Code read nothing for `COPILOT_CLIENT_DRAIN_TIMEOUT_MS`, and `<- client disconnected` means the client side closed the connection. A Copilot or proxy failure instead logs a `Proxy request failed` line with its cause, and Claude Code reports it as a server error. Earlier versions closed a stream after Claude Code had read nothing for two minutes, logging only `<- failed`.

</details>

<details>
<summary><b>Finding why a request failed in the proxy log</b></summary>

A proxy that the launcher starts with Node.js appends its log to a file named after its port, such as `~/.local/state/claude-code-on-copilot/proxy-18080.log` (under `$XDG_STATE_HOME` when it is set to an absolute path), or on Windows `%LOCALAPPDATA%\claude-code-on-copilot\proxy-18080.log`. The launcher prints the path and the proxy's startup warnings when it starts the proxy, and the file is private to your account. If it can't write to that folder, it says so and logs to a private temporary file instead. When the file has passed 10 MiB, the next proxy that the launcher starts renames it to `proxy-18080.log.1`, replacing an older one, and begins a new file. A proxy that you start yourself logs to its terminal, and one in Docker to `docker compose logs proxy`, run from the checkout.

Each request has an ID, such as `#k3x9qa`, on all of its log lines. The request line shows the model and transport, and the outcome line, such as `<- complete (#k3x9qa, 41213ms)`, the result and duration. A failure adds a line between them that names the status, the error type and where the failure comes from:

- `Proxy request failed (#k3x9qa): 400 invalid_request_error from Copilot (code model_max_prompt_tokens_exceeded, request-id …)`: Copilot rejected the request. The log names Copilot's error code and request ID, but never its message, which can quote your prompt; Claude Code shows the message.
- `… from the proxy: Copilot request timed out after 120000ms`: the proxy ended the request, for the reason shown.
- `… from the model catalog: Copilot reports model claude-opus-5.5 as disabled`: the account can't use the model, it isn't in the catalog, or the catalog is unavailable. These requests never reach a model, so they have no request line, and their failure line starts with the time.
- `… from the client's request: …`: the request can't be sent to Copilot as it is.

A Copilot error in the middle of a reply ends with an outcome such as `<- upstream error: overloaded_error, request-id …`. Other lines written while a request runs also name its ID, such as `search (#k3x9qa): providers …` or a retry warning. Mistakes in a request that the proxy finds before it resolves the model, such as an invalid body, aren't logged; the client gets the error.

</details>

### Updating

A running proxy keeps the code it started with, and the launcher reuses it, so restart the proxy after an update. The proxy prints its version and build when it starts, and the launcher warns when a proxy it reuses runs another build, with the commands to restart it.

- From a clone: run `git pull`, stop the proxy, for example with the `kill` command the launcher printed when it started it, and run `./scripts/launch.sh` again.
- With npx: the commands in this README name a release, such as `#v1.1.2`. To update, run them with the new release's tag; npx installs it, but a proxy that an earlier run started keeps running. Stop it, then launch again.
- With Docker: rebuild the image and recreate the container with `docker compose up -d --build --force-recreate --no-deps proxy`, from the checkout and with the variables from [Docker](#docker). Without `--build`, Compose recreates the container from the old image, and `restart: always` keeps an old container running across reboots.

### Upgrading from earlier versions

<details>
<summary><b>Coming from <code>claude-code-copilot</code></b></summary>

This project continues [samarth777/claude-code-copilot](https://github.com/samarth777/claude-code-copilot) and the archived fork [andyzengmath/claude-code-copilot](https://github.com/andyzengmath/claude-code-copilot) under a new name. Point an existing checkout here with `git remote set-url origin https://github.com/andyzengmath/claude-code-on-copilot.git`, then `git pull`. The credential files keep their names, but only the old proxy's container was called `claude-copilot-proxy`: Compose names the current one after the checkout's folder, such as `claude-code-copilot-proxy-1`. To find it or read its log, run `docker compose ps proxy` or `docker compose logs proxy` from the checkout, with `COPILOT_AUTH_FILE` and `COPILOT_PROXY_KEY_FILE` exported as under [Docker](#docker); without them, Compose refuses to read its file. If that checkout still runs the old proxy, follow the next entry.

</details>

<details>
<summary><b>Upgrading from the old proxy</b></summary>

The literal `copilot-proxy` API key no longer works, and the old proxy accepts requests without any key, so remove it before starting this version. The launcher detects it and prints these steps.

- Docker: `docker rm -f claude-copilot-proxy`, then run `./scripts/launch.sh`, or follow [Docker](#docker), whose steps create the key file before the first `docker compose` command (Compose does not create missing credential files).
- Node: stop the old `node scripts/proxy.mjs` process, then start the new one.
- Then update your client settings, as the next entry describes.

</details>

<details>
<summary><b>Client settings from earlier instructions</b></summary>

Earlier versions of this README used `ANTHROPIC_API_KEY` (set to `copilot-proxy`, or later to the local key) and `http://localhost:18080`. Use `ANTHROPIC_AUTH_TOKEN` and `http://127.0.0.1:18080` instead, and leave `ANTHROPIC_API_KEY` unset, as under [Run the proxy yourself](#run-the-proxy-yourself). `localhost` can connect to the IPv6 address `[::1]` first. A Node proxy on `127.0.0.1` also holds `[::1]` on its port and warns at startup if another program already has it, but Compose publishes the Docker proxy only on `127.0.0.1`, so with Docker another local program could listen on `[::1]` and receive the key.

- Bash or zsh: find the old lines with `grep -nE 'ANTHROPIC_API_KEY|localhost:18080' ~/.bashrc ~/.zshrc ~/.profile 2>/dev/null` and delete them, including an old `claude-copilot` alias (`alias claude-copilot='/path/to/claude-code-on-copilot/scripts/launch.sh'` replaces it). Run `unset ANTHROPIC_API_KEY` in terminals that are already open.
- PowerShell: remove the stored key with `[Environment]::SetEnvironmentVariable("ANTHROPIC_API_KEY", [NullString]::Value, "User")`, and replace a stored `http://localhost:18080` with `[Environment]::SetEnvironmentVariable("ANTHROPIC_BASE_URL", "http://127.0.0.1:18080", "User")` (or remove it with `[NullString]::Value`; in PowerShell 7.5 and later, `$null` would store an empty value instead). Store the token only as shown under [Windows (PowerShell)](#windows-powershell). Terminals that are already open keep the old values; `Remove-Item Env:ANTHROPIC_API_KEY -ErrorAction Ignore` clears the key there.
- Claude Code settings: remove `ANTHROPIC_API_KEY` from the `env` block of `~/.claude/settings.json`, and change an `ANTHROPIC_BASE_URL` there to `http://127.0.0.1:18080`.

</details>

Still stuck? [Open an issue](https://github.com/andyzengmath/claude-code-on-copilot/issues) and include the proxy's log lines for the failing request, which share its ID, and the version and build that the proxy prints when it starts. A proxy that the launcher started with Node.js writes them to its log file, which "Finding why a request failed in the proxy log" above locates. With Docker, run `docker compose logs proxy` from the checkout to see that line.

## Documentation

- [Configuration](docs/configuration.md): every environment variable, transports, retries and limits.
- [Web search](docs/web-search.md): how WebSearch requests are answered.
- [Speed comparison, 2026-11-26](docs/speed-comparison-2026-11-26.md): the measurements behind the performance numbers.
- [Review, 2026-10-01](docs/review-2026-10-01.md) and [deep reviews](docs/reviews/): findings and fixes, with evidence.

## Contributing

Issues and pull requests are welcome.

Run the main suites with Node's built-in test runner on Node.js 22+:

```bash
npm test
```

The macOS history sync has its own tests. They need Python 3.9 or later and Unix file locks (`fcntl`), so they run on macOS and Linux but not on Windows:

```bash
npm run test:desktop-history
```

No dependency installation, home auth token, or real provider calls are required. Tests use injected auth, temporary credentials, local fixtures, and ephemeral ports. The aggregate command explicitly lists the suites so Windows does not depend on shell glob expansion. Proxy CLI tests cover real `--print-api-key` and startup with temporary credentials, through both `scripts/proxy.mjs` and the package command, and check the npm package's contents. The launcher tests, in `scripts/test-launcher*.mjs`, use Bash (Git Bash on Windows) and skip if Bash is unavailable; `node --test "scripts/test-launcher*.mjs"` runs only them. On a Mac with Homebrew's bash, set `COPILOT_TEST_BASH=/bin/bash` to test Apple's bash 3.2, as CI does. CI runs the suites on Node.js 22, 24, and 26 on Linux and Windows, and on Node.js 22 on macOS, without installing Claude Code. It also runs the history-sync tests on macOS with the runner's Python 3 and Apple's `/usr/bin/python3`, and on Linux with Python 3.9. An isolated Docker smoke test with fixture credentials runs on Ubuntu. GitHub cancels a job that no hosted runner picks up within about 15 minutes, as happens to the macOS job while GitHub is short of Macs; when that is all that failed in a run, the [retry workflow](.github/workflows/retry-unacquired.yml) re-runs it, up to three times. A newer push to a pull request cancels its older run.

**Releasing.** Pushing a tag such as `v1.1.0` starts the [release workflow](.github/workflows/release.yml). It first checks that the tag matches `version` in `package.json` and names a commit that `main` pointed to, then runs the full test workflow, and then waits for the maintainer to approve the `npm` deployment before it publishes to npm with [provenance](https://docs.npmjs.com/generating-provenance-statements) through [trusted publishing](https://docs.npmjs.com/trusted-publishers), so GitHub stores no npm token. Trusted publishing can only be set up for a package that exists, so the first release is manual. Reject the workflow's `npm` deployment, and publish from a fresh clone of the tag, so that nothing uncommitted ships, on a machine that can reach registry.npmjs.org: `git clone --depth 1 --branch v<version> https://github.com/andyzengmath/claude-code-on-copilot.git && cd claude-code-on-copilot`, then `npm login --registry https://registry.npmjs.org/` and `npm publish --access public`. Only the workflow can attach provenance, so the first release has none. Then, in the package's settings on npmjs.com, add a trusted publisher with the repository `andyzengmath/claude-code-on-copilot`, the workflow `release.yml` and the environment `npm`. For later releases, raise the version in a pull request with `npm version <version> --no-git-tag-version`, and change the release tag in this README's commands and download link to match, which a test checks; `main` takes changes only through pull requests. Once it is merged, tag `main` as GitHub has it, and push only the tag. Only repository admins can create release tags, and no one can move or delete them, so check first: run `git fetch origin` and check that `git show origin/main:package.json` shows the new version, then run `git tag v<version> origin/main && git push origin v<version>`. This tags `origin/main` rather than your local `main`, which can hold commits that GitHub doesn't have. A local `npm publish` runs `npm test` first, through `prepublishOnly`; the workflow skips that, because its test job has already run the suite. `publishConfig` sends the package to registry.npmjs.org even when your npm uses another registry.

<details>
<summary>Optional tests against an installed Claude Code</summary>

`scripts/test-claude-client.mjs` runs three offline integration fixtures against an already installed Claude Code binary when `CLAUDE_CODE_TEST_BINARY` is set: ordinary inference, WebSearch through provider search, and WebSearch through hosted search. Otherwise they explicitly skip, including in CI. These fixtures use the local proxy with injected model/search responses, not real Copilot or search-provider APIs.

Run just these fixtures with a binary available on your PATH:

```bash
CLAUDE_CODE_TEST_BINARY="$(command -v claude)" node --test scripts/test-claude-client.mjs
```

```powershell
$env:CLAUDE_CODE_TEST_BINARY = (Get-Command claude.exe -CommandType Application -ErrorAction Stop).Source
node --test scripts\test-claude-client.mjs
Remove-Item Env:CLAUDE_CODE_TEST_BINARY
```

Alternatively, set the variable to the full path of your installed executable. The ordinary inference fixture uses `--bare`; the WebSearch fixture deliberately uses non-bare mode to exercise Claude Code's actual nested search request, with hooks and MCP disabled. Each fixture runs Claude Code with a new temporary `CLAUDE_CONFIG_DIR`, deleted afterwards, and without inherited `ANTHROPIC_*`, `CLAUDE_CODE_USE_*` or `HTTP(S)_PROXY` settings, so it never touches your own Claude Code configuration. The WebSearch fixtures also check the search result that Claude Code passes to its model. Setting this variable also enables the fixtures during `npm test`; leave it unset for the default dependency-free run.

</details>

## License

MIT. See [LICENSE](LICENSE). This project began as a fork of [samarth777/claude-code-copilot](https://github.com/samarth777/claude-code-copilot) by Samarth; [NOTICE.md](NOTICE.md) has its history and acknowledgements.
