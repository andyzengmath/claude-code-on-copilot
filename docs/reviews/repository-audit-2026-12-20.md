# Audit: the whole repository at `a4ebbb2` (2026-12-20)

Audited on 2026-12-20 at `a4ebbb2`, `main` after PR #18. The fixes are in PRs #21 to #28, #30 and #31, and release 1.1.0 (#32) pins the README's commands to its tag; PR #14 and its follow-ups on `main` had already fixed three of the findings. Before merging, every fix PR, and the maintainer's PR #20, was reviewed again with the code-review skill.

## Method

The audit ran ql-deep-review at its CRITICAL tier, as in the [first review](hosted-web-search-deep-review.md) and the [re-review](hosted-web-search-re-review.md). The risk score was about 87: the whole repository, with credential, authentication and release code, and 45 files changed since the re-review.

- **Six reviewers, none of whom had seen the code before:**
  - correctness
  - security
  - tests, with mutation testing
  - architecture
  - an adversarial critic of what users experience
  - a second critic on a different model family, focused on protocol translation

  A synthesizer then merged their reports.
- **Leads.** Seven suspected problems were handed to the reviewers to confirm or refute:
  - the OAuth app sign-in uses;
  - the command name the CLI printed under npx;
  - a slow package test;
  - launcher failures reported on a Mac;
  - failure logs that said nothing useful;
  - the history sync's reach for npx users;
  - how connection renewal detects Node's own dispatcher.
- **Evidence checks.**
  - Every finding cites a file, a line range and an evidence type. None cites a file, line or symbol that doesn't exist at the audited commit, and none was suppressed.
  - The main reviewer reproduced the disputed findings:
    - five runtime probes through the gateway fixture;
    - live Copilot probes of tool calls without arguments and of replayed search history;
    - a GNU bash 3.2.57 build, to test the macOS launcher claim.
- **Review before merge.** Each fix PR got a second review with the code-review skill (severity-labelled findings, mutation runs). Its findings were fixed on the same branch before the merge, or in #30.

## Verdict

**APPROVE_WITH_COMMENTS.** 51 raw findings merged into 39 issues. The two critics voted REQUEST_CHANGES and the other four reviewers APPROVE_WITH_COMMENTS; the synthesizer voted REQUEST_CHANGES because of I-1, the only high-severity finding. I-1 was refuted at runtime, which left 38: 10 medium, 26 low and 2 informational, none critical or high.

**I-1, refuted:** the claim was that `launch.sh` exits on Apple's bash 3.2 when Claude Code gets no arguments, because of `"$@"` under `set -u`. Both a GNU bash 3.2.57 build and the new `macos` CI job (Apple's `/bin/bash` 3.2.57) pass every launcher test. An empty `"$@"` expands cleanly there; only an empty array aborts. So the eight launcher failures seen on the maintainer's Mac have another cause, which wasn't found.

**After fixes:** all 38 issues are fixed, or deliberately scoped as listed below.

## Issues and fixes

| Area | Issues | Fix |
|---|---|---|
| CI and tests | I-4 no macOS job, history-sync tests never run; I-5 slow package test; I-28 actions not pinned | #21 |
| macOS history sync | I-29 not reachable through npx; I-30 untested data-safety guards; I-31 interpreter path pinned to a version | #22 |
| Chat transport | I-36 tool calls without arguments handled two ways; I-37 replayed search history rejected; I-38 matched stop sequence reported as a normal finish; I-39 quadratic SSE decoding | #23 |
| Error mapping | I-32 catalog failures lost retry headers; I-33 unreadable error bodies became 502; I-34 search's in-stream errors became 502; I-35 queued hosted searches ignored a pause | #24 |
| Connection renewal | I-17 renewal untested through the proxy; I-18 renewal skipped silently with a proxy agent; I-22 GitHub search timeouts didn't renew. #14's follow-ups fixed I-19 and I-20, and #14 itself I-21. | #25 |
| Security and release | I-23 borrowed OAuth app not disclosed; I-24 `npx github:` runs the tip of `main`; I-27 releases from a working tree; I-26 credential files trusted whoever owns them; I-28 base image not pinned | #26; #32 pins the README's commands to the release tag |
| Logs and versions | I-14 failure logs without cause or request ID; I-15 stale proxies reused silently; I-16 misspelled settings ignored | #27 |
| CLI, npx and docs | I-7 wrong command names under npx; I-8 npx's prompt captured into the key; I-9 no way to switch accounts; I-10 untested CLI behavior; I-11 Git not listed; I-12 `/setup-copilot` unloadable; I-13 wrong container name; I-25 `bash.exe` from the current folder | #28; #35 extends I-25 to npx's `PATH` |
| Launcher | I-2 proxy output in Claude Code's screen; I-3 wrong PID in the Windows stop hint | #30 |
| Test speed | I-6 two long sequential test files on Windows | #31 |

