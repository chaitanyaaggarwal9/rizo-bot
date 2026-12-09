// Rizo — Copyright (c) 2026 Chaitanya Aggarwal
// Licensed under the Apache License, Version 2.0, modified by the
// Commons Clause (no resale) — see LICENSE for the full terms.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { TOOLS } from '../tools/tools';
import { READ_ONLY_TOOLS } from '../tools/toolAccess';
import {
  isSafeWritePattern,
  isValidOutputType,
  listSkillFiles,
  loadAgentDefinitions,
  MAX_PROMPT_BYTES,
  validateAgentJson,
  validateTeam,
  ValidationContext,
} from './agentDefinition';

const root = path.resolve(__dirname, '..', '..');
const agentsDir = path.join(root, 'agents');
const skillsDir = path.join(root, 'skills');
const ctx: ValidationContext = {
  knownTools: new Set(TOOLS.map((t) => t.function.name)),
  knownSkills: listSkillFiles(skillsDir),
};

// A valid read-only reviewer, changed per test.
function reviewer(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'reviewer',
    name: 'Code Review',
    summary: 'Reviews the change.',
    kind: 'specialist',
    access: 'read',
    modelTier: 'standard',
    skills: ['code-review-discipline.md'],
    tools: ['read_file', 'search_files'],
    writePaths: [],
    output: { summary: 'string', findings: 'object[]', notTested: 'string[]' },
    ...over,
  };
}

function writer(over: Record<string, unknown> = {}): Record<string, unknown> {
  return reviewer({ id: 'backend', access: 'write', tools: ['read_file', 'edit_file'], writePaths: ['src/**'], ...over });
}

const errorsFor = (raw: Record<string, unknown>, folder = raw.id as string) => validateAgentJson(raw, folder, ctx);

