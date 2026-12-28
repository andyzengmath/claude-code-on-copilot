#!/usr/bin/env bash

# Reuse a compatible proxy, or start Docker / a reusable Node process, then Claude Code.
# Usage: ./scripts/launch.sh [claude-code-args...]

set -euo pipefail
# Shell tracing would expose the key when it is captured or passed to the client.
set +x

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
PORT="${COPILOT_PROXY_PORT:-18080}"
HOST="${COPILOT_PROXY_HOST:-127.0.0.1}"
PROXY_PID=""
# Keep Compose's .env interpolation and direct Node startup on the probed address.
export COPILOT_PROXY_PORT="$PORT" COPILOT_PROXY_HOST="$HOST"

for dependency in node claude; do
    if ! command -v "$dependency" > /dev/null 2>&1; then
        echo "✗ Required command not found: $dependency" >&2
        exit 1
    fi
done
if ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)'; then
    echo "✗ Node.js 22 or newer is required." >&2
    exit 1
fi

# Resolve defaults through the same helper as auth/proxy (also correct for Git Bash).
credential_path() {
    node --input-type=module -e '
        import { resolve } from "node:path";
        import { pathToFileURL } from "node:url";
        const helpers = await import(pathToFileURL(process.argv[1]));
        process.stdout.write(resolve(helpers[process.argv[2]]()));
    ' "$SCRIPT_DIR/credentials.mjs" "$1"
}
if ! COPILOT_AUTH_FILE="$(credential_path authFilePath)" ||
   ! COPILOT_PROXY_KEY_FILE="$(credential_path proxyKeyFilePath)"; then
    echo "✗ Unable to resolve credential file paths." >&2
    exit 1
fi
export COPILOT_AUTH_FILE COPILOT_PROXY_KEY_FILE

# Create the key before Docker starts: both credential files are read-only mounts.
if ! API_KEY="$(node "$SCRIPT_DIR/proxy.mjs" --print-api-key)" || [ -z "$API_KEY" ]; then
    echo "✗ Unable to read/create the local proxy API key." >&2
    exit 1
fi
if [ ! -f "$COPILOT_AUTH_FILE" ]; then
    echo "✗ Not authenticated. Run authentication first:" >&2
    # The package command passes its own sign-in command. This script's path
    # can be an npx cache folder or, through Git Bash, one PowerShell can't use.
    if [ -n "${COPILOT_SIGN_IN_COMMAND:-}" ]; then
        printf '  %s\n' "$COPILOT_SIGN_IN_COMMAND" >&2
    else
        printf '  node %q\n' "$SCRIPT_DIR/auth.mjs" >&2
    fi
    exit 1
fi
# In Docker the proxy runs as root, which the owner check exempts, and it
# cannot restrict a file that Compose mounts read-only. So before Docker starts
# or restarts it, check the sign-in here as the proxy would; a Node proxy, new
# or reused, checks it itself.
check_sign_in() {
    node --input-type=module -e '
        import { pathToFileURL } from "node:url";
        const { readAuthCredential } = await import(pathToFileURL(process.argv[1]));
        await readAuthCredential(process.argv[2]).catch((error) => {
            console.error(`✗ ${error.message}`);
            process.exit(1);
        });
    ' "$SCRIPT_DIR/credentials.mjs" "$COPILOT_AUTH_FILE" || exit 1
}

CLIENT_HOST="$HOST"
case "$HOST" in
    0.0.0.0) CLIENT_HOST=127.0.0.1 ;;
    ::|'[::]') CLIENT_HOST=::1 ;;
esac
URL_HOST="$CLIENT_HOST"
if [[ "$URL_HOST" == *:* && "$URL_HOST" != \[*\] ]]; then URL_HOST="[$URL_HOST]"; fi
DIRECT_BASE_URL="http://$URL_HOST:$PORT"
DOCKER_BASE_URL="http://127.0.0.1:$PORT"
BASE_URL="$DIRECT_BASE_URL"

LEGACY_PROXY=false
# The build that the last proxy proven healthy reports, if any.
PROXY_BUILD=""
# "same" or "other" for the sign-in, "host" for a routing mismatch, or
# empty when the launcher can't compare the sign-ins.
PROXY_AUTH=""

