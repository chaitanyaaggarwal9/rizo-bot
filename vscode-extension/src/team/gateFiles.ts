// Rizo — Copyright (c) 2026 Chaitanya Aggarwal
// Licensed under the Apache License, Version 2.0, modified by the
// Commons Clause (no resale) — see LICENSE for the full terms.

// Reads what the release gate (gate.ts) needs from disk: the project's
// .rizo/gate.json and the files the team changed. Both are read with
// readCapped: one handle, no symlink at the last step, a regular file
// under a size cap. Windows has no O_NOFOLLOW, so a symlink is also
// refused by lstat first.

function isSymlink(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false; // missing: the read reports it
  }
}

import * as fs from 'fs';
import * as path from 'path';
import { readCapped } from './agentDefinition';
import { MAX_GATE_FILE_BYTES } from './gate';

export const MAX_SCANNED_FILE_BYTES = 2 * 1024 * 1024;

export type GateFileRead = { status: 'none' } | { status: 'error'; error: string } | { status: 'found'; text: string; path: string };

// The project's gate file.
export function readGateFile(workspaceRoot: string): GateFileRead {
  return readRizoFile(workspaceRoot, 'gate.json', MAX_GATE_FILE_BYTES);
}

// A file in the project's .rizo folder (gate.json, team.json). .rizo itself
// must be a real folder and the file a regular file: a symlink could point
// Rizo at commands or paths from anywhere.
export function readRizoFile(workspaceRoot: string, name: string, max: number): GateFileRead {
  const dir = path.join(workspaceRoot, '.rizo');
  const file = path.join(dir, name);
  try {
    if (!fs.lstatSync(dir).isDirectory()) return { status: 'error', error: '.rizo is not a folder' };
  } catch (err: any) {
    return err?.code === 'ENOENT' ? { status: 'none' } : { status: 'error', error: err?.message ?? String(err) };
  }
  if (isSymlink(file)) return { status: 'error', error: `.rizo/${name} is a symlink` };
  try {
    return { status: 'found', text: readCapped(file, max), path: file };
  } catch (err: any) {
    if (err?.code === 'ENOENT') return { status: 'none' };
    if (err?.code === 'ELOOP') return { status: 'error', error: `.rizo/${name} is a symlink` };
    return { status: 'error', error: err?.message ?? String(err) };
  }
}

// A changed file's text for the scan: null if it no longer exists (the
// team deleted it), undefined if it can't be scanned (too large, binary,
// a symlink, unreadable).
export function readChangedFile(absPath: string): string | null | undefined {
  if (isSymlink(absPath)) return undefined;
  let text: string;
  try {
    text = readCapped(absPath, MAX_SCANNED_FILE_BYTES);
  } catch (err: any) {
    return err?.code === 'ENOENT' ? null : undefined;
  }
  return text.slice(0, 8192).includes('\u0000') ? undefined : text;
}
