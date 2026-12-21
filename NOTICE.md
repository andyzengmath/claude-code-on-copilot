# Notice

## Project lineage

Claude Code on Copilot began as a fork of [samarth777/claude-code-copilot](https://github.com/samarth777/claude-code-copilot), created by Samarth ([@samarth777](https://github.com/samarth777)).

The original repository has had no commits since February 2026, and [samarth777/claude-code-copilot#6](https://github.com/samarth777/claude-code-copilot/pull/6), which offered this work upstream in July 2026, received no response. Development therefore continues here as an independent project under a new name, with the full commit history preserved. The previous fork, [andyzengmath/claude-code-copilot](https://github.com/andyzengmath/claude-code-copilot), is archived and keeps the earlier pull requests and their reviews.

## Acknowledgements

Thanks to Samarth for the original proxy and launcher that this project grew from. The MIT license and the original copyright notice are kept in [LICENSE](./LICENSE), which now names its author.

## GitHub Copilot use

This project uses your own GitHub Copilot access. Plan quotas, premium-request allowances and billing still apply, as do the [GitHub Copilot terms](https://docs.github.com/site-policy/github-terms/github-terms-for-additional-products-and-features#github-copilot) and [GitHub Acceptable Use Policies](https://docs.github.com/site-policy/acceptable-use-policies/github-acceptable-use-policies). Excessive automated or bulk use can trigger GitHub's abuse detection and restrict your Copilot access.

## GitHub sign-in

This project has no GitHub OAuth app of its own. Signing in uses the device flow of [OpenCode](https://github.com/anomalyco/opencode)'s public OAuth app (client ID `Ov23li8tweQw6odWQebz`), so GitHub's authorization page and your list of authorized apps name OpenCode, and an organization's or enterprise's policy for OpenCode applies to this proxy too. The app belongs to OpenCode's developers, not to this project. Copilot requests identify as VS Code Chat, through the `Editor-Version` and `Copilot-Integration-Id` headers that `COPILOT_EDITOR_VERSION` and `COPILOT_INTEGRATION_ID` set. `COPILOT_OAUTH_CLIENT_ID` selects another OAuth app, and the [README](README.md#quick-start) explains how to revoke access.