# The proxy proves that it holds our key by answering a fresh nonce with an
# HMAC under the key, so the key is never sent to, and Claude Code is never
# pointed at, a listener that does not already hold it. The key reaches node
# through its environment: other local users can read command lines, not it.
healthy() {
    local status=0 answer
    answer="$(PROBE_URL="$1" PROXY_API_KEY="$API_KEY" PROBE_AUTH_FILE="$COPILOT_AUTH_FILE" node -e '
        const { createHash, createHmac, randomBytes, timingSafeEqual } = require("node:crypto");
        const http = require("node:http");
        setTimeout(() => process.exit(1), 4500).unref();
        const get = (path) => new Promise((resolve) => {
            const request = http.get(new URL(path, process.env.PROBE_URL), { timeout: 2000, agent: false }, (response) => {
                let text = "";
                response.setEncoding("utf8");
                response.on("data", (chunk) => { text += chunk; if (text.length > 4096) process.exit(1); });
                response.on("end", () => {
                    let body = null;
                    try { body = JSON.parse(text); } catch {}
                    resolve({ status: response.statusCode, body });
                });
            });
            request.on("timeout", () => request.destroy());
            request.on("error", () => process.exit(1));
        });
        const proves = (value, message) => {
            const expected = createHmac("sha256", process.env.PROXY_API_KEY).update(message).digest();
            const proof = Buffer.from(typeof value === "string" ? value : "", "hex");
            return proof.length === expected.length && timingSafeEqual(proof, expected);
        };
        (async () => {
            const nonce = randomBytes(16).toString("hex");
            let { status, body } = await get(`/health?nonce=${nonce}`);
            // Proxies from before the local API key answer only the exact path /health.
            if (status === 404) ({ status, body } = await get("/health"));
            if (status !== 200 || body?.status !== "ok" || body.provider !== "github-copilot") process.exit(1);
            if (body.api_key_required !== true) process.exit(2);
            if (!proves(body.key_proof, `claude-code-copilot health ${nonce}`)) process.exit(1);
            // Print the build the proxy reports, if any, for warn_if_other_build,
            // and whether it reads the sign-in in the auth file here.
            const build = typeof body.build !== "string" ? "" : /^[0-9a-f]{12}$/.test(body.build) ? body.build : "unknown";
            let auth = "";
            let data;
            try {
                data = require("node:fs").readFileSync(process.env.PROBE_AUTH_FILE);
            } catch {
                process.exit(4);
            }
            if (typeof body.auth_proof === "string") {
                const digest = createHash("sha256").update(data).digest("hex");
                auth = proves(body.auth_proof, `claude-code-copilot auth ${nonce} ${digest}`) ? "same" : "other";
            }
            // A stale Docker mount needs the existing restart path first.
            if (auth !== "other") {
                const { parseAuthCredential } = await import(require("node:url").pathToFileURL(process.argv[1]));
                let host;
                try {
                    host = parseAuthCredential(JSON.parse(data), process.env.PROBE_AUTH_FILE).githubHost ?? "github.com";
                } catch {
                    process.exit(3);
                }
                if (!proves(body.host_proof, `claude-code-copilot host ${nonce} ${host}`)) auth = "host";
                const reviewer = process.env.COPILOT_SAFEGUARDS_MODEL;
                if (auth !== "host" && reviewer && process.env.CLAUDE_CODE_AUTO_MODE_SERVER !== "0" &&
                    !proves(body.safeguards_proof, `claude-code-copilot safeguards ${nonce} ${reviewer}`)) process.exit(5);
            }
            process.stdout.write(`${build} ${auth}`, () => process.exit(0));
        })();
    ' "$SCRIPT_DIR/credentials.mjs" 2>/dev/null)" || status=$?
    if [ "$status" = 3 ]; then
        echo "✗ Invalid saved sign-in. Set COPILOT_GH_HOST to the intended GitHub host and run ${COPILOT_SIGN_IN_COMMAND:-node scripts/auth.mjs} --switch." >&2
        exit 1
    fi
    if [ "$status" = 4 ]; then
        echo "✗ Cannot read the sign-in in COPILOT_AUTH_FILE. Check the file path and permissions before reusing the proxy." >&2
        exit 1
    fi
    if [ "$status" = 5 ]; then
        echo "✗ The proxy on port $PORT cannot confirm the requested Auto mode reviewer. Restart it with COPILOT_SAFEGUARDS_MODEL set to the requested model, or recreate its Docker container." >&2
        exit 1
    fi
    PROXY_BUILD="${answer% *}"
    PROXY_AUTH="${answer##* }"
    if [ "$PROXY_AUTH" = host ]; then
        echo "✗ The proxy on port $PORT cannot confirm the saved GitHub host. Restart it with this version and the intended COPILOT_AUTH_FILE." >&2
        exit 1
    fi
    if [ "$status" = 2 ]; then LEGACY_PROXY=true; fi
    return "$status"
}

