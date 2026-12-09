// Rizo — Copyright (c) 2026 Chaitanya Aggarwal
// Licensed under the Apache License, Version 2.0, modified by the
// Commons Clause (no resale) — see LICENSE for the full terms.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as vscode from 'vscode';
import { executeTool, findSymbolPosition, runCheckCommand } from './tools';
import { createThread, saveThreadMessages } from '../storage/threadStore';

// The find_definition/find_references/call_hierarchy tools themselves
// need a real language server (vscode.commands.executeCommand) to do
// anything meaningful — not testable outside the actual extension
// host. findSymbolPosition is the one piece of real, non-trivial pure
// logic in that path (which occurrence of a name resolves), so it's
// what gets covered here directly.
describe('findSymbolPosition', () => {
  it('finds the first whole-word occurrence, not a substring match', () => {
    const text = 'const userCount = 1;\nfunction user() { return userCount; }';
    const pos = findSymbolPosition(text, 'user');
    // Line 0 has "userCount" (not a whole-word match for "user") before
    // line 1's actual whole-word "user" -- must not stop early on the
    // substring.
    expect(pos?.line).toBe(1);
  });

  it('respects word boundaries on both sides', () => {
    const text = 'myFunctionCall();\nfunction Call() {}';
    const pos = findSymbolPosition(text, 'Call');
    expect(pos?.line).toBe(1); // not the "Call" inside "myFunctionCall"
  });

  it('returns the correct character offset within the line', () => {
    const text = '  const target = 5;';
    const pos = findSymbolPosition(text, 'target');
    expect(pos?.character).toBe(text.indexOf('target'));
  });

  it('returns undefined when the symbol never appears', () => {
    expect(findSymbolPosition('const x = 1;', 'nonexistent')).toBeUndefined();
  });

  it('finds a $-prefixed identifier (jQuery convention) — a real, valid identifier character that plain regex \\b does not treat as one', () => {
    const text = 'function noop() {}\nconst $element = document.querySelector(".foo");';
    const pos = findSymbolPosition(text, '$element');
    expect(pos?.line).toBe(1);
    expect(pos?.character).toBe(text.split('\n')[1].indexOf('$element'));
  });

  it('treats a regex-special character in the symbol name literally, not as regex syntax', () => {
    // A symbol name is never itself a regex, but the search is
    // implemented with one -- a name containing a character that's
    // special in regex syntax must not change what gets matched.
    // "a.b" as a literal dotted name, not "a" + "any char" + "b".
    const text = 'const x = aXb;\nconst y = a.b;';
    const pos = findSymbolPosition(text, 'a.b');
    expect(pos?.line).toBe(1); // not the unrelated "aXb" on line 0
  });
});

// search_past_work is the one tool whose whole job is reading OTHER
// threads' stored history — real value only comes from testing it
// against real thread files on disk, not a mock. Uses threadStore.ts's
// own public API (createThread/saveThreadMessages) to build fixtures,
// the same way the real product creates them, rather than hand-writing
// the on-disk JSON shape.
describe('search_past_work', () => {
  let tmpDir: string;
  let context: any;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rizo-tools-test-'));
    context = {
      globalStorageUri: { fsPath: tmpDir },
      secrets: { get: async () => undefined, store: async () => {}, delete: async () => {} },
      globalState: { get: (_k: string, def: unknown) => def, update: async () => {} },
    };
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('finds a file touched in a different thread and excludes the current one', async () => {
    const other = createThread(context, 'Fix the auth bug');
    saveThreadMessages(context, other.id, [
      { role: 'user', content: 'fix the login bug' },
      { role: 'assistant', content: 'Fixed it.', touchedFiles: ['src/auth.ts'] },
    ]);
    const current = createThread(context, 'Unrelated chat');
    saveThreadMessages(context, current.id, [
      { role: 'user', content: 'also touches auth.ts' },
      { role: 'assistant', content: 'Done.', touchedFiles: ['src/auth.ts'] },
    ]);

    const result = await executeTool(context, 'search_past_work', JSON.stringify({ path: 'src/auth.ts' }), [], current.id);
    expect(result).toContain('Fix the auth bug');
    expect(result).not.toContain('Unrelated chat');
  });

  it('reports no record when the file was never touched anywhere', async () => {
    const t = createThread(context, 'Some chat');
    saveThreadMessages(context, t.id, [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello', touchedFiles: ['src/other.ts'] },
    ]);

    const result = await executeTool(context, 'search_past_work', JSON.stringify({ path: 'src/nonexistent.ts' }), []);
    expect(result).toContain('No record');
  });

  it('matches by path suffix and by basename, not only exact string equality', async () => {
    const t = createThread(context, 'Deep path thread');
    saveThreadMessages(context, t.id, [
      { role: 'user', content: 'edit it' },
      { role: 'assistant', content: 'done', touchedFiles: ['packages/api/src/routes/users.ts'] },
    ]);

    const suffixMatch = await executeTool(context, 'search_past_work', JSON.stringify({ path: 'src/routes/users.ts' }), []);
    expect(suffixMatch).toContain('Deep path thread');

    const basenameMatch = await executeTool(context, 'search_past_work', JSON.stringify({ path: 'users.ts' }), []);
    expect(basenameMatch).toContain('Deep path thread');
  });

  it('does not match an unrelated file that merely shares a basename in a different-enough path', async () => {
    // "config.ts" appearing under two completely unrelated top-level
    // dirs should still match by basename per the documented fallback —
    // this test exists to make that trade-off explicit, not to assert
    // it never happens. A real regression would be matching on a
    // substring with no path-boundary alignment at all.
    const t = createThread(context, 'Config thread');
    saveThreadMessages(context, t.id, [
      { role: 'user', content: 'edit config' },
      { role: 'assistant', content: 'done', touchedFiles: ['src/config.ts'] },
    ]);

    const noMatch = await executeTool(context, 'search_past_work', JSON.stringify({ path: 'src/configuration.ts' }), []);
    expect(noMatch).toContain('No record');
  });
});

