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

Use `/ollama model` to choose the Ollama model. Claude's `/model` picker controls its native selection, which Claude Code uses for usage reports and the context window. Changing it leaves Ollama routing unchanged.

In **Full**, the Ollama bar shows the conversation model and its effort when available. In **Subagents**, the bar shows the native Claude model. Claude Code displays its own effort.

The bar counts active subagents once Ollama accepts their first request. It shows their model when it differs from the conversation model, for example **3 subagents · DeepSeek v4.1 Flash**. The count disappears when the last subagent finishes.

| Mode | Conversation | Subagents |
|---|---|---|
| **Full** | Selected Ollama model | Selected Ollama model |
| **Subagents** | Claude | Selected Ollama model |
| **Off** | Claude | Claude |

New chats inherit your last saved model, mode, and effort. These choices survive plugin reloads in memory. After a restart, chats with saved settings restore them. If a resumed chat has no saved settings, choose a mode before continuing. That keeps changes to new-chat defaults from sending an existing conversation to a different provider.

An in-app branch inherits the current chat’s settings. When you run `claude --resume ID --fork-session`, the plugin receives no parent chat ID, so the fork starts with Ollama **Off**. Choose a mode in the fork to save it for later.

**Full** checks the selected model at startup. **Subagents** waits until you start a subagent or open Ollama settings. **Off** makes no Ollama requests at startup.

Use `/ollama model` to browse local and cloud models. In Claude Desktop, opening Ollama settings refreshes the **Model** dropdown. If the list exceeds 64 options, choose **Search all models…** at the bottom of the dropdown. In the terminal, opening the searchable picker refreshes the list. If Ollama is offline, the bar shows the error and keeps your selection. Run `/ollama model` again to retry.

Choosing a model in the picker or with `/ollama model MODEL` checks it with Ollama, even when routing is **Off**. If the model is missing, unreachable, or lacks tool support, your chat and new-chat defaults keep their previous settings.

When you switch to a text-only model, the mod replaces earlier images and images from tools with text markers in the outgoing request. The originals stay in the chat. To send a new image, choose a model with vision support.

The mod keeps system prompts, tool definitions, and conversation history in memory only. Claude Code manages its own transcripts. In **Off** and **Subagents**, Claude continues its own conversations across plugin reloads. When switching back from Ollama, the mod uses the current chat to start a new Claude thread. If Claude Code omits the system prompt or tools after a reload, retry the message in the same chat.

A running subagent can resume when its tool results match its own transcript and its model and Ollama address are unchanged. If the mod cannot reconstruct the request, it stops before forwarding it to either provider. Rerun the affected subagent.

The settings panel shows the Ollama model and its supported effort options. The mode selector stays in the Ollama bar while settings are open. Select the X to close the panel. Request errors appear in the conversation. The bar shows settings and connection issues.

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
```

Ask Claude to use subagents normally. The plugin applies your selection to native Agent calls.

### Debug Ollama request failures

Run `claude --debug-file ./ollama-debug.log` and search for `Ollama failure:`. Each debug record contains only `requestId` from `X-Request-ID` and `responseBody`, with `null` for unavailable values. Bodies appear only in debug logs. Claude's default 10,000-character limit applies to each log entry, so oversized records are truncated. The configured API key and common credential fields are redacted; review logs for other sensitive text before sharing.

Claude-owned streams expose no body text, so their `responseBody` is `null`; the request ID is still included when available, including when a stream fails after its headers were accepted. Capturing those bodies requires Claude HTTP-layer support or Ollama server logs.

## Approve Ollama in managed settings

The bar shows **Claude answered instead of Ollama** when a chat or subagent expected to use Ollama gets an answer without a matching Ollama request. The warning clears after a successful Ollama turn.

One possible cause is Claude Code's organization guard (`cc-plugin-sec-default`). When the guard is active, only [organization-managed mods](https://code.claude.com/docs/en/plugins/mods/admin#install-your-organizations-mods-and-set-the-order) can route model requests. For a small Enterprise pilot, an administrator can copy the existing policy into a [group configuration](https://code.claude.com/docs/en/server-managed-settings#give-groups-different-settings) and enable Ollama for that group alone.

Ask an administrator to merge these entries into Claude Code's managed settings, keeping existing plugins and their order. This declares the Ollama marketplace, enables `ollama@ollama`, and loads it after user mods.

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
  },
  "appendPlugins": ["ollama@ollama"]
}
```

If your organization already uses a [marketplace allowlist](https://code.claude.com/docs/en/plugins/org#allowlist-with-strictknownmarketplaces), ask the administrator to append this GitHub repository to the existing `strictKnownMarketplaces` array. The allowlist controls installation. Routing still requires the managed settings above.

```json
{ "source": "github", "repo": "ollama/ollama-claude-mod" }
```

After the managed plugin loads, start a new Claude Code chat. Choose your model with `/ollama model MODEL`, then run `/ollama full`. Send a test prompt without sensitive data and check the Ollama server logs for a matching `POST /v1/messages` request.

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

Use Node.js 22.18 or later and a Claude Code CLI with `claude plugin test`. Run `npm ci`, then `npm test` to build and test the mod. Run `npm run validate` to check both the source and the packaged mod in `dist/ollama` with strict validation.

On a fresh checkout, `npm run typecheck` uses the CLI's built-in TypeScript declarations. Once Claude Code loads the local mod and generates `.claude-plugin/types/`, the command uses `tsc` with those local declarations. Keep the generated files out of Git.