# A build ID is 12 hex digits; "unknown" comes from a scripts directory that
# could not be read, and cannot be compared.
is_build_id() {
    case "$1" in
        *[!0123456789abcdef]*) return 1 ;;
    esac
    [ "${#1}" -eq 12 ]
}

# A path as the user can paste it: C:/... in Git Bash and Cygwin, which PowerShell reads too.
shown() {
    if [[ "$OSTYPE" == msys* || "$OSTYPE" == cygwin* ]] && cygpath -m "$1" 2>/dev/null; then return; fi
    printf '%s' "$1"
}

# A reused proxy keeps running the code it started with, for example from
# before a git pull or a newer npx install. Say so, and how to restart it:
# the launcher doesn't restart a proxy that other sessions may be using for that.
warn_if_other_build() {
    local build
    build="$(node --input-type=module -e '
        import { pathToFileURL } from "node:url";
        const { BUILD } = await import(pathToFileURL(process.argv[1]));
        process.stdout.write(BUILD);
    ' "$SCRIPT_DIR/version.mjs" 2>/dev/null)" || return 0
    # A proxy from before build IDs reports none at all.
    if ! is_build_id "$build" || [ "$PROXY_BUILD" = "$build" ]; then return 0; fi
    if [ -n "$PROXY_BUILD" ] && ! is_build_id "$PROXY_BUILD"; then return 0; fi
    if [ -n "$PROXY_BUILD" ]; then
        echo "Warning: the proxy on port $PORT runs build $PROXY_BUILD, not this launcher's build $build." >&2
    else
        echo "Warning: the proxy on port $PORT reports no build, so it is older than this launcher (build $build)." >&2
    fi
    echo "  A proxy keeps running the code it started with. To use this version, restart it:" >&2
    docker_recreate_command
    echo "    Node:    stop the node process that serves port $PORT, then run this launcher again" >&2
}

# How to rebuild and recreate this project's Docker proxy with this launcher's settings.
docker_recreate_command() {
    printf '    Docker:  COPILOT_AUTH_FILE=%q COPILOT_PROXY_KEY_FILE=%q COPILOT_PROXY_PORT=%q \\\n' \
        "$COPILOT_AUTH_FILE" "$COPILOT_PROXY_KEY_FILE" "$PORT" >&2
    # Compose passes the package command's sign-in to the proxy, which names it in errors.
    if [ -n "${COPILOT_SIGN_IN_COMMAND:-}" ]; then
        printf '               COPILOT_SIGN_IN_COMMAND=%q \\\n' "$COPILOT_SIGN_IN_COMMAND" >&2
    fi
    # A second proxy in Docker needs a Compose project of its own: under the
    # first one's, this would recreate the first proxy's container.
    if [ -n "${COMPOSE_PROJECT_NAME:-}" ]; then
        printf '               COMPOSE_PROJECT_NAME=%q \\\n' "$COMPOSE_PROJECT_NAME" >&2
    fi
    printf '               docker compose -f %q up -d --build --force-recreate --no-deps proxy\n' "$PROJECT_DIR/docker-compose.yml" >&2
}