describe('the bundled agent team', () => {
  const loaded = loadAgentDefinitions(agentsDir, ctx);

  it('loads every agent with no errors', () => {
    expect(loaded.errors).toEqual([]);
    expect(loaded.agents.map((a) => a.id)).toEqual([
      'architect', 'backend', 'database', 'devops', 'frontend', 'malware', 'privacy',
      'product', 'qa', 'reviewer', 'security', 'supervisor', 'verifier',
    ]);
  });

  it('is a valid team with shared rules', () => {
    expect(validateTeam(loaded.agents)).toEqual([]);
    expect(loaded.teamRules).toContain('Evidence, not confidence');
  });

  it('gives read-only agents only tools that read', () => {
    for (const agent of loaded.agents.filter((a) => a.access === 'read')) {
      for (const tool of agent.tools) expect(READ_ONLY_TOOLS.has(tool), `${agent.id}: ${tool}`).toBe(true);
    }
  });

  it('never lets the supervisor, verifier or reviewers write', () => {
    for (const id of ['supervisor', 'verifier', 'reviewer', 'security', 'malware', 'privacy', 'database']) {
      expect(loaded.agents.find((a) => a.id === id)?.access, id).toBe('read');
    }
  });

  it('has a malware agent that loads the malware skill', () => {
    const malware = loaded.agents.find((a) => a.id === 'malware');
    expect(malware?.skills).toContain('malware-indicators.md');
    expect(malware?.output.suspiciousFiles).toBe('string[]');
  });

  it('keeps prompts free of dashes and within size', () => {
    for (const agent of loaded.agents) {
      expect(/[–—]/.test(agent.prompt), agent.id).toBe(false);
      expect(Buffer.byteLength(agent.prompt), agent.id).toBeLessThan(MAX_PROMPT_BYTES);
    }
  });

  // Every pattern in .github/workflows/malware-scan.yml (keep the two in
  // step). The malware agent's own files describe these tricks, so they must
  // describe them in words, never in a form the CI scan would flag. Two
  // incident indicators are assembled at runtime: written out whole, this
  // test file would match the CI scan itself.
  it('contains nothing the CI malware scan would flag', () => {
    const patterns = [
      /fromCharCode\(127\)/,
      /global\.o=/,
      /global\.e=.NPM./,
      new RegExp(['181', '214', '149', '148'].join('\\.')),
      new RegExp(['-', 'skip', 'warn'].join('')),
      /createRequire\(import\.meta\.url\).{200,}/,
      /fromCharCode\s*\(\s*(0x[0-9a-fA-F]+|\d+)\s*(,\s*(0x[0-9a-fA-F]+|\d+)\s*){2,}\)/,
      /fromCharCode\s*(\.apply\s*\(|\.call\s*\(|\(\s*\.\.\.)/,
      /(fromCharCode\s*\([^()]*\)\s*\+\s*(String\s*\.\s*)?){2,}fromCharCode/,
      /(\\x[0-9a-fA-F]{2}){15,}/,
      /(?<![\w'"`])eval\s*\([a-zA-Z_$]/,
    ];
    const files = [
      path.join(skillsDir, 'malware-indicators.md'),
      path.join(agentsDir, 'team-rules.md'),
      ...loaded.agents.flatMap((a) => [path.join(agentsDir, a.id, 'prompt.md'), path.join(agentsDir, a.id, 'agent.json')]),
    ];
    for (const file of files) {
      const text = fs.readFileSync(file, 'utf-8');
      for (const p of patterns) expect(p.test(text), `${path.basename(path.dirname(file))}/${path.basename(file)} matches ${p}`).toBe(false);
    }
  });
});

describe('validateAgentJson', () => {
  it('accepts a valid reviewer and a valid writer', () => {
    expect(errorsFor(reviewer())).toEqual([]);
    expect(errorsFor(writer())).toEqual([]);
  });

  it('refuses unknown keys, so a typo is never silently ignored', () => {
    expect(errorsFor(reviewer({ writepaths: [] }))).toContain('unknown key "writepaths"');
  });

  it('requires the id to match its folder', () => {
    expect(errorsFor(reviewer(), 'other').join()).toContain('but the folder is "other"');
    expect(errorsFor(reviewer({ id: 'Bad Id' })).join()).toContain('"id" must be');
  });

  it('refuses a read-only agent that lists a tool that changes things', () => {
    for (const tool of ['write_file', 'edit_file', 'run_command']) {
      expect(errorsFor(reviewer({ tools: ['read_file', tool] })).join(), tool).toContain('can change things');
    }
  });

  it('refuses a supervisor or verifier with write access', () => {
    expect(errorsFor(writer({ kind: 'supervisor' }))).toContain('a supervisor must have "access": "read"');
    expect(errorsFor(writer({ kind: 'verifier' }))).toContain('a verifier must have "access": "read"');
  });

  it('refuses unknown tools and missing skills', () => {
    expect(errorsFor(reviewer({ tools: ['read_file', 'delete_everything'] }))).toContain('tool "delete_everything" does not exist');
    expect(errorsFor(reviewer({ skills: ['nope.md'] }))).toContain('skill "nope.md" is not in skills/');
    expect(errorsFor(reviewer({ tools: [] })).join()).toContain('non-empty list');
  });

  it('ties writePaths to tools that write files', () => {
    expect(errorsFor(writer({ writePaths: [] }))).toContain('a writer that edits files must list "writePaths"');
    expect(errorsFor(writer({ tools: ['read_file', 'run_command'] }))).toContain('"writePaths" is set but no tool writes files');
    expect(errorsFor(reviewer({ writePaths: ['src/**'] }))).toContain('a read-only agent must have an empty "writePaths"');
  });

  it('requires summary and notTested in every output contract', () => {
    expect(errorsFor(reviewer({ output: { findings: 'object[]' } })).join()).toContain('"summary": "string"');
    expect(errorsFor(reviewer({ output: { summary: 'string' } })).join()).toContain('"notTested": "string[]"');
    expect(errorsFor(reviewer({ output: { summary: 'string', notTested: 'string[]', x: 'date' } }))).toContain('output field "x" has an unknown type');
  });

  it('requires the verifier to return one of the three verdicts', () => {
    const verifier = reviewer({ id: 'verifier', kind: 'verifier' });
    expect(errorsFor(verifier).join()).toContain('"verdict"');
    const ok = reviewer({
      id: 'verifier',
      kind: 'verifier',
      output: { summary: 'string', notTested: 'string[]', verdict: 'enum:BLOCKED|CONDITIONAL|READY_FOR_HUMAN_APPROVAL' },
    });
    expect(errorsFor(ok)).toEqual([]);
  });

  it('refuses things that are not objects', () => {
    expect(validateAgentJson([], 'x', ctx)).toEqual(['agent.json must be a JSON object']);
    expect(validateAgentJson(null, 'x', ctx)).toEqual(['agent.json must be a JSON object']);
  });
});

describe('isSafeWritePattern', () => {
  it('accepts narrow workspace-relative patterns', () => {
    for (const p of ['src/**', '**/*.rz', 'Dockerfile', '.dockerignore', 'docs/adr/**', '**/*.test.ts', 'app/a/*.ts']) {
      expect(isSafeWritePattern(p), p).toBe(true);
    }
  });

  it('refuses patterns that escape the workspace or cover everything', () => {
    for (const p of ['../x', 'src/../../etc', '/etc/**', 'C:/x', 'src\\x', '**', '**/*', '*', '*/*', '**/**', '', './src', 'src//x']) {
      expect(isSafeWritePattern(p), p).toBe(false);
    }
  });

  it('refuses git, CI, Rizo and editor settings, and node_modules, in any segment and any case', () => {
    for (const p of [
      '.git/**', '.github/workflows/ci.yml', '.rizo/instructions.md', '.vscode/settings.json', 'node_modules/x/**',
      '**/.git/**', 'packages/a/.github/**', '.GIT/**', 'Node_Modules/x', '.husky/pre-commit',
    ]) {
      expect(isSafeWritePattern(p), p).toBe(false);
    }
  });

  // Glob syntax that would hide a ".." or a denied folder from the checks.
  it('refuses braces, character classes, "?" and wildcards on dot folders', () => {
    for (const p of ['{..,x}/etc', '{.git,src}/**', 'app/{a,b}/*.ts', '.gi*/**', '.g?t/**', '[.]git/**', '!src/**', 'src/.*/**']) {
      expect(isSafeWritePattern(p), p).toBe(false);
    }
  });

  it('refuses more than one "**", names ending in a dot and Windows short names', () => {
    for (const p of ['a/**/b/**', 'src/x.', 'src/GIT~1/**', 'NODE_M~1/**']) expect(isSafeWritePattern(p), p).toBe(false);
  });

  it('refuses secret files and files that change tool behaviour', () => {
    for (const p of ['.env', '**/.env', 'config/.env.production', 'id_rsa', '**/.npmrc', '.gitattributes']) {
      expect(isSafeWritePattern(p), p).toBe(false);
    }
    expect(isSafeWritePattern('.env.example'), '.env.example is a template').toBe(true);
  });
});

describe('isValidOutputType', () => {
  it('knows the plain types and well-formed enums', () => {
    for (const t of ['string', 'string[]', 'number', 'boolean', 'object', 'object[]', 'enum:A|B', 'enum:NONE|LOW|DATA_LOSS']) expect(isValidOutputType(t), t).toBe(true);
  });

  it('refuses everything else', () => {
    for (const t of ['date', 'enum:A', 'enum:a|b', 'enum:A|A', 'enum:', 42, undefined]) expect(isValidOutputType(t), String(t)).toBe(false);
  });
});

describe('loadAgentDefinitions', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  function makeAgent(base: string, raw: unknown, prompt = '# Prompt\nDo the task.') {
    const id = (raw as { id?: string })?.id ?? 'broken';
    fs.mkdirSync(path.join(base, id), { recursive: true });
    fs.writeFileSync(path.join(base, id, 'agent.json'), typeof raw === 'string' ? raw : JSON.stringify(raw));
    fs.writeFileSync(path.join(base, id, 'prompt.md'), prompt);
  }

  it('skips a broken agent, reports it and still loads the rest', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rizo-agents-'));
    makeAgent(dir, reviewer());
    makeAgent(dir, reviewer({ id: 'bad', tools: ['write_file'] }));
    const result = loadAgentDefinitions(dir, ctx);
    expect(result.agents.map((a) => a.id)).toEqual(['reviewer']);
    expect(result.agents[0].prompt).toBe('# Prompt\nDo the task.');
    expect(result.errors.join()).toContain('bad: read-only agent lists "write_file"');
  });

  it('reports invalid JSON, empty prompts and oversized prompts', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rizo-agents-'));
    fs.mkdirSync(path.join(dir, 'broken'));
    fs.writeFileSync(path.join(dir, 'broken', 'agent.json'), '{ not json');
    makeAgent(dir, reviewer({ id: 'empty' }), '   ');
    makeAgent(dir, reviewer({ id: 'huge' }), 'x'.repeat(MAX_PROMPT_BYTES + 1));
    const result = loadAgentDefinitions(dir, ctx);
    expect(result.agents).toEqual([]);
    const all = result.errors.join('\n');
    expect(all).toContain('broken:');
    expect(all).toContain('empty: prompt.md is empty');
    expect(all).toContain('huge: prompt.md is larger than');
  });

  it('refuses symlinked files and reports stray entries instead of skipping them', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rizo-agents-'));
    makeAgent(dir, reviewer());
    // An agent whose prompt.md points outside the agents folder.
    makeAgent(dir, reviewer({ id: 'linked' }));
    const outside = path.join(dir, '..', `rizo-outside-${process.pid}.md`);
    fs.writeFileSync(outside, '# Not a prompt');
    try {
      fs.rmSync(path.join(dir, 'linked', 'prompt.md'));
      fs.symlinkSync(outside, path.join(dir, 'linked', 'prompt.md'));
      // A symlinked agent folder and a stray file at the top level.
      fs.symlinkSync(path.join(dir, 'reviewer'), path.join(dir, 'alias'));
      fs.writeFileSync(path.join(dir, 'notes.txt'), 'x');
      const result = loadAgentDefinitions(dir, ctx);
      expect(result.agents.map((a) => a.id)).toEqual(['reviewer']);
      const all = result.errors.join('\n');
      expect(all).toContain('linked:');
      expect(all).toContain('alias: not an agent folder');
      expect(all).toContain('notes.txt: not an agent folder');
    } finally {
      fs.rmSync(outside, { force: true });
    }
  });

  it('reads team-rules.md and refuses a symlinked one', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rizo-agents-'));
    fs.writeFileSync(path.join(dir, 'team-rules.md'), '  Be careful.  ');
    expect(loadAgentDefinitions(dir, ctx).teamRules).toBe('Be careful.');
    fs.rmSync(path.join(dir, 'team-rules.md'));
    fs.writeFileSync(path.join(dir, 'real.md'), 'x');
    fs.symlinkSync(path.join(dir, 'real.md'), path.join(dir, 'team-rules.md'));
    const result = loadAgentDefinitions(dir, ctx);
    expect(result.teamRules).toBe('');
    expect(result.errors.join('\n')).toContain('team-rules.md: not an agent folder');
  });

  it('reports a missing folder instead of throwing', () => {
    // A missing folder inside a private temp folder: a predictable name
    // directly in the shared temp dir is something another user could create.
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'rizo-agents-'));
    try {
      const result = loadAgentDefinitions(path.join(parent, 'missing'), ctx);
      expect(result.agents).toEqual([]);
      expect(result.errors[0]).toContain('cannot read the folder');
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });
});

describe('validateTeam', () => {
  it('needs one supervisor, one verifier and a writer', () => {
    expect(validateTeam([])).toEqual([
      'the team needs exactly one supervisor (found 0)',
      'the team needs exactly one verifier (found 0)',
      'the team needs at least one writer',
    ]);
  });
});
