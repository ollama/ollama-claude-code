# Ollama for Claude Code

Ollama models in Claude Code, in the terminal and Claude Desktop.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/ollama-claude-code-dark.png">
  <img alt="Claude Desktop and a terminal both using Kimi K3.1 Pro through Ollama in Full mode." src="docs/screenshots/ollama-claude-code.png">
</picture>

## Install

You need Claude Code v2.1.337 or later, a Claude account, and a local or remote Ollama server.

```sh
claude plugin install ollama --marketplace ollama/ollama-claude-code
```

## Usage

Run `/ollama model MODEL` to start using that model in **Full** mode. To browse local and cloud models, run `/ollama model` or click the model name in the Ollama bar or terminal welcome header.

Choosing a model in the picker also turns on **Full** for the chat and its subagents. To keep Claude in the main chat, switch to `/ollama subagent`.

Switch modes in the Ollama bar or with a command.

| Mode | Command | Chat | Subagents |
| --- | --- | --- | --- |
| **Subagents** (default) | `/ollama subagent` | Claude | Ollama |
| **Full** | `/ollama full` | Ollama | Ollama |
| **Off** | `/ollama off` | Claude | Claude |

By default, **Subagents** uses Inkling 2 Small and **Full** uses Kimi K3.1 Pro. Both run on Ollama Cloud. Once you choose a model, both modes use it.

When an Ollama model calls WebSearch, the search also runs through Ollama. Searches with domain allowlists or blocklists fail because Ollama cannot enforce those filters.

In the terminal, type to filter models and versions, use ↑ and ↓ to move, and press Enter to select or Esc to cancel. Open settings with `/ollama` or **…** in the bar.

Each chat remembers its mode, model, effort and Ollama address from the first turn. Changing the mode, model or effort also sets the defaults for new chats. Changing **Advanced → Ollama address** affects only the current chat. New chats use the address saved by earlier versions, then `OLLAMA_HOST`, then localhost.

Switching providers or servers within a chat can send earlier messages and tool results to the new destination. Start a fresh chat to keep that history separate.

## Uninstall

```sh
claude plugin uninstall ollama@ollama --keep-data
```

This keeps your saved settings.

<a name="approve-ollama-in-managed-settings"></a>

<details>
<summary>Managed installations</summary>

If your organization uses `cc-plugin-sec-default`, ask an administrator to [approve Ollama in managed settings](https://code.claude.com/docs/en/plugins/mods/admin#install-your-organizations-mods-and-set-the-order). Merge these entries with existing settings and preserve plugin order.

```json
{
  "extraKnownMarketplaces": {
    "ollama": {
      "source": { "source": "github", "repo": "ollama/ollama-claude-code" }
    }
  },
  "enabledPlugins": { "ollama@ollama": true },
  "appendPlugins": ["ollama@ollama"]
}
```

If you use `strictKnownMarketplaces`, also add the following entry to the [marketplace allowlist](https://code.claude.com/docs/en/plugins/org#allowlist-with-strictknownmarketplaces).

```json
{ "source": "github", "repo": "ollama/ollama-claude-code" }
```

</details>

<details>
<summary>Development</summary>

Use Node.js 22.18 or later and a Claude Code CLI that supports `claude plugin test`.

```sh
npm ci
npm test
npm run validate
```

To debug a failed request, run `claude --debug-file ./ollama-debug.log` and search for `Ollama failure:`. Check the log for sensitive data before sharing it.

</details>