# The proxy proved that it doesn't read the sign-in that COPILOT_AUTH_FILE
# holds. Compose mounts the auth file by itself, so a running container keeps
# reading the file that a new sign-in replaced until it restarts. Restart this
# project's container if it is the proxy on this port and mounts this file.
# Otherwise, or if that doesn't help, stop with the steps to fix it, rather
# than start Claude Code with another account; any other proxy stays as it is.
use_current_sign_in() {
    local id="" mounted file stale
    file="$(shown "$COPILOT_AUTH_FILE")"
    echo "The proxy on port $PORT doesn't read the sign-in in $file; checking whether it is this project's Docker container..."
    if command -v docker > /dev/null 2>&1; then
        id="$(cd "$PROJECT_DIR" && docker compose ps -q proxy 2>/dev/null | head -n 1)" || id=""
    fi
    # Succeeds for a running container that publishes this port, and prints
    # the auth file it mounts if that is another file.
    if [ -z "$id" ] || ! mounted="$(docker inspect "$id" 2>/dev/null | node -e '
        const path = require("node:path");
        const [container] = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
        const serves = (container.NetworkSettings.Ports?.["18080/tcp"] ?? []).some((binding) => binding.HostPort === process.argv[1]);
        if (!container.State.Running || !serves) process.exit(1);
        const source = container.Mounts?.find((mount) => mount.Destination === "/run/secrets/copilot-auth.json")?.Source ?? "";
        const same = (file) => process.platform === "win32" ? path.resolve(file).toLowerCase() : path.resolve(file);
        if (!source || same(source) !== same(process.argv[2])) process.stdout.write(source || "no auth file");
    ' "$PORT" "$COPILOT_AUTH_FILE" 2>/dev/null)"; then
        echo "✗ The proxy on port $PORT reads another sign-in, and it isn't this project's Docker container, so the launcher leaves it as it is." >&2
        echo "  Restart or recreate that proxy with COPILOT_AUTH_FILE set to $file, or set COPILOT_AUTH_FILE to the file it reads; then run the launcher again." >&2
        exit 1
    fi
    if [ -n "$mounted" ]; then
        echo "✗ This project's Docker proxy reads $mounted, so restarting it wouldn't help." >&2
        echo "  Run the launcher again with COPILOT_AUTH_FILE set to that file, or recreate the proxy with $file first:" >&2
        docker_recreate_command
        exit 1
    fi
    check_sign_in
    echo "It is, and it still reads the auth file from before a new sign-in replaced it; restarting it..."
    if (cd "$PROJECT_DIR" && docker compose restart proxy) && wait_ready; then
        stale="✗ After its restart, the Docker proxy still doesn't read the sign-in in $file. See: docker compose logs proxy, in $(shown "$PROJECT_DIR")"
    elif healthy "$BASE_URL"; then
        stale="✗ The Docker proxy could not be restarted, so it still reads the auth file from before a new sign-in replaced it."
    else
        echo "✗ The Docker proxy did not become ready after its restart. See: docker compose logs proxy, in $(shown "$PROJECT_DIR")" >&2
        exit 1
    fi
    # It proved another sign-in, so only proof of this one will do now.
    if [ "$PROXY_AUTH" = same ]; then
        echo "✓ The Docker proxy reads the current sign-in"
        return 0
    fi
    if [ "$PROXY_AUTH" = other ]; then
        echo "$stale" >&2
        echo "  Recreate it, then run the launcher again:" >&2
    else
        echo "✗ The launcher can't confirm that the Docker proxy now reads the sign-in in $file: it can't read that file, or the proxy doesn't say which sign-in it reads." >&2
        echo "  Check that you can read that file, or recreate the proxy, then run the launcher again:" >&2
    fi
    docker_recreate_command
    exit 1
}

