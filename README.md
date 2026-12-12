# Ollama for Claude Code

Use local and cloud Ollama models in Claude Code, in the terminal and Claude Desktop.

## Install

Requires Claude Code v2.1.326 or higher, a working Claude account, and Ollama running locally or available at a remote address.

```sh
claude plugin install ollama --marketplace ollama/ollama-claude-mod
```

## Get started

New installs start in **Subagents** mode. Claude runs the conversation and **Inkling 2 Small** (`inkling-2-small:cloud`) runs its subagents. Until you pick a model, switching to **Full** selects **Kimi K3.1 Pro** (`kimi-k3.1-pro:cloud`) for both.

1. Run `/ollama` or select the three dots beside the mode picker to open Ollama settings.
2. Use the mode selector above the prompt to choose **Full** for Ollama in the conversation and subagents, or **Subagents** to keep Claude in the conversation.
3. To use the same Ollama model in either mode, choose it in settings or run `/ollama model MODEL`. An explicit choice stays selected when you switch modes, even if you picked the suggested model. Select **Off** whenever you want Claude for both roles.

The mod applies your Ollama model and effort when it sends a request to Ollama. Claude Code keeps the model selected for the chat or subagent and uses that selection for its own usage reports and context window. Use `/ollama model` to choose the Ollama model. Claude's `/model` picker controls Claude's native selection only. Changing it leaves Ollama routing unchanged. The Ollama bar shows the conversation model when Ollama is enabled. In **Subagents**, it can read Claude's initial effort from the current Desktop chat's saved selection before the first request. With **Off** selected, Claude's own status line shows the model and effort.

| Mode | Conversation | Subagents |
|---|---|---|
| **Full** | Selected Ollama model | Selected Ollama model |
| **Subagents** | Claude | Selected Ollama model |
| **Off** | Claude | Claude |

New chats inherit your last saved model, mode, and effort. Resuming an existing chat restores its own setup. With **Off** selected, startup makes no Ollama requests. Otherwise, startup checks just the selected model. Open `/ollama model` to browse and search local and cloud models. Some local models only report tool support when selected. If a model reports that it can’t run tools, the picker keeps your previous choice. Use **Advanced → Refresh** to reload the list.

The settings panel shows the Ollama model and its supported effort options. The mode selector stays in the status bar while settings are open. Select the X to close the panel. Errors remain visible when settings are closed.

Open **Advanced** for context length and the Ollama address. Context length defaults to **Auto**. It follows Ollama's running allocation, the model's configured context length or the cloud model's reported limit. When Ollama hasn't reported a size, the mod leaves the host limit alone. Choose a smaller limit under **Advanced** to cap the current model at this address. Select **Auto** to clear the override.

### Commands

Enter these in an interactive Claude Code session with the mod loaded.

```text
/ollama                   Open settings
/ollama model             Open the Ollama model picker
/ollama model MODEL       Use MODEL in both Ollama routing modes
/ollama full              Use Ollama for the conversation and its subagents
/ollama subagent          Use Ollama for subagents only
/ollama off               Select Off and keep the saved Ollama model
/ollama status            Show the current routing setup
```

Ask Claude to use subagents normally. The plugin applies your selection to native Agent calls.

### Debug Ollama request failures

Run `claude --debug-file ./ollama-debug.log` and search for `Ollama failure:`. Each debug record contains only `requestId` from `X-Request-ID` and `responseBody`, with `null` for unavailable values. Bodies appear only in debug logs. Claude's default 10,000-character limit applies to each log entry, so oversized records are truncated. The configured API key and common credential fields are redacted; review logs for other sensitive text before sharing.

Claude-owned streams expose no body text, so their `responseBody` is `null`; the request ID is still included when available, including when a stream fails after its headers were accepted. Capturing those bodies requires Claude HTTP-layer support or Ollama server logs.

## Approve Ollama in managed settings

When Claude Code's organization guard (`cc-plugin-sec-default`) is active, the Ollama plugin must be organization-managed to route model requests.

Ask an administrator to merge both entries below into Claude Code's managed settings. They declare the official Ollama marketplace and enable `ollama@ollama`. Claude Code verifies that the installed plugin comes from the declared marketplace.

```json
{
  "extraKnownMarketplaces": {
    "ollama": {
      "source": {
        "source": "github",
        "repo": "ollama/ollama-claude-mod"
      }
    }
  },
  "enabledPlugins": {
    "ollama@ollama": true
  }
}
```

After the managed plugin loads, start a new Code chat in Claude Desktop. Choose your model with `/ollama model MODEL`, then run `/ollama full`. Confirm **Full** with `/ollama status`. Send a prompt and check for a reply. If the request fails, the mod shows the error in the chat.

## Uninstall

Run Claude Code's plugin manager from your shell to uninstall the mod and keep your saved chat preferences.

```sh
claude plugin uninstall ollama@ollama --keep-data
```

The default scope is `user`. For a project or local install, run the command from that project with `--scope project` or `--scope local`. Omit `--keep-data` to delete the mod's saved data when you remove its last installation. Start a new Claude Code session or run `/reload-plugins` to apply the change.

## Run from the terminal

```sh
# Use your saved routing mode when the mod is enabled.
claude

# Skip the Ollama mod for this session.
claude --settings '{"enabledPlugins":{"ollama@ollama":false}}'
```

`ollama@ollama` identifies the `ollama` plugin in the `ollama` marketplace. Append `-p "your prompt"` to either command for a single response. In an interactive session with the mod loaded, `/ollama off` routes the conversation and its subagents to Claude and keeps the Ollama controls available.

If you start Claude Code with `ollama launch claude`, Ollama's launcher controls the model and connection. The mod stays inactive for that session.

## Development

Use Node.js 22.18 or later and a Claude Code CLI with `claude plugin test`. Run `npm ci`, then `npm test` to build the mod and run the plugin and script tests. Run `npm run validate` to check both the source and the packaged mod in `dist/ollama` with strict validation.

On a fresh checkout, `npm run typecheck` uses the CLI's built-in TypeScript declarations. Once Claude Code loads the local mod and generates `.claude-plugin/types/`, the command uses `tsc` with those local declarations. Keep the generated files out of Git.
