// Rizo — Copyright (c) 2026 Chaitanya Aggarwal
// Licensed under the Apache License, Version 2.0, modified by the
// Commons Clause (no resale) — see LICENSE for the full terms.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ToolCall } from '../api/openrouter';
import type { ModelStep } from '../agent/agentLoop';
import { TOOLS } from '../tools/tools';
import { AgentDefinition, listSkillFiles, loadAgentDefinitions } from './agentDefinition';
import type { AgentRunResult } from './runAgent';
import type { PlanTask, TeamRunResult } from './teamRun';
import type { GateResult } from './gate';
import { AgentRunnerDeps, makeAgentRunner, summarizeTeamRun, teamBackground, teamEventForView, VERDICT_LABEL, withCost } from './teamSession';

const root = path.resolve(__dirname, '..', '..');
const skillsDir = path.join(root, 'skills');
const team = loadAgentDefinitions(path.join(root, 'agents'), {
  knownTools: new Set(TOOLS.map((t) => t.function.name)),
  knownSkills: listSkillFiles(skillsDir),
});
const agent = (id: string) => team.agents.find((a) => a.id === id) as AgentDefinition;
const names = new Map(team.agents.map((a) => [a.id, a.name]));

let ws: string;
let outside: string;
beforeAll(() => {
  ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rizo-team-ws-')));
  outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rizo-team-out-')));
  fs.mkdirSync(path.join(ws, 'src'));
  fs.mkdirSync(path.join(ws, '.github'));
  fs.writeFileSync(path.join(ws, 'src', 'app.ts'), '');
});
afterAll(() => {
  fs.rmSync(ws, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

const task = (id: string, owner: string, text = `do ${id}`): PlanTask => ({ id, owner, task: text, acceptanceCriteria: [], dependsOn: [] });
const step = (content: string | null, calls?: ToolCall[], cost: number | null = 0.01): ModelStep => ({
  model: 'm1',
  message: { role: 'assistant', content, ...(calls ? { tool_calls: calls } : {}) },
  usage: { promptTokens: 9, completionTokens: 1, totalTokens: 10, ...(cost === null ? {} : { cost }) },
});
const tc = (name: string, args: object, id = 'c1'): ToolCall => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }) as ToolCall;
const answer = (o: object) => step('```json\n' + JSON.stringify(o) + '\n```');

// A runner over a scripted model. executeTool resolves the path the way
// the real one does (inside the workspace), optionally swaps where it
// points, then calls beforeWrite and "writes".
function harness(script: ModelStep[], over: Partial<AgentRunnerDeps> & { realPathOf?: (p: string) => string } = {}) {
  const recorded: string[] = [];
  const written: string[] = [];
  const executed: string[] = [];
  const events: string[] = [];
  const asking: string[] = [];
  let i = 0;
  const deps: AgentRunnerDeps = {
    teamRules: 'rules',
    skillsDir,
    roots: [ws],
    allTools: TOOLS,
    signal: new AbortController().signal,
    callModel: async () => script[Math.min(i++, script.length - 1)],
    executeTool: async (name, argsJson, beforeWrite, who) => {
      executed.push(name);
      asking.push(who.name);
      const args = JSON.parse(argsJson);
      if (name !== 'write_file' && name !== 'edit_file') return 'ok';
      const real = over.realPathOf ? over.realPathOf(args.path) : path.join(ws, args.path);
      try {
        beforeWrite(real);
      } catch (err: any) {
        return `Error: ${err.message}`;
      }
      written.push(real);
      return `Wrote ${args.path}.`;
    },
    recordWrite: (p) => recorded.push(p),
    estimateCost: () => 0.5,
    onToolStart: (t, a, c) => events.push(`start ${t.id} ${a.id} ${c.function.name}`),
    onToolEnd: (t, a, c, ok) => events.push(`end ${t.id} ${a.id} ${c.function.name} ${ok}`),
    ...over,
  };
  return { run: makeAgentRunner(deps), recorded, written, executed, events, asking };
}

describe('makeAgentRunner', () => {
  it('lets a writer change a file in its paths, snapshotting it first', async () => {
    const h = harness([step(null, [tc('write_file', { path: 'src/new.ts', content: 'x' })]), answer({ summary: 'done', changedFiles: [], criteriaCovered: [], notTested: [] })]);
    const r = await h.run(agent('frontend'), 'build', undefined, task('f', 'frontend'));
    expect(h.written).toEqual([path.join(ws, 'src', 'new.ts')]);
    expect(h.recorded).toEqual(h.written);
    expect(h.events).toEqual(['start f frontend write_file', 'end f frontend write_file true']);
    expect(r.agentId).toBe('frontend');
    expect(r.outputErrors).toEqual([]);
  });

  it('refuses a write outside the agent paths before running the tool', async () => {
    const h = harness([step(null, [tc('write_file', { path: 'README.md', content: 'x' })]), answer({ summary: 'done', changedFiles: [], criteriaCovered: [], notTested: [] })]);
    await h.run(agent('frontend'), 'build', undefined, task('f', 'frontend'));
    expect(h.executed).toEqual([]);
    expect(h.written).toEqual([]);
  });

  it('refuses a write whose real path changed after approval, and snapshots nothing', async () => {
    // The model asked for src/x.ts (allowed); by the time it is written
    // the real path is .github/x.yml (a symlink swapped in, say).
    const h = harness([step(null, [tc('write_file', { path: 'src/x.ts', content: 'x' })]), answer({ summary: 'done', changedFiles: [], criteriaCovered: [], notTested: [] })], {
      realPathOf: () => path.join(ws, '.github', 'x.yml'),
    });
    await h.run(agent('frontend'), 'build', undefined, task('f', 'frontend'));
    expect(h.executed).toEqual(['write_file']);
    expect(h.written).toEqual([]);
    expect(h.recorded).toEqual([]);
    expect(h.events).toEqual(['start f frontend write_file', 'end f frontend write_file false']);
  });

  it('refuses a write that lands outside the workspace after approval', async () => {
    const h = harness([step(null, [tc('write_file', { path: 'src/x.ts', content: 'x' })]), answer({ summary: 'done', changedFiles: [], criteriaCovered: [], notTested: [] })], {
      realPathOf: () => path.join(outside, 'x.ts'),
    });
    await h.run(agent('frontend'), 'build', undefined, task('f', 'frontend'));
    expect(h.written).toEqual([]);
    expect(h.recorded).toEqual([]);
  });

  it('refuses a write into a folder outside the workspace roots, before and after approval', async () => {
    // A folder the user granted for reading: not one of the agent's roots.
    const before = harness([step(null, [tc('write_file', { path: path.join(outside, 'src', 'x.ts'), content: 'x' })]), answer({ summary: 'done', changedFiles: [], criteriaCovered: [], notTested: [] })]);
    await before.run(agent('frontend'), 'build', undefined, task('f', 'frontend'));
    expect(before.executed).toEqual([]);
    const after = harness([step(null, [tc('write_file', { path: 'src/x.ts', content: 'x' })]), answer({ summary: 'done', changedFiles: [], criteriaCovered: [], notTested: [] })], {
      realPathOf: () => path.join(outside, 'src', 'x.ts'),
    });
    await after.run(agent('frontend'), 'build', undefined, task('f', 'frontend'));
    expect(after.written).toEqual([]);
    expect(after.recorded).toEqual([]);
  });

  it('passes on a fatal error from the repair round too', async () => {
    let i = 0;
    const h = harness([], {
      callModel: async () => {
        if (i++ === 0) return step('Done, no JSON.');
        throw new Error('401 unauthorized');
      },
      isFatal: (e) => /401/.test(String((e as Error).message)),
    });
    await expect(h.run(agent('reviewer'), 'review', undefined, task('r', 'reviewer'))).rejects.toThrow('401 unauthorized');
  });

  it('never lets a read-only agent write, whatever it asks', async () => {
    const h = harness([step(null, [tc('write_file', { path: 'src/x.ts', content: 'x' })]), answer({ summary: 's', findings: [], notTested: [] })]);
    await h.run(agent('reviewer'), 'review', undefined, task('r', 'reviewer'));
    expect(h.executed).toEqual([]);
  });

  it('estimates the cost when the provider did not report it', async () => {
    const h = harness([step(answerText({ summary: 's', findings: [], notTested: [] }), undefined, null)]);
    const r = await h.run(agent('reviewer'), 'review', undefined, task('r', 'reviewer'));
    expect(r.allCostsReported).toBe(false);
    expect(r.usage.cost).toBe(0.5);
  });

  it('names the agent on every tool call it makes', async () => {
    const h = harness([step(null, [tc('run_command', { command: 'npm test' })]), answer({ summary: 'done', changedFiles: [], criteriaCovered: [], notTested: [] })]);
    await h.run(agent('qa'), 'test', undefined, task('q', 'qa'));
    expect(h.asking).toEqual([agent('qa').name]);
  });

  it('keeps what an agent spent when its run ends with an error', async () => {
    let i = 0;
    const h = harness([], {
      callModel: async () => {
        if (i++ === 0) return step(null, [tc('write_file', { path: 'src/a.ts', content: 'x' })], 0.2);
        throw new Error('429 rate limited');
      },
    });
    const r = await h.run(agent('frontend'), 'build', undefined, task('f', 'frontend'));
    expect(r.output).toBeUndefined();
    expect(r.outputErrors).toEqual(['the run ended with an error: 429 rate limited']);
    expect(r.usage.totalTokens).toBe(10);
    // 0.2 reported; the estimate (0.5) is higher, so it counts.
    expect(r.usage.cost).toBe(0.5);
    expect(r.allCostsReported).toBe(false);
    expect(r.loop.madeToolCall).toBe(true);
    expect(r.loop.madeMutatingCall).toBe(true);
  });

  it('passes a fatal error on, so the whole team stops', async () => {
    const h = harness([], {
      callModel: async () => {
        throw new Error('401 unauthorized');
      },
      isFatal: (e) => /401/.test(String((e as Error).message)),
    });
    await expect(h.run(agent('reviewer'), 'review', undefined, task('r', 'reviewer'))).rejects.toThrow('401 unauthorized');
  });

  it('does not treat an error after Stop as fatal', async () => {
    // Stop is pressed while the model call is running; the call then
    // fails. That is a stop, not a reason to end the team with an error.
    const ctrl = new AbortController();
    const h = harness([], {
      signal: ctrl.signal,
      callModel: async () => {
        ctrl.abort();
        throw new Error('401 unauthorized');
      },
      isFatal: () => true,
    });
    const r = await h.run(agent('reviewer'), 'review', undefined, task('r', 'reviewer'));
    expect(r.output).toBeUndefined();
  });

  it('keeps the reported cost when every step reported one', async () => {
    const h = harness([answer({ summary: 's', findings: [], notTested: [] })]);
    const r = await h.run(agent('reviewer'), 'review', undefined, task('r', 'reviewer'));
    expect(r.allCostsReported).toBe(true);
    expect(r.usage.cost).toBeCloseTo(0.01);
  });
});

function answerText(o: object): string {
  return '```json\n' + JSON.stringify(o) + '\n```';
}

describe('withCost', () => {
  const base = { allCostsReported: false, usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2, cost: 0.2 }, loop: { answeredBy: 'm' } } as AgentRunResult;
  it('uses the larger of the partial reported cost and the estimate', () => {
    expect(withCost(base, () => 0.1).usage.cost).toBe(0.2);
    expect(withCost(base, () => 0.3).usage.cost).toBe(0.3);
  });
  it('passes the model that answered to the estimate', () => {
    let seen = '';
    withCost(base, (_u, m) => ((seen = m), 0));
    expect(seen).toBe('m');
  });
});