describe('commands from the agent team', () => {
  // Every workspaceState flag on, so "Always Allow (this project)" is on.
  const alwaysAllowContext = { workspaceState: { get: () => true, update: async () => {} } } as any;
  const original = vscode.window.showInformationMessage;
  let asked: string[] = [];
  beforeEach(() => {
    asked = [];
    (vscode.window as any).showInformationMessage = async (message: string) => {
      asked.push(message);
      return undefined; // dialog dismissed
    };
  });
  afterEach(() => {
    (vscode.window as any).showInformationMessage = original;
  });

  it('always ask, naming the agent, even with Always Allow on', async () => {
    const result = await executeTool(alwaysAllowContext, 'run_command', JSON.stringify({ command: 'echo hi' }), [], undefined, undefined, undefined, 'QA Engineer');
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain('The QA Engineer agent wants to run this command');
    expect(asked[0]).toContain('echo hi');
    expect(result).toBe('User rejected running this command. Do not retry without asking why.');
  });

  it('show the hard-to-reverse warning first, naming the agent', async () => {
    const warned: string[] = [];
    const originalWarning = vscode.window.showWarningMessage;
    (vscode.window as any).showWarningMessage = async (message: string) => {
      warned.push(message);
      return undefined;
    };
    try {
      const result = await executeTool(alwaysAllowContext, 'run_command', JSON.stringify({ command: 'git reset --hard HEAD~3' }), [], undefined, undefined, undefined, 'Backend Engineer');
      expect(warned).toHaveLength(1);
      expect(warned[0]).toContain('The Backend Engineer agent wants to run a command that is hard to reverse');
      expect(asked).toEqual([]);
      expect(result).toBe('User rejected running this command. Do not retry without asking why.');
    } finally {
      (vscode.window as any).showWarningMessage = originalWarning;
    }
  });

  it('while a normal chat command with Always Allow on does not ask', async () => {
    await executeTool(alwaysAllowContext, 'run_command', JSON.stringify({ command: 'echo hi' }), []);
    expect(asked).toEqual([]);
  });
});

describe('runCheckCommand (release-gate checks)', () => {
  let dir: string;
  const originalFolders = vscode.workspace.workspaceFolders;
  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rizo-check-')));
    (vscode.workspace as any).workspaceFolders = [{ uri: { fsPath: dir } }];
  });
  afterEach(() => {
    (vscode.workspace as any).workspaceFolders = originalFolders;
    delete process.env.RIZO_TEST_API_KEY;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('runs in the workspace folder and reports the exit code and output', async () => {
    const r = await runCheckCommand('pwd; echo oops 1>&2; exit 3', 10);
    expect(r.exitCode).toBe(3);
    expect(r.output).toContain(dir);
    expect(r.output).toContain('oops');
    expect(r.timedOut).toBeUndefined();
    expect(r.stopped).toBeUndefined();
  });

  it('keeps secret environment variables from the check', async () => {
    process.env.RIZO_TEST_API_KEY = 'not-for-checks';
    const r = await runCheckCommand('echo "[${RIZO_TEST_API_KEY:-unset}]"', 10);
    expect(r.exitCode).toBe(0);
    expect(r.output).toContain('[unset]');
  });

  it('ends a check that runs past its own timeout', async () => {
    const r = await runCheckCommand('sleep 20', 1);
    expect(r.timedOut).toBe(true);
    expect(r.exitCode).not.toBe(0);
  }, 10_000);

  it('ends a check on Stop', async () => {
    const ac = new AbortController();
    const p = runCheckCommand('sleep 20', 30, ac.signal);
    setTimeout(() => ac.abort(), 200);
    const r = await p;
    expect(r.stopped).toBe(true);
  }, 10_000);
});
