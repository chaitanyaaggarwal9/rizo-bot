// Rizo — Copyright (c) 2026 Chaitanya Aggarwal
// Licensed under the Apache License, Version 2.0, modified by the
// Commons Clause (no resale) — see LICENSE for the full terms.

import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { emptyUsage } from '../agent/agentLoop';
import { TOOLS } from '../tools/tools';
import { AgentDefinition, listSkillFiles, loadAgentDefinitions } from './agentDefinition';
import type { AgentRunResult } from './runAgent';
import { addMandatoryReviews, MAX_PARALLEL_READERS, MAX_PLAN_TASKS, parsePlan, PlanTask, runTeam, TeamEvent, teamContextFor } from './teamRun';

const root = path.resolve(__dirname, '..', '..');
const team = loadAgentDefinitions(path.join(root, 'agents'), {
  knownTools: new Set(TOOLS.map((t) => t.function.name)),
  knownSkills: listSkillFiles(path.join(root, 'skills')),
});
const agents = team.agents;

const t = (id: string, owner: string, dependsOn: string[] = []) => ({ id, owner, task: `do ${id}`, acceptanceCriteria: [], dependsOn });

function result(agentId: string, output: Record<string, unknown> | undefined, cost = 0.01, errors: string[] = []): AgentRunResult {
  return {
    agentId,
    output,
    outputErrors: output ? [] : errors.length ? errors : ['no JSON answer'],
    reply: output ? JSON.stringify(output) : 'nothing',
    repaired: false,
    loop: {} as AgentRunResult['loop'],
    usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15, cost },
    allCostsReported: true,
  };
}

interface FakeOpts {
  plan: unknown;
  fail?: Set<string>; // agent ids whose answer has no output
  throws?: Set<string>; // agent ids whose run throws
  cost?: number | undefined; // per run; undefined means not reported
  noCost?: boolean;
  delays?: Record<string, number>; // ms per agent id (default 2)
  onRun?: (agentId: string, task: string) => void;
  onDone?: (agentId: string) => void;
}

// A fake runAgent: answers every agent after a delay, and records the order
// agents started in, how many ran at once, whether anything ever ran
// beside a writer (checked at every start and end), and what each was given.
function fake(o: FakeOpts) {
  const started: string[] = [];
  const contexts = new Map<string, string | undefined>();
  const tasks = new Map<string, string>();
  const active = new Map<number, AgentDefinition>();
  let next = 0;
  let maxRunning = 0;
  const overlaps: string[] = [];
  const checkOverlap = () => {
    const all = [...active.values()];
    if (all.length > 1 && all.some((a) => a.access === 'write')) overlaps.push(all.map((a) => a.id).join('+'));
  };
  const runAgent = async (agent: AgentDefinition, task: string, ctx: string | undefined) => {
    const me = next++;
    started.push(agent.id);
    contexts.set(agent.id, ctx);
    tasks.set(agent.id, task);
    active.set(me, agent);
    maxRunning = Math.max(maxRunning, active.size);
    checkOverlap();
    try {
      o.onRun?.(agent.id, task);
      await new Promise((r) => setTimeout(r, o.delays?.[agent.id] ?? 2));
      checkOverlap();
    } finally {
      active.delete(me);
    }
    o.onDone?.(agent.id);
    if (o.throws?.has(agent.id)) throw new Error(`${agent.id} crashed`);
    const cost = o.noCost ? undefined : (o.cost ?? 0.01);
    const r = (output: Record<string, unknown> | undefined, errors: string[] = []) => {
      const res = result(agent.id, output, cost ?? 0, errors);
      return o.noCost ? { ...res, usage: { ...res.usage, cost: undefined }, allCostsReported: false } : res;
    };
    if (agent.kind === 'supervisor') return r({ summary: 'plan', plan: o.plan, risks: ['r1'], notTested: [] });
    if (o.fail?.has(agent.id)) return r(undefined, ['bad answer']);
    return r({ summary: `${agent.id} done`, notTested: [] });
  };
  return {
    runAgent,
    started,
    contexts,
    tasks,
    get maxRunning() {
      return maxRunning;
    },
    overlaps,
  };
}

const signal = () => new AbortController().signal;
const statuses = (r: { outcomes: { task: PlanTask; status: string }[] }) => Object.fromEntries(r.outcomes.map((o) => [o.task.id, o.status]));


