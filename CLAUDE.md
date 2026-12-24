# CLAUDE.md

Instructions for coding agents in this repository. Copilot CLI reads this file too.

## Microsoft 365 Copilot

Use `/m365-copilot-api` whenever possible, alongside your own work. Skip it if the skill isn't available.

- **Reviews:** have Copilot's Code agent review every change before it merges. For a branch, run `git fetch origin`, then `m365-copilot-api review origin/main...HEAD`. For a pull request, save its diff once to a private file outside the repository, `diff="$(mktemp)" && gh pr diff <number> > "$diff"`, check that file, send the same file with `m365-copilot-api review --stdin < "$diff"`, and delete it afterward, also when you don't send it. After fixing its findings, run `m365-copilot-api review --session <id>` on the same task, so that it says which are fixed.
- **Second opinions and research:** use `m365-copilot-api generate` for a quick second opinion, and `m365-copilot-api agent run` for research that needs web search, long inputs or attached files.
- **Check its findings:** confirm each one against the code before acting on it, as with any reviewer.
- **One call at a time:** never run calls in parallel or in a loop; Microsoft 365 throttles them.
- **No secrets:** never attach or send credentials, such as the Copilot sign-in file `.claude-copilot-auth.json`, the proxy key `.claude-copilot-proxy-key.json`, or `.env` files. Before sending a diff, check its added, removed and context lines: a change that deletes a committed credential still contains it. If a diff holds one, don't send it.
- **Clean up:** delete a task once its work is done, with `m365-copilot-api agent delete <id>`.
