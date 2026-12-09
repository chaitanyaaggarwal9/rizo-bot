// Rizo — Copyright (c) 2026 Chaitanya Aggarwal
// Licensed under the Apache License, Version 2.0, modified by the
// Commons Clause (no resale) — see LICENSE for the full terms.

// Which built-in tools only read. Shared by plan mode (chatPanel.ts), which
// offers only these, and by the agent team (team/agentDefinition.ts), where
// read-only agents may list only these. No 'vscode' import.

export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'read_file',
  'search_files',
  'find_files',
  'list_directory',
  'find_definition',
  'find_references',
  'call_hierarchy',
  'search_past_work',
  'update_plan',
  'rizolang_check',
]);

// Tools that change files. A writer agent that lists one must also say
// which paths it may write (writePaths). run_command is not here: it can
// write anywhere, so writePaths can't bind it, and each command still
// needs the user's approval.
export const FILE_WRITE_TOOLS: ReadonlySet<string> = new Set(['write_file', 'edit_file']);

// Whether a write_file/edit_file call left the file unchanged: it failed,
// the user rejected it, or Stop came first (executeTool's results). Kept
// apart from the step loop's ok flag, which counts only errors: a
// rejection isn't the model failing. The chat view uses it to mark the
// change "not applied".
export function writeNotApplied(name: string, result: string): boolean {
  return FILE_WRITE_TOOLS.has(name) && /^(Error:|User rejected|Stopped:)/.test(result);
}
