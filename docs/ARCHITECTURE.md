# Architecture

How Rizo is put together, for contributors. Paths are relative to
`vscode-extension/`.

## How a message flows

```mermaid
graph TD
    You(("You, in the chat panel")) --> Webview["media/chat.js<br/><small>chat view (webview)</small>"]
    Webview <-->|postMessage| Panel["ui/chatPanel.ts<br/><small>the turn loop</small>"]

    Panel --> Prompt["prompt/<br/><small>skills, project notes, slash commands</small>"]
    Panel --> Routing["routing/<br/><small>task type, starting model, struggle detection</small>"]
    Panel --> Models["models/<br/><small>providers and model tiers</small>"]
    Panel --> Api["api/<br/><small>OpenRouter, Azure, Bedrock, catalog, pricing</small>"]
    Panel --> Tools["tools/<br/><small>file, search, command, navigation tools</small>"]
    Panel --> Mcp["mcp/<br/><small>MCP servers and their tools</small>"]
    Panel --> Agent["agent/<br/><small>attachments, checkpoints, summarizer</small>"]
    Panel --> Storage["storage/<br/><small>threads, usage totals</small>"]
    Tools --> Safety["safety/<br/><small>paths, commands, redaction, permissions</small>"]
    Mcp --> Safety

    Api -.HTTPS.-> Providers[("OpenRouter / Azure / Bedrock")]
    Tools -.-> Files[("Your workspace")]
    Mcp -.stdio / HTTPS.-> Servers[("Your MCP servers")]
```

One turn, step by step:

1. `chatPanel.ts` receives the message from the webview and loads the
   thread from `storage/threadStore.ts`.
2. `prompt/skillsLoader.ts` picks the base skill plus up to two
   specialist skills by keyword, and `prompt/projectInstructions.ts` adds
   `.rizo/instructions.md` if the user approved that version.
3. On a chat's first message, `routing/complexityEstimator.ts` may start
   it on a stronger model of the same provider.
4. The model is called through `api/` (streaming for OpenRouter and
   Azure). Rizo's tools, plus MCP tools outside Plan mode, are offered.
5. Each tool call is shown as a card, approved where needed, and run by
   `tools/tools.ts` or `mcp/mcpManager.ts`. File writes are snapshotted
   first by `agent/checkpoints.ts` so the reply can be undone.
6. The loop repeats until the model answers without a tool call or the
   user presses Stop. Usage is recorded in `storage/usageStore.ts`, and
   `routing/struggleDetector.ts` decides whether to offer a retry on a
   stronger model.

## Team mode

A turn in Team mode goes through `ui/chatPanel.ts` `runTeamTurn` instead
of the single-agent loop:

```mermaid
graph TD
    Request(("Your request")) --> Supervisor["Supervisor<br/><small>plans tasks (teamRun.ts parsePlan)</small>"]
    Supervisor --> Plan["Checked plan<br/><small>owners, dependencies, no cycles,<br/>mandatory reviews added</small>"]
    Plan --> Tasks["Tasks in dependency order<br/><small>a writer runs alone;<br/>read-only agents up to 4 at once</small>"]
    Tasks --> Reviews["Malware Protection and<br/>Cybersecurity reviews<br/><small>after every writer</small>"]
    Reviews -->|"if files changed or commands ran"| Gate["Release gate (gate.ts)<br/><small>scan, project checks, verifier</small>"]
    Gate --> Verdict{{"BLOCKED / CONDITIONAL /<br/>READY FOR HUMAN APPROVAL"}}
```

1. `team/agentDefinition.ts` loads `agents/*/agent.json` and `prompt.md`
   and validates them (known tools and skills, write paths, output
   contract). `agents/team-rules.md` is shared by every agent.
2. `team/teamRun.ts` asks the supervisor for a plan, checks it, adds the
   mandatory malware and security reviews, and runs the tasks: writers
   one at a time, readers in a pool of 4, the reviews after every writer
   has finished. Every task ends with exactly one outcome, and the cost
   limit is checked before each agent starts.
3. `team/runAgent.ts` runs one agent through `agent/agentLoop.ts` with
   its own prompt, skills and tools, refuses writes outside its write
   paths (again on the real path, after approval), and checks its JSON
   answer against its output contract. `team/teamSession.ts` connects
   that to `executeTool`, checkpoints and the chat view.
4. `team/gate.ts` scans the changed files, runs the checks from
   `.rizo/gate.json` (read by `team/gateFiles.ts`, allowed by
   `ui/trustPrompts.ts`), builds the evidence for the verifier and
   combines its verdict with fixed rules, which can only make it
   stricter.
5. The chat view draws the board from `teamEvent` messages in
   `media/chat.js`.

## Modules

| Folder | What it owns |
|---|---|
| `src/extension.ts` | Activation: commands, keybinding targets, CodeLens, autocomplete provider |
| `src/ui/` | The chat panel host, webview HTML, trust prompts (folders, project notes), Azure and Bedrock connect flows, TODO CodeLens |
| `media/` | The chat view itself: `chat.html`, `chat.css`, `chat.js` (strict CSP, nonce scripts) |
| `src/agent/` | Attachments, folder mentions, checkpoints and undo, turn tracking, history summarizing |
| `src/api/` | OpenRouter streaming client, Azure v1 client, Bedrock ConverseStream client (with its event-stream decoder), live model catalog, pricing |
| `src/models/` | The 10 OpenRouter providers and their model tiers, free-model fallback chains |
| `src/routing/` | Coding vs general task type, starting model and effort, struggle detection |
| `src/prompt/` | Skills loader and keywords, project instructions, slash commands |
| `src/tools/` | Tool definitions and execution, file search, plan checklist |
| `src/mcp/` | MCP protocol helpers, stdio and HTTP client, server manager and approvals |
| `src/team/` | Team mode: agent definitions, the team engine, running one agent, the chat glue, the release gate and its file reads |
| `src/editor/` | Inline edit and autocomplete |
| `src/safety/` | Path policy, command parsing and destructive-command detection, environment filtering, output redaction, dangerous-pattern scan, permission rules |
| `src/storage/` | Threads and usage totals in VS Code storage |
| `skills/` | Bundled engineering guidance in Markdown |
| `agents/` | Team mode agents: `agent.json` (tools, write paths, output contract) and `prompt.md` for each, plus `team-rules.md` |

## Design rules

- **Pure logic has no `vscode` import.** Anything that can be tested
  without the editor (parsing, policies, prompts, protocol code) lives in
  its own module with a `*.test.ts` next to it. Modules that need the
  editor are tested through `test/vscodeStub.ts` where practical.
- **Security checks live in `safety/`** and are called from every place
  that needs them, so there is one implementation of each rule.
- **The webview is untrusted UI.** It only sends intents; the extension
  validates every message (thread ids, models, paths) before acting.
- **No new runtime dependencies without a reason.** The MCP client, the
  Bedrock client and the shell tokenizer are written in-house to keep the
  supply chain small.
