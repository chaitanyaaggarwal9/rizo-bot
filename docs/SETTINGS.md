# Settings and commands

Open settings with `Cmd+,` (`Ctrl+,`) and search for "Rizo". Settings
marked **user only** can't be set by a workspace, so a repository you
open can't change them.

## Permissions

| Setting | Default | Description |
|---|---|---|
| `rizo.permissions.autoApproveCommandPatterns` (user only) | `[]` | Regular expressions for commands that may run without asking. Each must match the **whole** command: `npm test` approves exactly `npm test`, `npm test( .*)?` also allows arguments. Commands that chain, pipe, substitute or redirect always ask, and destructive commands always ask. |
| `rizo.permissions.disabledTools` | `[]` | Tools that are never offered to the model, for example `["run_command"]`. |
| `rizo.permissions.passEnvironmentVariables` (user only) | `[]` | Commands and local MCP servers get your environment minus variables that usually hold credentials (`TOKEN`, `SECRET`, `PASSWORD`, `API_KEY`, prefixes such as `AWS_`, `AZURE_`, `GH_`). List names here to pass them anyway, for example `AWS_PROFILE`. |

## Limits

| Setting | Default | Description |
|---|---|---|
| `rizo.limits.maxStepsPerTurn` | `0` | Most tool-call steps one reply may take before Rizo pauses and asks you to say *continue*. `0` means no limit: a reply runs until the model is done or you press **Stop**. |
| `rizo.limits.maxTeamCostUsd` | `2` | In Team mode, once the team has spent this much (US dollars), no new agent starts; agents already working finish. Uses the provider's reported cost or Rizo's estimate. Models Rizo has no price for (Azure, Bedrock) count as $0. `0` means no limit. |
| `rizo.limits.maxOutputTokens` | `0` | Most tokens one model response may use. `0` means each model's own maximum. If your OpenRouter credit can't cover that, Rizo asks for what it can afford. |

## Release gate checks

Team mode's release gate runs the checks in your project's
`.rizo/gate.json` after you allow them. Rizo asks again whenever the file
changes.

```json
{
  "checks": [
    { "name": "Types", "command": "npx tsc --noEmit" },
    { "name": "Tests", "command": "npm test", "timeoutSeconds": 300 }
  ]
}
```

| Field | Meaning |
|---|---|
| `name` | A short label, unique in the file (at most 60 characters) |
| `command` | One line, at most 500 characters, run in the first workspace folder. Destructive commands are refused. |
| `timeoutSeconds` | Optional, 1 to 600. Default 120. |

At most 10 checks, and the file may be at most 8 KB. Any unknown field
or invalid entry makes Rizo skip the whole file and say why. A check
passes when its command exits with code 0.

## Agent write paths

Each Team mode agent that edits files has built-in write paths (Backend:
`src/**`, `api/**`, `server/**`; QA: tests; and so on), measured from the
top of the workspace folder. If your code lives elsewhere, add
`.rizo/team.json`:

```json
{
  "writePaths": {
    "backend": ["vscode-extension/src/**", "runtime/**"],
    "qa": ["vscode-extension/test/**"],
    "architect": ["docs/**", "README.md"]
  }
}
```

- Keys are agent ids from the extension's `agents/` folder. Only agents
  that edit files (architect, backend, devops, frontend, qa) can be given
  paths.
- At most 20 patterns per agent. `**` is any number of folders and `*`
  any characters within one name. Each pattern must start with a folder
  or file name (`packages/api/**`, `README.md`), not a wildcard. Patterns
  that leave the folder or point at protected or secret files
  (`.github`, `.vscode`, `.rizo`, `.env` and others) are refused, and
  those files stay off limits whatever the patterns say.
- Any invalid entry means Rizo ignores the whole file and says why.
- Rizo shows you the added paths and asks before using them, and asks
  again whenever the file changes. Changes in those paths follow your
  usual approvals, including Always Allow for edits.
- It is used only when one workspace folder is open.

## Editor features

| Setting | Default | Description |
|---|---|---|
| `rizo.inlineEdit.model` (user only) | `anthropic/claude-sonnet-5.5` | OpenRouter model for **Rizo: Edit Selection**. |
| `rizo.autocomplete.enabled` (user only) | `false` | Show suggestions as you type (`Tab` accepts). Each suggestion is a small paid request. |
| `rizo.autocomplete.model` (user only) | `google/gemini-3.5-flash-lite` | OpenRouter model for autocomplete. A fast, cheap model works best. |
| `rizo.todoCodeLens.enabled` | `true` | Show "Implement with Rizo" above TODO and FIXME comments. |
| `rizo.rizolang.checks` | `true` | Show Rizo Lang errors and audit warnings in `.rz` files as you type, using the project's own compiler (`npm install --save-dev rizolang`) after you allow it once per project. Runs only `rizolang audit`, which writes nothing. |

## MCP servers

`rizo.mcp.servers` (user only) maps a server name to its config. Names
use letters, digits, `-` and single `_` (at most 32 characters).

```json
"rizo.mcp.servers": {
  "github": {
    "command": "npx",
    "args": ["-y", "@modelcontextprotocol/server-github"],
    "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "..." }
  },
  "docs": {
    "url": "https://example.com/mcp",
    "headers": { "Authorization": "Bearer ..." }
  },
  "paused": { "command": "my-server", "disabled": true }
}
```

| Field | For | Meaning |
|---|---|---|
| `command`, `args` | Local | The program to start (no shell) and its arguments |
| `env` | Local | Extra environment variables, such as the server's token |
| `cwd` | Local | Working folder (default: the first workspace folder) |
| `url` | Remote | Streamable HTTP endpoint, https only (http only to localhost) |
| `headers` | Remote | Extra request headers, such as `Authorization` |
| `disabled` | Both | `true` keeps the entry but doesn't start it |

## Chat view

| Setting | Default | Description |
|---|---|---|
| `rizo.composer.sendKey` | `enter` | `enter` sends (Shift+Enter for a new line), or `ctrlEnter` sends with Ctrl/Cmd+Enter. |
| `rizo.view.focusMode` | `false` | Hide tool activity and show only your prompts and the final answers. |

## Commands

Run these from the Command Palette (`Cmd+Shift+P` / `Ctrl+Shift+P`).

| Command | What it does |
|---|---|
| Rizo: Open Chat | Opens the chat panel |
| Rizo: Change OpenRouter API Key | Replaces the stored key |
| Rizo: Edit Selection (`Cmd+Alt+K` / `Ctrl+Alt+K`) | Rewrites the selection, or writes code at the cursor |
| Rizo: Toggle Autocomplete | Turns suggestions on or off |
| Rizo: Connect / Disconnect Azure AI Foundry | Adds or removes your Azure endpoint, key and deployments |
| Rizo: Connect / Disconnect Amazon Bedrock | Adds or removes your Bedrock region, API key and models |
| Rizo: Add MCP Server | Guided setup that writes `rizo.mcp.servers` |
| Rizo: Show MCP Servers | Status and tools of each server, restart, reset "always allow" choices |
| Rizo: Manage Folder Access | Reviews and revokes folders outside the workspace that chats may use |
| Rizo: Reopen Closed Session | Restores the most recently deleted chat |
| Add File to Rizo Thread | Explorer and editor tab menu: attaches the file to the chat |
| Implement with Rizo | CodeLens on TODO and FIXME comments |
