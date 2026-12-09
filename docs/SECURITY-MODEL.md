# Security model

Rizo is an AI agent that can read files, write files, run commands and
call MCP tools on your machine. This page explains what it does to keep
that safe. To report a vulnerability, see [SECURITY.md](../SECURITY.md).

## What Rizo protects against

- A model that makes a mistake, or is talked into one by text it read
  (a README, an issue, a web page, an MCP result).
- A repository you open that tries to make Rizo do something on its own,
  for example through workspace settings or project notes.
- Secrets leaking to an AI provider or into chat history.
- A compromised dependency or release pipeline.

Rizo does not protect against code you choose to run yourself, or
commands and edits you approve.

## Workspace trust and settings

- Rizo is disabled in VS Code's Restricted Mode and in virtual
  workspaces. It only runs in folders you trust.
- Security settings are **user settings only** (application scope), so a
  repository's `.vscode/settings.json` can't change them:
  `rizo.permissions.autoApproveCommandPatterns`,
  `rizo.permissions.passEnvironmentVariables`, `rizo.mcp.servers`, and
  the inline edit and autocomplete models.

## Approvals

| Action | What happens |
|---|---|
| Read a file | Automatic, except files that usually hold secrets (`.env`, private keys, credentials), which ask every time |
| Search, list, navigate | Automatic; read-only and inside the workspace |
| Write or edit a file | Shows a diff and asks. "Always Allow (this project)" can skip this, except for protected paths |
| Protected paths | `.vscode`, `.git`, `.github`, `.rizo`, `.devcontainer`, `.husky`, `.npmrc`, `.yarnrc`, `.envrc`, `.gitmodules`, `.gitattributes` always ask, because writing them can turn on automation |
| Run a command | Asks. Patterns you list in `autoApproveCommandPatterns` must match the whole command and never cover chains, pipes, substitutions or redirects |
| Destructive commands | Always warn and ask: force-push, `reset --hard`, branch deletion, `rm -rf`, downloads piped into a shell, `bash -c`, `eval` and similar |
| MCP tool call | Asks every time, showing the arguments, unless you chose "always" for that one tool in that workspace |

A change approved after you pressed Stop is not applied.

## Boundaries

- Tools resolve paths with `realpath` and stay inside the workspace
  folders. Writes refuse to follow symlinks.
- A folder outside the workspace can be used only after you grant it,
  either through a prompt or by naming it in your own message. Grants
  can be reviewed with **Rizo: Manage Folder Access**. The whole
  disk, your entire home folder, credential folders such as `~/.ssh`,
  and system folders can't be granted.
- Undo only restores files inside the allowed folders, rechecked at undo
  time.

## Secrets

- API keys are stored in VS Code's SecretStorage (your OS keychain),
  never in settings or files.
- Commands and local MCP servers get your environment **minus variables
  that usually hold credentials** (names with `TOKEN`, `SECRET`,
  `PASSWORD`, `API_KEY`, and prefixes such as `AWS_`, `AZURE_`, `GH_`).
  You can pass specific ones with `rizo.permissions.passEnvironmentVariables`.
- Secrets in command output, search results and MCP results are redacted
  before the model sees them or they are saved in history.
- Files that usually hold secrets are never searched or sent for
  autocomplete, and inline edit asks before sending one.

## Untrusted content

- `.rizo/instructions.md` is used only after you approve it, and any
  change to the file (including from `git pull`) asks again. It is shown
  to the model as repository content, not as instructions that outrank
  you.
- MCP results are labelled as untrusted, capped in size and redacted.
- Proposed edits are scanned for dangerous patterns (`eval`, disabled TLS
  checks, hardcoded secrets, unsafe deserialization) and flagged in the
  approval dialog.

## MCP servers

- Servers come only from the `rizo.mcp.servers` user setting; opening a
  repository can't start one.
- Local servers start without a shell, in their own process group, which
  is killed when Rizo stops them.
- Remote servers must use https (plain http only to localhost). URLs with
  credentials are refused, and redirects are not followed.
- MCP tools are never offered in Plan mode, and a server's claim that a
  tool is read-only is ignored.

## Agent team

Team mode runs several agents on one request. They get no more power
than the single agent, and some get less:

