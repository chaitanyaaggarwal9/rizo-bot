// Rizo — Copyright (c) 2026 Chaitanya Aggarwal
// Licensed under the Apache License, Version 2.0, modified by the
// Commons Clause (no resale) — see LICENSE for the full terms.

import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { TOOLS } from '../tools/tools';
import { listSkillFiles, loadAgentDefinitions, matchesWritePattern } from './agentDefinition';
import { agentWriteRefusal } from './runAgent';
import { MAX_EXTRA_PATHS_PER_AGENT, parseTeamFile, withExtraWritePaths } from './teamFile';

const root = path.resolve(__dirname, '..', '..');
const team = loadAgentDefinitions(path.join(root, 'agents'), {
  knownTools: new Set(TOOLS.map((t) => t.function.name)),
  knownSkills: listSkillFiles(path.join(root, 'skills')),
});
const agents = team.agents;
const byId = (id: string) => agents.find((a) => a.id === id)!;
const parse = (v: unknown) => parseTeamFile(typeof v === 'string' ? v : JSON.stringify(v), agents);

describe('parseTeamFile', () => {
  it('reads extra paths for writer agents, without repeating built-in ones', () => {
    const r = parse({ writePaths: { backend: ['vscode-extension/src/**', 'runtime/**', 'src/**', 'runtime/**'], qa: ['vscode-extension/test/**'] } });
    expect(r.errors).toEqual([]);
    expect(r.extra).toEqual({ backend: ['vscode-extension/src/**', 'runtime/**'], qa: ['vscode-extension/test/**'] });
  });

  it.each([
    ['not JSON', '{', /not valid JSON/],
    ['an array', [], /must be an object/],
    ['an unknown field', { writePaths: { backend: ['a/**'] }, commands: [] }, /unknown field "commands"/],
    ['no writePaths', {}, /must map agent ids/],
    ['an empty map', { writePaths: {} }, /must map agent ids/],
    ['an unknown agent', { writePaths: { hacker: ['a/**'] } }, /"hacker" is not an agent/],
    ['a prototype key', JSON.parse('{"writePaths":{"__proto__":["a/**"]}}'), /"__proto__" is not an agent/],
    ['a read-only agent', { writePaths: { security: ['src/**'] } }, /Cybersecurity only reads/],
    ['the verifier', { writePaths: { verifier: ['src/**'] } }, /only reads/],
    ['an empty list', { writePaths: { backend: [] } }, /needs a non-empty list/],
    ['too many patterns', { writePaths: { backend: Array.from({ length: MAX_EXTRA_PATHS_PER_AGENT + 1 }, (_, i) => `p${i}/**`) } }, /more than 20/],
    ['everything', { writePaths: { backend: ['**'] } }, /not an allowed path pattern/],
    ['a parent folder', { writePaths: { backend: ['../x/**'] } }, /not an allowed/],
    ['an absolute path', { writePaths: { backend: ['/etc/**'] } }, /not an allowed/],
    ['the CI workflows', { writePaths: { devops: ['.github/workflows/**'] } }, /not an allowed/],
    ['the .rizo folder', { writePaths: { backend: ['.rizo/**'] } }, /not an allowed/],
    ['a secret file', { writePaths: { backend: ['.env'] } }, /not an allowed/],
    ['a non-string pattern', { writePaths: { backend: [7] } }, /"7" for backend is not an allowed/],
    ['a wildcard file name everywhere', { writePaths: { backend: ['**/*.*'] } }, /must start with a folder or file name/],
    ['a wildcard top file', { writePaths: { backend: ['*.*'] } }, /not an allowed/],
    ['a wildcard top folder', { writePaths: { backend: ['a*/**'] } }, /not an allowed/],
    ['a wildcard first segment', { writePaths: { backend: ['*/src/**'] } }, /not an allowed/],
  ])('refuses the whole file for %s', (_what, value, message) => {
    const r = parse(value);
    expect(r.extra).toEqual({});
    expect(r.errors.join('\n')).toMatch(message);
  });

  it('accepts patterns that start with a named folder or file', () => {
    const r = parse({ writePaths: { backend: ['runtime/**/*.ts', 'packages/api/**', 'Makefile'] } });
    expect(r.errors).toEqual([]);
    expect(r.extra.backend).toEqual(['runtime/**/*.ts', 'packages/api/**', 'Makefile']);
  });

  it('refuses the whole file when any entry is wrong', () => {
    const r = parse({ writePaths: { backend: ['runtime/**'], security: ['src/**'] } });
    expect(r.extra).toEqual({});
    expect(r.errors).toHaveLength(1);
  });
});

describe('withExtraWritePaths', () => {
  const agentsWith = withExtraWritePaths(agents, { backend: ['vscode-extension/src/**'] });
  const backend = agentsWith.find((a) => a.id === 'backend')!;

  it('adds the paths to copies, leaving the loaded agents and the others unchanged', () => {
    expect(backend.writePaths).toEqual([...byId('backend').writePaths, 'vscode-extension/src/**']);
    expect(byId('backend').writePaths).not.toContain('vscode-extension/src/**');
    expect(agentsWith.find((a) => a.id === 'frontend')).toBe(byId('frontend'));
  });

  it('lets the agent write there, and nowhere protected', () => {
    expect(matchesWritePattern('vscode-extension/src/**', 'vscode-extension/src/team/x.ts')).toBe(true);
    expect(agentWriteRefusal(backend, 'vscode-extension/src/team/x.ts', [root])).toBeUndefined();
    expect(agentWriteRefusal(byId('backend'), 'vscode-extension/src/team/x.ts', [root])).toMatch(/outside your allowed paths/);
  });

  it('ignores an inherited key', () => {
    const extra = Object.create({ backend: ['x/**'] });
    expect(withExtraWritePaths(agents, extra).find((a) => a.id === 'backend')).toBe(byId('backend'));
  });
});