describe('parsePlan', () => {
  it('accepts a good plan and trims ids and text', () => {
    const { tasks, errors } = parsePlan([{ ...t(' a ', 'backend'), task: '  build  ', acceptanceCriteria: ['works'] }, t('b', 'qa', ['a', 'a'])], agents);
    expect(errors).toEqual([]);
    expect(tasks[0]).toMatchObject({ id: 'a', owner: 'backend', task: 'build', acceptanceCriteria: ['works'] });
    expect(tasks[1].dependsOn).toEqual(['a']);
  });

  it.each([
    ['not a list', {}, 'no tasks'],
    ['empty', [], 'no tasks'],
    ['too many', Array.from({ length: MAX_PLAN_TASKS + 1 }, (_, i) => t(`t${i}`, 'qa')), 'limit'],
    ['a non-object task', ['x'], 'not an object'],
    ['a bad id', [t('a b', 'qa')], 'short id'],
    ['an unknown owner', [t('a', 'hacker')], 'unknown owner'],
    ['the supervisor as owner', [t('a', 'supervisor')], 'unknown owner'],
    ['the verifier as owner', [t('a', 'verifier')], 'unknown owner'],
    ['no task text', [{ id: 'a', owner: 'qa', task: ' ' }], 'no task text'],
    ['bad criteria', [{ ...t('a', 'qa'), acceptanceCriteria: [1] }], 'acceptanceCriteria'],
    ['bad dependsOn', [{ ...t('a', 'qa'), dependsOn: 'b' }], 'dependsOn'],
    ['a duplicate id', [t('a', 'qa'), t('a', 'qa')], 'used twice'],
    ['a self dependency', [t('a', 'qa', ['a'])], 'itself'],
    ['an unknown dependency', [t('a', 'qa', ['zz'])], 'unknown task'],
    ['a cycle', [t('a', 'qa', ['c']), t('b', 'qa', ['a']), t('c', 'qa', ['b'])], 'cycle'],
  ])('refuses %s', (_name, raw, message) => {
    const { tasks, errors } = parsePlan(raw, agents);
    expect(tasks).toEqual([]);
    expect(errors.join(' ')).toContain(message);
  });

  it('accepts a diamond, which is not a cycle', () => {
    expect(parsePlan([t('a', 'qa'), t('b', 'qa', ['a']), t('c', 'qa', ['a']), t('d', 'qa', ['b', 'c'])], agents).errors).toEqual([]);
  });

  it('accepts exactly the task limit', () => {
    expect(parsePlan(Array.from({ length: MAX_PLAN_TASKS }, (_, i) => t(`t${i}`, 'qa')), agents).errors).toEqual([]);
  });
});

