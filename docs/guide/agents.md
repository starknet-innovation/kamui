# Coding agents

Most Kamui integrations are now written with a coding agent in the loop: Claude Code, Cursor,
Codex or a bot of your own. This page is what to give the agent so it gets the integration right
the first time, and what Kamui's own repository gives agents that work on it.

## The docs as one file

The whole site is served as plain text, in the [llms.txt](https://llmstxt.org) convention:

- `/kamui/llms.txt`: the index, one line per page with its URL.
- `/kamui/llms-full.txt`: every page in reading order, with the type-checked snippets pasted
  in. About the size of a long article; one fetch holds all of it.

Paste the full URL of `llms-full.txt` into the agent's context, or point a documentation tool at
it. Both files are rebuilt with the site, so they never lag the pages.

## The skill

A [skill](https://agentskills.io) is a folder with a `SKILL.md` that an agent loads when the task
matches its description: here, integrating Kamui. It holds what agents most often get wrong (the
redirect by default, where the session key lives, that the account enforces the session, that
owner changes end sessions), the browser flow step by step, the sponsor route, bots and game
servers, the error codes and what to do for each, the words to show users, and a checklist to
run before saying the integration works.

It lives in the repository at [`skills/build-on-kamui`](https://github.com/starknet-innovation/kamui/tree/main/skills/build-on-kamui).
Install it into your project with the skills CLI, which writes it where your agent looks:

```sh
npx skills add starknet-innovation/kamui --skill build-on-kamui
```

Or copy the folder into your agent's skills directory (`.claude/skills/` for Claude Code; other
agents name theirs in their docs). Everything the skill says is also on this site; the skill is
the short version an agent can hold in context, with pointers back here.

The code the skill quotes comes from the snippets this site type-checks in CI, and a test in the
SDK checks that every function the skill names is one the SDK exports, so the skill cannot name
something that no longer exists.

## Working on Kamui itself

The repository has an [`AGENTS.md`](https://github.com/starknet-innovation/kamui/blob/main/AGENTS.md)
at its root: the layout, the commands CI runs per package, and the conventions a change has to
follow (English, no em dashes, verified claims, third-party notices, no secrets in fixtures). An
agent asked to change the keychain, the SDK or the contracts starts there.

## What to tell an agent anyway

The skill and the docs cover Kamui. Three things only you know:

- **Which keychain**, and on which network. The hosted keychains are `https://keychain.kamui.page` on mainnet and `https://sepolia.kamui.page` on Sepolia.
- **Your app's credentials**, kept in your server's environment, never in a file the agent commits. The skill tells the agent to read them from `KAMUI_APP_KEY` and `KAMUI_SPONSOR_TOKEN`.
- **Your preset's id**, if the app has a [reviewed preset](/guide/presets). With it, the keychain shows your contract and method names instead of addresses and selectors.
