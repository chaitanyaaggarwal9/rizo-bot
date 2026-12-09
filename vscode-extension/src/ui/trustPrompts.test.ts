// Rizo — Copyright (c) 2026 Chaitanya Aggarwal
// Licensed under the Apache License, Version 2.0, modified by the
// Commons Clause (no resale) — see LICENSE for the full terms.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as vscode from 'vscode';
import { approvedGateChecks } from './trustPrompts';

describe('approvedGateChecks', () => {
  const checks = [{ name: 'tests', command: 'npm test' }];
  const originalInfo = vscode.window.showInformationMessage;
  const originalShow = (vscode.window as any).showTextDocument;
  let store: Map<string, unknown>;
  let context: any;
  let asked: { message: string; detail: string }[];
  let answer: string | undefined;
  let opened: string[];
  beforeEach(() => {
    store = new Map();
    context = { workspaceState: { get: (k: string) => store.get(k), update: async (k: string, v: unknown) => void store.set(k, v) } };
    asked = [];
    opened = [];
    answer = undefined;
    (vscode.window as any).showInformationMessage = async (message: string, opts: { detail: string }) => {
      asked.push({ message, detail: opts.detail });
      return answer;
    };
    (vscode.window as any).showTextDocument = async (uri: { fsPath: string }) => void opened.push(uri.fsPath);
  });
  afterEach(() => {
    (vscode.window as any).showInformationMessage = originalInfo;
    (vscode.window as any).showTextDocument = originalShow;
  });

  it('asks once, listing the commands, and remembers yes for the same file', async () => {
    answer = 'Run them';
    expect(await approvedGateChecks(context, 'file-a', checks, '/w/.rizo/gate.json')).toBe(true);
    expect(asked).toHaveLength(1);
    expect(asked[0].detail).toContain('tests: npm test');
    expect(await approvedGateChecks(context, 'file-a', checks, '/w/.rizo/gate.json')).toBe(true);
    expect(asked).toHaveLength(1);
  });

  it('remembers no for the same file', async () => {
    answer = "Don't run them";
    expect(await approvedGateChecks(context, 'file-a', checks, '/w/.rizo/gate.json')).toBe(false);
    answer = 'Run them';
    expect(await approvedGateChecks(context, 'file-a', checks, '/w/.rizo/gate.json')).toBe(false);
    expect(asked).toHaveLength(1);
  });

  it('asks again, saying it changed, when the file changes', async () => {
    answer = 'Run them';
    await approvedGateChecks(context, 'file-a', checks, '/w/.rizo/gate.json');
    answer = "Don't run them";
    expect(await approvedGateChecks(context, 'file-b', checks, '/w/.rizo/gate.json')).toBe(false);
    expect(asked).toHaveLength(2);
    expect(asked[1].message).toContain('have changed');
  });

  it('does not run or remember when dismissed or when the file is opened', async () => {
    expect(await approvedGateChecks(context, 'file-a', checks, '/w/.rizo/gate.json')).toBe(false);
    answer = 'Open the file';
    expect(await approvedGateChecks(context, 'file-a', checks, '/w/.rizo/gate.json')).toBe(false);
    expect(opened).toEqual(['/w/.rizo/gate.json']);
    answer = 'Run them';
    expect(await approvedGateChecks(context, 'file-a', checks, '/w/.rizo/gate.json')).toBe(true);
    expect(asked).toHaveLength(3);
  });
});