describe('addMandatoryReviews', () => {
  it('adds nothing when no task changes files', () => {
    const plan = [t('a', 'reviewer'), t('b', 'product')];
    expect(addMandatoryReviews(plan, agents)).toEqual({ tasks: plan });
  });

  it('adds malware then security reviewing every writer', () => {
    const { tasks: out } = addMandatoryReviews([t('a', 'backend'), t('b', 'frontend'), t('c', 'reviewer', ['a'])], agents);
    const added = out.filter((x) => x.added);
    expect(added.map((x) => x.owner)).toEqual(['malware', 'security']);
    for (const x of added) {
      expect(x.reviewsChangesOf).toEqual(['a', 'b']);
      expect(x.dependsOn).toEqual([]);
    }
  });

  it('uses a planned review that no writer waits for, instead of adding another', () => {
    const { tasks: out } = addMandatoryReviews([t('a', 'backend'), t('m', 'malware', ['a']), t('b', 'qa', ['a'])], agents);
    expect(out.filter((x) => x.owner === 'malware')).toHaveLength(1);
    expect(out.find((x) => x.id === 'm')).toMatchObject({ dependsOn: ['a'], reviewsChangesOf: ['a', 'b'] });
    expect(out.find((x) => x.owner === 'security')!.added).toBe(true);
  });

  it.each([
    ['directly', [t('m', 'malware'), t('w', 'backend', ['m'])]],
    ['through a chain', [t('m', 'malware'), t('rv', 'reviewer', ['m']), t('w', 'backend', ['rv'])]],
  ])('keeps a planned scan a writer waits for %s, and adds a review after', (_how, plan) => {
    const { tasks: out, error } = addMandatoryReviews(plan, agents);
    expect(error).toBeUndefined();
    expect(out.find((x) => x.id === 'm')!.reviewsChangesOf).toBeUndefined();
    expect(out.find((x) => x.id === 'malware-review')).toMatchObject({ reviewsChangesOf: ['w'], added: true });
  });

  it('picks an unused id for an added task', () => {
    const { tasks: out } = addMandatoryReviews([t('malware-review', 'backend')], agents);
    expect(out.find((x) => x.owner === 'malware')!.id).toBe('malware-review-2');
  });

  it('does not change the plan it was given', () => {
    const plan = [t('a', 'backend'), t('m', 'malware')];
    addMandatoryReviews(plan, agents);
    expect(plan[1]).toEqual(t('m', 'malware'));
  });

  it.each([
    ['missing', agents.filter((a) => a.id !== 'malware')],
    ['able to write', agents.map((a) => (a.id === 'security' ? { ...a, access: 'write' as const } : a))],
  ])('refuses a plan with writers when a mandatory reviewer is %s', (_how, team) => {
    const r = addMandatoryReviews([t('a', 'backend')], team);
    expect(r.tasks).toEqual([]);
    expect(r.error).toMatch(/(malware|security) agent is missing or not a read-only reviewer/);
  });

  it('allows a read-only plan even when a mandatory reviewer is missing', () => {
    expect(addMandatoryReviews([t('a', 'product')], agents.filter((a) => a.id !== 'malware')).error).toBeUndefined();
  });
});

describe('teamContextFor', () => {
  const done = (task: PlanTask, output?: Record<string, unknown>) => ({ task, status: 'done' as const, result: result(task.owner, output) });

  it('includes only direct dependencies that ran', () => {
    const a = t('a', 'backend');
    const b = t('b', 'qa');
    const c = t('c', 'reviewer', ['a', 'b']);
    const map = new Map([['a', done(a, { summary: 'built it' })], ['b', { task: b, status: 'skipped' as const }], ['x', done(t('x', 'qa'), { summary: 'other' })]]);
    const ctx = teamContextFor(c, map)!;
    expect(ctx).toContain('Task a by backend');
    expect(ctx).toContain('built it');
    expect(ctx).not.toContain('Task b');
    expect(ctx).not.toContain('other');
  });

  it('returns undefined with nothing to pass on', () => {
    expect(teamContextFor(t('a', 'qa'), new Map())).toBeUndefined();
  });

  it('cuts a long answer and says so', () => {
    const a = t('a', 'backend');
    const ctx = teamContextFor(t('b', 'qa', ['a']), new Map([['a', done(a, { summary: 'x'.repeat(50_000) })]]))!;
    expect(ctx.length).toBeLessThan(13_000);
    expect(ctx).toContain('cut: answer too long');
  });
});