## Found during the reviews before merge

- **#24:** a reused catalog failure repeated Copilot's original `retry-after` instead of the time left. A `retry-after: 0` turned the failure cache off.
- **#26:**
  - **Windows alias:** some Windows accounts appear in a file's permissions under an alias, so private files looked shared and were rewritten on every start.
  - **App override:** `COPILOT_OAUTH_CLIENT_ID` was ignored with a saved sign-in.
  - **Release workflow:** the tagged commit's own workflow could drop the release check, and intermediate commits of merged branches passed it. Publishing now needs an approved `npm` deployment, only admins can create `v*` tags, and the check accepts only commits `main` pointed to.
- **#27:**
  - **Crash at startup:** an Emacs lock file (`.#proxy.mjs`) crashed the build ID, and with it startup.
  - **Docker path:** misspelled settings went unreported there.
- **#28:**
  - **Docker sign-in:** a Docker proxy kept the previous sign-in after `auth --switch`, and the recreate step assumed a checkout. #30 now restarts such a container.
  - **Line endings,** found by CI while merging rather than by the review: GitHub's Windows runners checked scripts out with CRLF; `.gitattributes` now keeps them LF.
- **#30:**
  - **Log folder:** a log folder that couldn't be written stopped the launcher, where `main` started the proxy. The proxy now logs to a private temporary file, with a warning.
  - **Docker on every reuse:** the check for a stale Docker proxy ran Docker on every reuse, even of a Node proxy: 33 s per launch with an unreachable Docker endpoint. It also compared the host's file times with the Docker engine's clock, which on Docker Desktop is a VM's, so clock drift restarted the shared container on every launch, or never. The proxy now proves which sign-in it reads, and the launcher asks Docker only when that differs from the auth file it sees.
  - **Startup warnings:** the warnings of a proxy that the launcher started, such as a misspelled setting, went only to its log. The launcher now prints them.
- **#32:**
  - **First npm publish:** the steps for the manual first publish didn't say to publish from the tag, so an untracked or edited file could ship as 1.1.0 (I-27). They now say to publish from a fresh clone of the tag.
  - **zsh:** in macOS's default zsh, a pasted command's trailing `# comment` reaches the command as arguments. The README's commands have no comments now, and it says to quote the package in zsh with `EXTENDED_GLOB`.
  - **Release tags:** repository admins could still move or delete them. A second ruleset now stops everyone.
- **#20** (the maintainer's PR):
  - **Cost:** the transcript search re-walked every project folder on every 5-second run, up to 20 s per run, and resolved repository paths.
  - **Approval modes:** the approval-mode sync could overwrite a deliberate choice, turning a session set back to Manual into Auto.

## Scoped, not changed

- **Windows owner check:** on Windows the credential check covers who a file grants access to, not who owns it; reading the owner takes seconds. The README says to delete credential files you didn't create.
- **Env proxy agent:** it is not rebuilt after a timeout, since its settings are private. The proxy says so once and suggests a restart.
- **Import cycle:** `models.mjs` and `upstream.mjs` import each other. It is safe because they use each other only inside functions.
- **History sync's `effort`:** it still syncs between Desktop modes. Whether it should stay per mode, like the model, needs a check on a Mac.

## After the release: the review of 1.1.0