const res = (output?: Record<string, unknown>, reply?: string) => ({ output, reply, outputErrors: [], usage: {}, loop: {} }) as unknown as AgentRunResult;

describe('summarizeTeamRun', () => {
  const base = (over: Partial<TeamRunResult>): TeamRunResult => ({
    plan: [],
    risks: [],
    outcomes: [],
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    allCostsReported: true,
    ...over,
  });

  it('lists every task with its status, what the agent said and what it did not test', () => {
    const a = task('a', 'backend', 'add login');
    const m = { ...task('m', 'malware', 'scan'), added: true };
    const text = summarizeTeamRun(
      base({
        supervisor: res({ summary: 'two steps' }),
        plan: [a, m],
        risks: ['token reuse'],
        outcomes: [
          { task: a, status: 'done', result: res({ summary: 'added it', notTested: ['load'] }) },
          { task: m, status: 'skipped', reason: 'no writer ran' },
        ],
      }),
      team.agents,
    );
    expect(text).toContain('**Team run:** 1 of 2 tasks done. Each summary below is what that agent reported.');
    expect(text).toContain('Plan: two steps');
    expect(text).toContain(`1. **Done**, ${names.get('backend')}: add login\n   added it`);
    expect(text).toContain('Not tested: load');
    expect(text).toContain(`2. **Skipped**, ${names.get('malware')} (added by Rizo: every change gets this review): scan\n   no writer ran`);
    expect(text).toContain('Risks the supervisor noted: token reuse');
    expect(text).toContain('Independent verification and the release gate did not run. Review any changes before you rely on them.');
    expect(text).not.toContain('—');
  });

  it('reports the release gate verdict', () => {
    const gate: GateResult = {
      verdict: 'BLOCKED',
      reasons: ['check "tests" failed', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8', 'r9', 'r10', 'r11'],
      checks: [
        { name: 'tests', command: 'npm test', status: 'failed', exitCode: 1, output: '' },
        { name: 'lint', command: 'npm run lint', status: 'passed', exitCode: 0, output: '' },
      ],
      scanFindings: [],
      verifier: res({ verdict: 'CONDITIONAL', summary: 'tests fail', conditions: ['fix tests'] }, 'x'),
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      allCostsReported: true,
    } as unknown as GateResult;
    const ran = base({ plan: [task('a', 'backend', 'add login')], outcomes: [{ task: task('a', 'backend', 'add login'), status: 'done', result: res({ summary: 'ok' }) }] });
    const text = summarizeTeamRun(ran, team.agents, gate);
    expect(text).toContain(`**Release gate: ${VERDICT_LABEL.BLOCKED}.**`);
    expect(text).toContain('- check "tests" failed');
    expect(text).toContain('- r10');
    expect(text).not.toContain('- r11');
    expect(text).not.toContain('did not run');
    expect(text).toContain('Checks: tests failed, lint passed.');
    expect(text).toContain('- and 1 more');
    expect(text).toContain('Verifier: tests fail');
    expect(text).toContain('Conditions: fix tests');
    const none = summarizeTeamRun(ran, team.agents, 'no changes');
    expect(none).toContain('No files were changed, so no release gate was needed.');
    for (const v of ['CONDITIONAL', 'READY_FOR_HUMAN_APPROVAL'] as const) {
      expect(summarizeTeamRun(ran, team.agents, { ...gate, verdict: v, reasons: [] })).toContain(`**Release gate: ${VERDICT_LABEL[v]}.**`);
    }
  });

  it('explains a run that stopped before any work', () => {
    const text = summarizeTeamRun(base({ stoppedReason: 'the plan could not be run: x', supervisor: res(undefined, 'I could not plan') }), team.agents);
    expect(text).toContain('**Team run stopped before any work started:** the plan could not be run: x.');
    expect(text).toContain('Supervisor: I could not plan');
  });

  it('says when a run stopped early', () => {
    const a = task('a', 'product');
    const text = summarizeTeamRun(base({ plan: [a], outcomes: [{ task: a, status: 'stopped', reason: 'stopped' }], stoppedReason: 'stopped' }), team.agents);
    expect(text).toContain('Stopped early: stopped.');
  });

  it('keeps model-written text short and on one line', () => {
    const a = task('a', 'product');
    const text = summarizeTeamRun(base({ plan: [a], outcomes: [{ task: a, status: 'done', result: res({ summary: 'x\n\n# heading\n' + 'y'.repeat(5000) }) }] }), team.agents);
    expect(text).not.toContain('\n# heading');
    expect(text.length).toBeLessThan(1500);
  });
});

describe('teamEventForView', () => {
  it('sends only what the view needs from a finished task', () => {
    const a = task('a', 'backend');
    const v = teamEventForView({ type: 'taskEnd', outcome: { task: a, status: 'done', result: res({ summary: 'ok', secret: 'big' }) } }, names);
    expect(v).toEqual({ type: 'taskEnd', taskId: 'a', owner: 'backend', status: 'done', summary: 'ok' });
  });

  it('keeps the plan shape, with the review fields only when set', () => {
    const v = teamEventForView({ type: 'plan', risks: ['r'], tasks: [task('a', 'backend'), { ...task('m', 'malware'), reviewsChangesOf: ['a'], added: true }] }, names);
    expect(v).toEqual({
      type: 'plan',
      risks: ['r'],
      tasks: [
        { id: 'a', owner: 'backend', ownerName: names.get('backend'), task: 'do a', dependsOn: [] },
        { id: 'm', owner: 'malware', ownerName: names.get('malware'), task: 'do m', dependsOn: [], reviewsChangesOf: ['a'], added: true },
      ],
    });
  });

  it('sends usage without a cost when none is known', () => {
    expect(teamEventForView({ type: 'usage', total: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } }, names)).toEqual({ type: 'usage', totalTokens: 2 });
  });
});

describe('teamBackground', () => {
  it('is empty with nothing to tell', () => {
    expect(teamBackground({ recent: [] })).toBeUndefined();
    expect(teamBackground({ recent: [{ role: 'user', text: '  ' }], summary: ' ', projectNotes: '' })).toBeUndefined();
  });

  it('gives notes, summary and the last few messages in order, each cut short', () => {
    const recent = Array.from({ length: 9 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: `m${i}` }));
    recent[8].text = 'z'.repeat(5000);
    const text = teamBackground({ summary: 'earlier work', recent, projectNotes: 'use pnpm' })!;
    expect(text.indexOf('Project notes')).toBeLessThan(text.indexOf('Summary of the earlier chat'));
    expect(text).toContain('use pnpm');
    expect(text).toContain('earlier work');
    expect(text).not.toContain('m2');
    expect(text).toContain('assistant: m3');
    expect(text).toContain('... (cut)');
    expect(text.length).toBeLessThan(5000);
  });
});