describe('runTeam', () => {
  it('runs a plan, adds the mandatory reviews and reports events in order', async () => {
    const f = fake({ plan: [t('build', 'backend'), t('test', 'qa', ['build']), t('look', 'reviewer', ['build'])] });
    const events: TeamEvent[] = [];
    const r = await runTeam({ request: 'add login', agents, runAgent: f.runAgent, signal: signal(), onEvent: (e) => events.push(e) });
    expect(r.stoppedReason).toBeUndefined();
    expect(r.outcomes.map((o) => [o.task.id, o.status])).toEqual([
      ['build', 'done'],
      ['test', 'done'],
      ['look', 'done'],
      ['malware-review', 'done'],
      ['security-review', 'done'],
    ]);
    expect(f.started[0]).toBe('supervisor');
    expect(f.started[1]).toBe('backend');
    // qa writes too, so it ran alone, and before reviewer (plan order puts
    // a ready writer first).
    expect(f.started[2]).toBe('qa');
    expect(f.started.slice(3).sort()).toEqual(['malware', 'reviewer', 'security']);
    expect(f.tasks.get('supervisor')).toBe('add login');
    expect(r.risks).toEqual(['r1']);
    expect(events[0]).toEqual({ type: 'planning' });
    expect(events.find((e) => e.type === 'plan')).toMatchObject({ type: 'plan', risks: ['r1'] });
    expect(events.filter((e) => e.type === 'taskStart')).toHaveLength(5);
    expect(events.filter((e) => e.type === 'taskEnd')).toHaveLength(5);
    expect(r.usage.totalTokens).toBe(15 * 6);
    expect(r.usage.cost).toBeCloseTo(0.06);
    expect(r.allCostsReported).toBe(true);
  });

  it('never runs anything beside a writer', async () => {
    const f = fake({
      plan: [t('p', 'product'), t('d', 'database'), t('a', 'backend'), t('b', 'frontend'), t('c', 'qa'), t('r', 'reviewer')],
      delays: { product: 20, database: 1, backend: 5 },
    });
    await runTeam({ request: 'x', agents, runAgent: f.runAgent, signal: signal() });
    expect(f.overlaps).toEqual([]);
  });

  it('holds a writer a finished reader unblocked until the other readers finish', async () => {
    const f = fake({ plan: [t('p', 'product'), t('d', 'database'), t('w', 'backend', ['p'])], delays: { product: 1, database: 30 } });
    const r = await runTeam({ request: 'x', agents, runAgent: f.runAgent, signal: signal() });
    expect(f.overlaps).toEqual([]);
    expect(f.started.slice(0, 4)).toEqual(['supervisor', 'product', 'database', 'backend']);
    expect(statuses(r).w).toBe('done');
  });

  it('runs ready readers together, at most a few at a time, filling free slots', async () => {
    const plan = ['product', 'database', 'reviewer', 'security', 'malware', 'privacy'].map((o, i) => t(`r${i}`, o));
    // product is slow; the others finish and privacy starts without
    // waiting for it.
    let privacyStartedBeforeProductDone = false;
    let productDone = false;
    const f = fake({
      plan,
      delays: { product: 40 },
      onRun: (id) => id === 'privacy' && (privacyStartedBeforeProductDone = !productDone),
      onDone: (id) => id === 'product' && (productDone = true),
    });
    const r = await runTeam({ request: 'x', agents, runAgent: f.runAgent, signal: signal() });
    expect(r.outcomes.every((o) => o.status === 'done')).toBe(true);
    expect(f.maxRunning).toBe(MAX_PARALLEL_READERS);
    expect(privacyStartedBeforeProductDone).toBe(true);
  });

  it('runs writers in plan order', async () => {
    const f = fake({ plan: [t('b', 'frontend'), t('a', 'backend')] });
    await runTeam({ request: 'x', agents, runAgent: f.runAgent, signal: signal() });
    expect(f.started.slice(1, 3)).toEqual(['frontend', 'backend']);
  });

  it('gives each task its criteria and its dependencies answers', async () => {
    const f = fake({ plan: [t('a', 'backend'), { ...t('b', 'qa', ['a']), acceptanceCriteria: ['covers errors'] }] });
    await runTeam({ request: 'x', agents, runAgent: f.runAgent, signal: signal() });
    expect(f.tasks.get('qa')).toBe('do b\n\nAcceptance criteria:\n- covers errors');
    expect(f.contexts.get('backend')).toBeUndefined();
    expect(f.contexts.get('qa')).toContain('backend done');
    // The mandatory reviews see every writer's answer.
    expect(f.contexts.get('malware')).toContain('Task a by backend');
    expect(f.contexts.get('malware')).toContain('Task b by qa');
  });

  it('skips what depends on a failed task, runs the rest, and still reviews the changes', async () => {
    const f = fake({ plan: [t('a', 'backend'), t('b', 'qa', ['a']), t('c', 'reviewer', ['b']), t('d', 'product')], fail: new Set(['backend']) });
    const r = await runTeam({ request: 'x', agents, runAgent: f.runAgent, signal: signal() });
    expect(statuses(r)).toEqual({ a: 'failed', b: 'skipped', c: 'skipped', d: 'done', 'malware-review': 'done', 'security-review': 'done' });
    expect(r.outcomes.find((o) => o.task.id === 'a')!.reason).toBe('bad answer');
    expect(r.outcomes.find((o) => o.task.id === 'b')!.reason).toBe('depends on a, which failed');
    expect(r.outcomes.find((o) => o.task.id === 'c')!.reason).toBe('depends on b, which was skipped');
    expect(f.started).not.toContain('qa');
    expect(f.contexts.get('malware')).toContain('Task a by backend (this task failed; its changes may be incomplete)');
    expect(f.contexts.get('malware')).toContain('no usable answer: bad answer');
  });

  it('reviews a crashed writer too, since it may have changed files', async () => {
    const f = fake({ plan: [t('a', 'backend')], throws: new Set(['backend']) });
    const r = await runTeam({ request: 'x', agents, runAgent: f.runAgent, signal: signal() });
    expect(statuses(r)).toEqual({ a: 'failed', 'malware-review': 'done', 'security-review': 'done' });
  });

  it('skips the mandatory reviews when no writer ran', async () => {
    const f = fake({ plan: [t('p', 'product'), t('a', 'backend', ['p'])], fail: new Set(['product']) });
    const r = await runTeam({ request: 'x', agents, runAgent: f.runAgent, signal: signal() });
    expect(statuses(r)).toEqual({ p: 'failed', a: 'skipped', 'malware-review': 'skipped', 'security-review': 'skipped' });
    expect(r.outcomes[2].reason).toBe('no writer ran, so there are no changes to review');
  });

  it('runs a scan planned before the build, then reviews the build (no deadlock)', async () => {
    const f = fake({ plan: [t('m', 'malware'), t('w', 'backend', ['m'])] });
    const r = await runTeam({ request: 'x', agents, runAgent: f.runAgent, signal: signal() });
    expect(statuses(r)).toEqual({ m: 'done', w: 'done', 'malware-review': 'done', 'security-review': 'done' });
    expect(f.started).toEqual(['supervisor', 'malware', 'backend', 'malware', 'security']);
  });

  it('makes a planned review wait for every writer', async () => {
    const f = fake({ plan: [t('a', 'backend'), t('m', 'malware', ['a']), t('b', 'frontend', ['a'])] });
    await runTeam({ request: 'x', agents, runAgent: f.runAgent, signal: signal() });
    expect(f.started.indexOf('malware')).toBeGreaterThan(f.started.indexOf('frontend'));
  });

  it('skips a chain listed before the task it depends on', async () => {
    const f = fake({ plan: [t('c', 'reviewer', ['b']), t('b', 'product', ['a']), t('a', 'database')], fail: new Set(['database']) });
    const r = await runTeam({ request: 'x', agents, runAgent: f.runAgent, signal: signal() });
    expect(r.outcomes.map((o) => [o.task.id, o.status])).toEqual([
      ['c', 'skipped'],
      ['b', 'skipped'],
      ['a', 'failed'],
    ]);
  });

  it('treats a run that throws as failed', async () => {
    const f = fake({ plan: [t('a', 'product'), t('b', 'reviewer', ['a'])], throws: new Set(['product']) });
    const r = await runTeam({ request: 'x', agents, runAgent: f.runAgent, signal: signal() });
    expect(r.outcomes.map((o) => o.status)).toEqual(['failed', 'skipped']);
    expect(r.outcomes[0].reason).toBe('product crashed');
  });

  it('stops when the supervisor gives no plan', async () => {
    const f = fake({ plan: [] });
    const r = await runTeam({ request: 'x', agents, runAgent: f.runAgent, signal: signal() });
    expect(r.stoppedReason).toContain('the plan could not be run');
    expect(f.started).toEqual(['supervisor']);
  });

  it('stops when a mandatory reviewer is missing and the plan changes files', async () => {
    const team = agents.filter((a) => a.id !== 'security');
    const f = fake({ plan: [t('a', 'backend')] });
    const r = await runTeam({ request: 'x', agents: team, runAgent: f.runAgent, signal: signal() });
    expect(r.stoppedReason).toContain('security agent is missing');
    expect(f.started).toEqual(['supervisor']);
  });

  it('stops when the supervisor answer does not match its contract', async () => {
    const runAgent = async (a: AgentDefinition) => result(a.id, undefined, 0.01, ['missing plan']);
    const r = await runTeam({ request: 'x', agents, runAgent, signal: signal() });
    expect(r.stoppedReason).toBe('the supervisor gave no usable plan: missing plan');
    expect(r.usage.cost).toBeCloseTo(0.01);
  });

  it('stops cleanly when the supervisor run throws', async () => {
    const f = fake({ plan: [], throws: new Set(['supervisor']) });
    const events: TeamEvent[] = [];
    const r = await runTeam({ request: 'x', agents, runAgent: f.runAgent, signal: signal(), onEvent: (e) => events.push(e) });
    expect(r.stoppedReason).toBe('the supervisor could not plan: supervisor crashed');
    expect(events).toEqual([{ type: 'planning' }]);
  });

  it('starts nothing new after Stop, and marks the rest stopped', async () => {
    const ctrl = new AbortController();
    const f = fake({ plan: [t('a', 'backend'), t('b', 'qa', ['a'])], onRun: (id) => id === 'backend' && ctrl.abort() });
    const r = await runTeam({ request: 'x', agents, runAgent: f.runAgent, signal: ctrl.signal });
    expect(r.stoppedReason).toBe('stopped');
    expect(f.started).toEqual(['supervisor', 'backend']);
    expect(statuses(r)).toEqual({ a: 'stopped', b: 'stopped', 'malware-review': 'stopped', 'security-review': 'stopped' });
    expect(r.outcomes[0].reason).toContain('some of its changes may be in place');
  });

  it('lets running readers finish after Stop mid-wave, and starts none after', async () => {
    const ctrl = new AbortController();
    const plan = ['product', 'database', 'reviewer', 'privacy', 'security'].map((o, i) => t(`r${i}`, o));
    const f = fake({ plan, delays: { database: 10, reviewer: 10, privacy: 10 }, onDone: (id) => id === 'product' && ctrl.abort() });
    const r = await runTeam({ request: 'x', agents, runAgent: f.runAgent, signal: ctrl.signal });
    expect(f.started).toEqual(['supervisor', 'product', 'database', 'reviewer', 'privacy']);
    expect(r.outcomes.map((o) => o.status)).toEqual(['stopped', 'stopped', 'stopped', 'stopped', 'stopped']);
    expect(r.outcomes).toHaveLength(plan.length);
  });

  it('stops before planning work when stopped during planning', async () => {
    const ctrl = new AbortController();
    const f = fake({ plan: [t('a', 'backend')], onRun: () => ctrl.abort() });
    const r = await runTeam({ request: 'x', agents, runAgent: f.runAgent, signal: ctrl.signal });
    expect(r.stoppedReason).toBe('stopped');
    expect(r.plan).toEqual([]);
    expect(f.started).toEqual(['supervisor']);
  });

  it('starts nothing new once the cost limit is reached', async () => {
    const f = fake({ plan: [t('a', 'backend'), t('b', 'frontend'), t('c', 'qa')], cost: 0.5 });
    const r = await runTeam({ request: 'x', agents, runAgent: f.runAgent, signal: signal(), maxCostUsd: 1 });
    // supervisor 0.5 + backend 0.5 = 1.0, so frontend never starts.
    expect(f.started).toEqual(['supervisor', 'backend']);
    expect(r.stoppedReason).toBe('the cost limit of $1 was reached');
    expect(r.outcomes.map((o) => o.status)).toEqual(['done', 'stopped', 'stopped', 'stopped', 'stopped']);
  });

  it('checks the cost limit before each reader starts', async () => {
    const plan = ['product', 'database', 'reviewer', 'privacy'].map((o, i) => t(`r${i}`, o));
    // product finishes first and crosses the limit; the slots it frees
    // must not be filled.
    const f = fake({ plan: [...plan, t('r4', 'security')], cost: 0.3, delays: { database: 20, reviewer: 20, privacy: 20 } });
    const r = await runTeam({ request: 'x', agents, runAgent: f.runAgent, signal: signal(), maxCostUsd: 0.6 });
    expect(f.started).not.toContain('security');
    expect(r.stoppedReason).toBe('the cost limit of $0.6 was reached');
  });

  it('stops when a cost limit is set but costs are not reported', async () => {
    const f = fake({ plan: [t('a', 'product')], noCost: true });
    const r = await runTeam({ request: 'x', agents, runAgent: f.runAgent, signal: signal(), maxCostUsd: 5 });
    expect(r.stoppedReason).toBe('the cost is not known, so the cost limit cannot be checked');
    expect(f.started).toEqual(['supervisor']);
  });

  it('runs everything with no cost limit', async () => {
    const f = fake({ plan: [t('a', 'backend'), t('b', 'frontend')], cost: 5 });
    const r = await runTeam({ request: 'x', agents, runAgent: f.runAgent, signal: signal() });
    expect(r.outcomes.every((o) => o.status === 'done')).toBe(true);
  });

  it('reports when a cost was missing', async () => {
    const f = fake({ plan: [t('a', 'product')] });
    const runAgent = async (a: AgentDefinition, task: string, ctx: string | undefined) => {
      const r = await f.runAgent(a, task, ctx);
      return a.id === 'product' ? { ...r, allCostsReported: false, usage: emptyUsage() } : r;
    };
    const r = await runTeam({ request: 'x', agents, runAgent, signal: signal() });
    expect(r.allCostsReported).toBe(false);
  });

  it('keeps running when the event listener throws', async () => {
    const f = fake({ plan: [t('a', 'product')] });
    const r = await runTeam({
      request: 'x',
      agents,
      runAgent: f.runAgent,
      signal: signal(),
      onEvent: () => {
        throw new Error('ui bug');
      },
    });
    expect(statuses(r)).toEqual({ a: 'done' });
  });

  it('cuts a huge model-written value in an error', async () => {
    const f = fake({ plan: [t('a', 'x'.repeat(1_000_000))] });
    const r = await runTeam({ request: 'x', agents, runAgent: f.runAgent, signal: signal() });
    expect(r.stoppedReason!.length).toBeLessThan(200);
  });

  it('caps the risks it passes on', async () => {
    const runAgent = async (a: AgentDefinition) =>
      result(a.id, a.kind === 'supervisor' ? { summary: 's', plan: [t('a', 'product')], risks: Array(50).fill('y'.repeat(2000)), notTested: [] } : { summary: 's', notTested: [] });
    const r = await runTeam({ request: 'x', agents, runAgent, signal: signal() });
    expect(r.risks).toHaveLength(10);
    expect(r.risks[0]).toHaveLength(500);
  });

  it('refuses to run a team with no supervisor', async () => {
    const f = fake({ plan: [] });
    const r = await runTeam({ request: 'x', agents: agents.filter((a) => a.kind !== 'supervisor'), runAgent: f.runAgent, signal: signal() });
    expect(r.stoppedReason).toBe('the team has no supervisor');
    expect(f.started).toEqual([]);
  });

  it('gives the supervisor the planning context, and no one else', async () => {
    const f = fake({ plan: [t('a', 'product')] });
    await runTeam({ request: 'x', agents, runAgent: f.runAgent, signal: signal(), planningContext: 'earlier chat' });
    expect(f.contexts.get('supervisor')).toBe('earlier chat');
    expect(f.contexts.get('product')).toBeUndefined();
  });

  it('stops the run on a fatal error from a task, and returns it', async () => {
    const f = fake({ plan: [t('a', 'product'), t('b', 'database'), t('c', 'reviewer', ['a'])], throws: new Set(['product']), delays: { database: 10 } });
    const r = await runTeam({ request: 'x', agents, runAgent: f.runAgent, signal: signal(), isFatal: (e) => /product/.test(String((e as Error).message)) });
    expect((r.fatalError as Error).message).toBe('product crashed');
    expect(r.stoppedReason).toBe('the provider refused the request: product crashed');
    expect(statuses(r)).toEqual({ a: 'failed', b: 'done', c: 'stopped' });
  });

  it('returns a fatal error from the supervisor', async () => {
    const f = fake({ plan: [], throws: new Set(['supervisor']) });
    const r = await runTeam({ request: 'x', agents, runAgent: f.runAgent, signal: signal(), isFatal: () => true });
    expect((r.fatalError as Error).message).toBe('supervisor crashed');
  });

  it('does not call an ordinary error fatal', async () => {
    const f = fake({ plan: [t('a', 'product')], throws: new Set(['product']) });
    const r = await runTeam({ request: 'x', agents, runAgent: f.runAgent, signal: signal(), isFatal: () => false });
    expect(r.fatalError).toBeUndefined();
  });

  it('passes the plan task to runAgent', async () => {
    const seen: string[] = [];
    const f = fake({ plan: [t('a', 'product')] });
    await runTeam({
      request: 'x',
      agents,
      runAgent: (a, text, ctx, task) => {
        seen.push(task.id);
        return f.runAgent(a, text, ctx);
      },
      signal: signal(),
    });
    expect(seen).toEqual(['plan', 'a']);
  });
});