Two reviewers that hadn't worked on the release reviewed all of 1.1.0 (`a4ebbb2..v1.1.0`) with the code-review skill: one briefed with the requesting-code-review template, and Microsoft 365 Copilot's Code agent (GPT-6.3 Astra, effort xhigh). The main reviewer confirmed each of their 18 findings against the code, and #33 to #35 addressed them. Each fix PR was reviewed again with the code-review skill before its merge. Microsoft 365 Copilot then re-checked those fixes in its review task: 9 of its 12 findings were fixed and 3 only partly, with gaps in both of its blocking findings and four new smaller ones. #37 and #38 closed them. A further check confirmed those fixes, and found that #37 committed a first copy's approval baseline before the copy was published, plus five smaller issues; #39 and #40 fixed them. The check after that found more recovery paths in which a failed or restored first copy could still raise a mode. #41 fixed every reported case with one rule: when the sync can't confirm what happened to a first copy, it changes no approval mode and holds both sides until they agree. The final check found three more paths, each needing several unlikely steps: a recovery run skipped while the destination is absent, a cleanup stopped right after removing the staged file, and a restored record that matches the copy. They were tracked in #42, and #43 fixed them after 1.1.1: an abandoned first copy holds both modes even with nothing on the destination side, the cleanup saves that it saw the destination before it removes the staged file, and a first copy's mode is adopted only from the file the staged one became, in the same folder. #43's review found a fourth path, a first copy that failed before recording anything, and #43 closes it too: a session found on a side it was never seen on, with no mode baseline, holds both modes. #43 also moves the sync state to version 3, so that an older installed copy stops instead of recovering by weaker rules. 1.1.0's history sync raises modes in simpler versions of these cases. All of the rest was released in 1.1.1 (#36), and #43 in 1.1.2 (#45).

- **Security (#35, #38, #40):**
  - **npx and `PATH`.** npm put the current project's `node_modules/.bin`, and each parent's, first on the `PATH` that `launch` and `history-sync` passed on, so a project's own `claude`, `bash`, `node` or `docker` could run with the proxy key. I-25 had covered only a `bash.exe` in the current folder. The package now keeps those folders, empty entries and relative ones off the `PATH` of the programs it starts, and refuses a folder whose path contains the `PATH` separator.
  - **Credentials.** #26's credential notices didn't start with "Warning", so #30's launcher, which shows only such lines, hid them. Docker Desktop's mounts, which show mode 777, raised false alarms on every start. A credential file replaced while the proxy ran wasn't checked again, and a token in the npx command could reach messages. Permissions are now restricted through the file that was read. A read-only filesystem stays silent only for Docker's two credential mounts.
- **Sign-in mismatch (#35, #38):** the reviewers disagreed on it, and the maintainer decided. When the proxy proves it reads another sign-in and a restart can't fix that, the launcher now stops instead of starting Claude Code with another account. This applies to a proxy it reuses, one it starts, and one it restarts, which must then prove the current sign-in.
- **History sync (#33, #37, #39, #41):** an interrupted approval-mode write could turn a session set back to Manual into Auto. Mode writes, and the mode a session's first copy carries, are now recorded before they are published; a first copy's mode becomes the baseline only once the copy is. A dry run counts conflicts as a real run does.
- **Smaller (#34, #35, #38):**
  - hosted-search pauses apply per sign-in;
  - Docker reads an empty `WEBSEARCH_PROVIDER` as the proxy does;
  - tests no longer use the developer's own settings;
  - the release steps tag `origin/main`, and the release job installs an exact npm version when the one it has is too old;
  - a second proxy for another account needs its own `COMPOSE_PROJECT_NAME` and key file;
  - the launcher survives an unset `HOME`;
  - Opus 5.6 and Sonnet 5.6 are documented.
- **A launcher-started proxy survives its terminal closing (#35).** I-2's planned `nohup` wouldn't have helped, since Node resets an ignored SIGHUP; the launcher starts the proxy in its own process group instead.
- **Accepted trade-offs:**
  - **Credential files that other users can change** are restricted with a warning, not refused. On Ubuntu and Fedora the default umask makes older files group-writable by the user's own group. Restricting a file can't establish that its earlier contents were trustworthy; the README says to delete such a file unless you're sure of it.
  - **npx's own `node`.** npx starts the package command with the first `node` on its `PATH`, which the package can't control; the README says how to run it in a folder you don't trust.
  - **Mixed versions of the history sync.** A 1.1.0 copy, still installed, can carry pending entries in a way this version can't fully tell apart. Rerunning `--install` after an update removes the older copy. Since #43 the state is version 3, which 1.1.1 and older copies don't accept, so they stop until `--install` is rerun.
  - **The history sync's remaining recovery paths (#42).** Three multi-step cases of a failed or restored first copy could still raise an approval mode. 1.1.0 raises modes in simpler versions of them, so 1.1.1 shipped with them; #43 fixed them after the release.
  - **State from #37's unreleased code.** A first copy abandoned by #37, which committed its baseline early, isn't repaired. That code was on `main` for only a few hours and never released.
  - **One state save per approval-mode write.** This rewrites the whole state for each mode change, which is slow only when hundreds change at once. Saving them in one batch would leave every unwritten session held after a crash.