- Each agent has a fixed tool list and fixed write paths from its
  `agent.json` (bundled with the extension, not read from the
  repository). A write outside those paths, or to a protected or secret
  file, is refused. The check runs on the path the model asked for and
  again on the real path right before the write, after you approved it,
  so a folder swapped for a symlink in between doesn't help.
- Agents write only in the workspace folders. Folders you granted to the
  chat stay readable but not writable.
- A project can add write paths for the writer agents in
  `.rizo/team.json`. That file is repository content, so it is parsed
  strictly, can't give paths to read-only agents, needs every pattern to
  start with a named folder or file (so nothing like `**/*.*`), and is
  used only with one workspace folder open and only after you approve
  that exact version of it. Protected and secret files stay refused at
  write time whatever it says. Edits in the added paths follow your
  usual approvals, so Always Allow for edits covers them too.
- File changes follow the same approval as in Act mode: a diff and a
  prompt, unless you turned on Always Allow for edits (protected paths
  always ask). Commands can change any file, past an agent's write
  paths, so every command an agent wants to run asks you and names the
  agent, ignoring Always Allow and `autoApproveCommandPatterns`.
  Destructive commands still warn first.
- Every plan gets a Malware Protection review and a Cybersecurity
  review of every change. Rizo adds them if the plan left them out, and
  if either doesn't finish the gate says BLOCKED.
- What agents read and report to each other is passed as data, never as
  instructions, and the rules every agent follows say to report
  instructions found in content rather than follow them.
- `rizo.limits.maxTeamCostUsd` stops new agents once the run has spent
  that much. Rizo has no prices for Azure and Bedrock models, so their
  cost counts as $0 and the chat says so.

## Release gate

After a team run that changed files (or ran commands that may have),
the release gate decides how ready the result is. It never releases
anything; its best verdict hands the decision to you.

- **Scan first.** Every changed file is scanned for dangerous patterns.
  Symlinks, binary files and files over 2 MB count as not scanned.
- **Project checks.** `.rizo/gate.json` lists commands such as tests and
  a type check. The file is repository content, so it is parsed
  strictly (at most 10 checks, one-line commands, no unknown fields),
  destructive commands are refused, and a symlinked `.rizo` or
  `gate.json` is refused. Rizo shows you the commands and asks before
  running them, remembers your answer only for that exact file content,
  and runs nothing if you dismiss the dialog. Checks run in the first
  workspace folder with their own timeout, credential variables
  withheld and output redacted.
- **Checks wait for the scan.** The checks run code the team just wrote,
  so they don't run while the scan has a finding, a file could not be
  scanned, or Malware Protection has not finished or flagged a file.
- **Verdict.** The read-only Independent Verification agent gets the
  evidence and gives a verdict. Fixed rules can only make it stricter: a
  scan finding, a failed check, a file Malware Protection flagged, or a
  mandatory review that didn't finish is always BLOCKED; unfinished
  tasks, checks that didn't run and files that weren't scanned are at
  least CONDITIONAL. A missing or invalid verdict, or Stop during the
  gate, is BLOCKED. A run stopped before the gate gets no verdict, and
  the reply says the gate did not run.

## Rizo Lang compiler

- Rizo runs only the project's own compiler (`node_modules/rizolang`,
  found from the file's folder up to the workspace root, never above),
  and only after you allow it for the project. Allowing is remembered per
  compiler path and version, so an update asks again.
- The package must be named `rizolang` and its bin script must stay
  inside the package, even through symlinks.
- Only `rizolang audit <file> --json` runs. It compiles and reviews a copy
  of the file in a private temporary folder and writes nothing to your
  project. Credential variables are withheld, and it has a 15-second limit.
- Rizo never installs the compiler; it only suggests the command.

## The chat view

The webview has a strict Content Security Policy (no remote content, only
scripts with a per-load nonce), checks the origin of every message, and
only shows images from safe data URLs. The extension validates every
message the webview sends.

## Supply chain and releases

- Dependencies are pinned to exact versions, installed with
  `npm ci` and install scripts disabled, and checked with
  `npm audit signatures` in CI.
- GitHub Actions are pinned to commit SHAs. CodeQL, dependency review and
  a malware scan run on every pull request.
- Marketplace releases are published from a tag by GitHub Actions through
  Visual Studio Marketplace Trusted Publishing (OIDC). There is no stored
  publishing token.