# Detect an occupied port even when HTTP health is broken, old, or not HTTP at all.
port_open() {
    node -e '
        const net = require("node:net");
        const socket = net.connect({host: process.argv[1].replace(/^\[|\]$/g, ""), port: Number(process.argv[2])});
        socket.setTimeout(1000);
        socket.on("connect", () => { socket.destroy(); process.exit(0); });
        socket.on("error", () => process.exit(1));
        socket.on("timeout", () => { socket.destroy(); process.exit(1); });
    ' "$1" "$PORT" 2>/dev/null
}
incompatible_service() {
    if [ "$LEGACY_PROXY" = true ]; then
        echo "✗ Port $PORT is used by an older claude-code-copilot proxy that accepts requests without an API key." >&2
        echo "  Stop it, then run this launcher again to start the current version:" >&2
        echo "    Docker:  docker rm -f claude-copilot-proxy" >&2
        echo "    Node:    stop the node scripts/proxy.mjs process that listens on port $PORT" >&2
    else
        echo "✗ Port $PORT is already in use by an incompatible service or a proxy with a different local key." >&2
        echo "  Restart that proxy with this version and its local key, or choose COPILOT_PROXY_PORT." >&2
    fi
    echo "  No existing process or container has been stopped." >&2
}
wait_ready() {
    local deadline=$((SECONDS + 30))
    while (( SECONDS < deadline )); do
        if [ -n "$PROXY_PID" ] && ! kill -0 "$PROXY_PID" 2>/dev/null; then return 1; fi
        if healthy "$BASE_URL"; then return 0; fi
        sleep 0.2
    done
    return 1
}
cleanup() {
    if [ -n "$PROXY_PID" ]; then
        # Only a failed/incomplete startup is eligible; a ready proxy may be shared.
        if kill -0 "$PROXY_PID" 2>/dev/null; then
            echo "Stopping launcher-owned proxy..."
            kill "$PROXY_PID" 2>/dev/null || true
            for ((i = 0; i < 20; i++)); do
                if ! kill -0 "$PROXY_PID" 2>/dev/null; then break; fi
                sleep 0.1
            done
            if kill -0 "$PROXY_PID" 2>/dev/null; then kill -KILL "$PROXY_PID" 2>/dev/null || true; fi
        fi
        wait "$PROXY_PID" 2>/dev/null || true
        PROXY_PID=""
    fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if healthy "$BASE_URL"; then
    if [ "$PROXY_AUTH" = other ]; then use_current_sign_in; fi
    echo "✓ Reusing compatible proxy on port $PORT"
    warn_if_other_build
elif port_open "$CLIENT_HOST"; then
    incompatible_service
    exit 1
else
    DOCKER_READY=false
    if command -v docker > /dev/null 2>&1 && docker info > /dev/null 2>&1 &&
       docker compose version > /dev/null 2>&1; then
        BASE_URL="$DOCKER_BASE_URL"
        if healthy "$BASE_URL"; then
            DOCKER_READY=true
            if [ "$PROXY_AUTH" = other ]; then use_current_sign_in; fi
            echo "✓ Reusing compatible proxy on port $PORT"
            warn_if_other_build
        elif port_open 127.0.0.1; then
            incompatible_service
            exit 1
        else
            # Compose passes the container only the variables it maps, so the
            # proxy there never sees a misspelled setting: warn about it here.
            node --input-type=module -e '
                import { pathToFileURL } from "node:url";
                const { misspelledSettings } = await import(pathToFileURL(process.argv[1]));
                for (const warning of misspelledSettings()) console.error(warning);
            ' "$SCRIPT_DIR/config.mjs" || true
            check_sign_in
            echo "Starting proxy via Docker..."
            if (cd "$PROJECT_DIR" && docker compose up -d --build --no-deps proxy); then
                if wait_ready; then
                    DOCKER_READY=true
                    # As with a proxy it reuses: the one that answers can read another
                    # sign-in, such as a proxy that took the port first.
                    if [ "$PROXY_AUTH" = other ]; then use_current_sign_in; fi
                    echo "✓ Proxy running in Docker"
                else
                    echo "✗ Docker proxy did not become ready within 30 seconds." >&2
                fi
            else
                echo "✗ Docker startup failed." >&2
            fi
        fi
    fi
    if [ "$DOCKER_READY" != true ]; then
        # A failed Docker start may still own the published port. Do not race it.
        if port_open 127.0.0.1 || port_open "$CLIENT_HOST"; then
            incompatible_service
            exit 1
        fi
        BASE_URL="$DIRECT_BASE_URL"
        # The proxy outlives the launcher and serves other sessions, so it logs
        # to a file. In this terminal, its lines would land in Claude Code's
        # screen, and a command capturing the launcher's output would wait for it.
        # The XDG spec says to ignore a relative XDG_STATE_HOME.
        if [[ "$OSTYPE" == msys* || "$OSTYPE" == cygwin* ]] && [ -n "${LOCALAPPDATA:-}" ]; then
            LOG_DIR="$(cygpath -u "$LOCALAPPDATA")/claude-code-on-copilot"
            LOG_SETTING=LOCALAPPDATA
        else
            # Without HOME either, as in some services, the temporary file below takes over.
            case "${XDG_STATE_HOME:-}" in
                /*) LOG_DIR="$XDG_STATE_HOME/claude-code-on-copilot" ;;
                *) LOG_DIR="${HOME:+$HOME/.local/state/claude-code-on-copilot}" ;;
            esac
            LOG_SETTING=XDG_STATE_HOME
        fi
        # One file per port: proxies on other ports can run at the same time.
        PROXY_LOG="$LOG_DIR/proxy-$PORT.log"
        # Keep one earlier log: a proxy that starts after the file passed 10 MiB begins a new one.
        if [ -n "$LOG_DIR" ] && [ -f "$PROXY_LOG" ] && [ "$(wc -c < "$PROXY_LOG")" -gt 10485760 ]; then mv -f "$PROXY_LOG" "$PROXY_LOG.1" 2>/dev/null || true; fi
        # Private: the log names the models used and, with COPILOT_LOG_SEARCH_QUERIES=1, the searches.
        if [ -n "$LOG_DIR" ] && (umask 077 && mkdir -p "$LOG_DIR" && : >> "$PROXY_LOG") 2>/dev/null; then
            # The umask covers only a new folder or file. Git Bash keeps Windows' permissions.
            [[ "$OSTYPE" == msys* || "$OSTYPE" == cygwin* ]] || chmod go-rwx "$LOG_DIR" "$PROXY_LOG" 2>/dev/null || true
        else
            # The file only keeps the proxy's lines out of Claude Code's screen, so it is no reason to stop.
            if [ -n "$LOG_DIR" ]; then LOG_PROBLEM="cannot write to $(shown "$LOG_DIR")"; else LOG_PROBLEM="HOME is not set"; fi
            if ! PROXY_LOG="$(mktemp "${TMPDIR:-/tmp}/claude-code-on-copilot-proxy-$PORT.XXXXXX")"; then
                echo "✗ Cannot create the proxy's log file in ${TMPDIR:-/tmp}, and $LOG_PROBLEM." >&2
                exit 1
            fi
            echo "Warning: $LOG_PROBLEM, so the proxy logs to $(shown "$PROXY_LOG"); set $LOG_SETTING to choose another folder." >&2
        fi
        LOG_SHOWN="$(shown "$PROXY_LOG")"
        LOG_START="$(wc -c < "$PROXY_LOG")"
        echo "Starting proxy with Node.js..."
        # Other sessions may use this proxy, so it runs in a process group of its
        # own, which the SIGHUP that closing this terminal sends to the launcher's
        # job, and Ctrl+C or Ctrl+Z there, don't reach. nohup wouldn't do: Node.js
        # resets an ignored SIGHUP at startup. $! is still node's PID.
        set -m
        node "$SCRIPT_DIR/proxy.mjs" < /dev/null >> "$PROXY_LOG" 2>&1 &
        PROXY_PID=$!
        set +m
        if ! wait_ready; then
            echo "✗ Proxy failed to start or did not become ready within 30 seconds." >&2
            # What the proxy logged during this attempt says why.
            tail -c "+$((LOG_START + 1))" "$PROXY_LOG" | tail -n 20 >&2 || true
            echo "  Its log: $LOG_SHOWN" >&2
            exit 1
        fi
        # The proxy it started answers with another sign-in, for example because the
        # auth file changed while it started: stop it rather than use another account.
        if [ "$PROXY_AUTH" = other ]; then
            echo "✗ The proxy that the launcher started on port $PORT doesn't read the sign-in in $(shown "$COPILOT_AUTH_FILE"), so the launcher stops it rather than start Claude Code with another account. Run the launcher again." >&2
            exit 1
        fi
        # Startup warnings, such as a misspelled setting, are for the user, not only for the log.
        tail -c "+$((LOG_START + 1))" "$PROXY_LOG" | grep '^Warning' >&2 || true
        echo "✓ Proxy started (PID: $PROXY_PID)"
        echo "  It remains available for other sessions. Stop it from Bash with: kill $PROXY_PID"
        # Git Bash's PIDs are its own; PowerShell knows the proxy by its Windows PID.
        if [[ "$OSTYPE" == msys* || "$OSTYPE" == cygwin* ]] && read -r WINPID 2>/dev/null < "/proc/$PROXY_PID/winpid"; then
            echo "  From PowerShell: Stop-Process -Id $WINPID"
        fi
        echo "  Its log: $LOG_SHOWN"
        PROXY_PID=""
    fi
fi

echo "Starting Claude Code via Copilot..."
echo ""

AUTO_MODE_SERVER_DEFAULT=0
if [ -n "${COPILOT_SAFEGUARDS_MODEL:-}" ]; then AUTO_MODE_SERVER_DEFAULT=1; fi

# Interactive Claude Code uses ANTHROPIC_API_KEY only after a prompt that
# defaults to No; ANTHROPIC_AUTH_TOKEN needs no prompt and overrides a claude.ai
# login. An inherited API key would bring the prompt back, so it is unset.
ANTHROPIC_BASE_URL="$BASE_URL" \
ANTHROPIC_AUTH_TOKEN="$API_KEY" \
CLAUDE_CODE_AUTO_MODE_SERVER="${CLAUDE_CODE_AUTO_MODE_SERVER:-$AUTO_MODE_SERVER_DEFAULT}" \
env -u ANTHROPIC_API_KEY claude "$@"
