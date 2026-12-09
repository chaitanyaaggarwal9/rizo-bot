// Rizo — Copyright (c) 2026 Chaitanya Aggarwal
// Licensed under the Apache License, Version 2.0, modified by the
// Commons Clause (no resale) — see LICENSE for the full terms.

import { describe, expect, it } from 'vitest';
import { writeNotApplied } from './toolAccess';

describe('writeNotApplied', () => {
  it.each([
    'Error: old_string not found in a.ts. No changes made.',
    'User rejected this change. Do not retry the same edit without asking why.',
    'Stopped: the user stopped this turn, so this change was not applied.',
  ])('is true for a write that changed nothing: %s', (result) => {
    expect(writeNotApplied('write_file', result)).toBe(true);
    expect(writeNotApplied('edit_file', result)).toBe(true);
  });

  it('is false for a write that happened', () => {
    expect(writeNotApplied('write_file', 'Wrote a.ts (created).')).toBe(false);
    expect(writeNotApplied('edit_file', 'Edited a.ts.')).toBe(false);
  });

  it('is false for tools that are not writes', () => {
    expect(writeNotApplied('run_command', 'Error: x')).toBe(false);
    expect(writeNotApplied('read_file', 'User rejected reading')).toBe(false);
  });
});
