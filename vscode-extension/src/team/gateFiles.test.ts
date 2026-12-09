// Rizo — Copyright (c) 2026 Chaitanya Aggarwal
// Licensed under the Apache License, Version 2.0, modified by the
// Commons Clause (no resale) — see LICENSE for the full terms.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MAX_SCANNED_FILE_BYTES, readChangedFile, readGateFile } from './gateFiles';

let ws: string;
beforeEach(() => {
  ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rizo-gate-')));
});
afterEach(() => {
  fs.rmSync(ws, { recursive: true, force: true });
});

describe('readGateFile', () => {
  it('finds no gate file in a project without .rizo or without gate.json', () => {
    expect(readGateFile(ws)).toEqual({ status: 'none' });
    fs.mkdirSync(path.join(ws, '.rizo'));
    expect(readGateFile(ws)).toEqual({ status: 'none' });
  });

  it('reads the gate file', () => {
    fs.mkdirSync(path.join(ws, '.rizo'));
    fs.writeFileSync(path.join(ws, '.rizo', 'gate.json'), '{"checks":[]}');
    expect(readGateFile(ws)).toEqual({ status: 'found', text: '{"checks":[]}', path: path.join(ws, '.rizo', 'gate.json') });
  });

  it('refuses a gate file that is a symlink', () => {
    fs.mkdirSync(path.join(ws, '.rizo'));
    fs.writeFileSync(path.join(ws, 'elsewhere.json'), '{}');
    fs.symlinkSync(path.join(ws, 'elsewhere.json'), path.join(ws, '.rizo', 'gate.json'));
    expect(readGateFile(ws).status).toBe('error');
  });

  it('refuses a .rizo folder that is a symlink', () => {
    const other = path.join(ws, 'other');
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, 'gate.json'), '{}');
    fs.symlinkSync(other, path.join(ws, '.rizo'));
    expect(readGateFile(ws)).toEqual({ status: 'error', error: '.rizo is not a folder' });
  });

  it('refuses a gate file over the size cap', () => {
    fs.mkdirSync(path.join(ws, '.rizo'));
    fs.writeFileSync(path.join(ws, '.rizo', 'gate.json'), 'x'.repeat(9 * 1024));
    expect(readGateFile(ws).status).toBe('error');
  });
});

describe('readChangedFile', () => {
  it('reads a text file', () => {
    fs.writeFileSync(path.join(ws, 'a.ts'), 'const a = 1;');
    expect(readChangedFile(path.join(ws, 'a.ts'))).toBe('const a = 1;');
  });

  it('says a deleted file is gone (null)', () => {
    expect(readChangedFile(path.join(ws, 'gone.ts'))).toBeNull();
  });

  it.each([
    ['binary', () => fs.writeFileSync(path.join(ws, 'f'), Buffer.from([1, 0, 2]))],
    ['too large', () => fs.writeFileSync(path.join(ws, 'f'), Buffer.alloc(MAX_SCANNED_FILE_BYTES + 1, 97))],
    ['a symlink', () => {
      fs.writeFileSync(path.join(ws, 'real'), 'x');
      fs.symlinkSync(path.join(ws, 'real'), path.join(ws, 'f'));
    }],
    ['a folder', () => fs.mkdirSync(path.join(ws, 'f'))],
  ])('cannot scan a file that is %s (undefined)', (_what, make) => {
    make();
    expect(readChangedFile(path.join(ws, 'f'))).toBeUndefined();
  });
});
