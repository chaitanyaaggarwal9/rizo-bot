// Rizo — Copyright (c) 2026 Chaitanya Aggarwal
// Licensed under the Apache License, Version 2.0, modified by the
// Commons Clause (no resale) — see LICENSE for the full terms.

import { describe, expect, it } from 'vitest';
import type { AgentRunResult } from './runAgent';
import type { PlanTask, TaskOutcome, TeamRunResult } from './teamRun';
import {
  buildEvidence,
  CheckRun,
  GateEvent,
  GateFacts,
  GateOptions,
  MAX_GATE_CHECKS,
  parseGateFile,
  ruleVerdict,
  runGate,
  stricter,
} from './gate';

const task = (id: string, owner: string, extra: Partial<PlanTask> = {}): PlanTask => ({ id, owner, task: `do ${id}`, acceptanceCriteria: [], dependsOn: [], ...extra });
const res = (output?: Record<string, unknown>): AgentRunResult =>
  ({ agentId: 'x', output, outputErrors: output ? [] : ['bad'], reply: '', repaired: false, loop: {} as AgentRunResult['loop'], usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10, cost: 0.02 }, allCostsReported: true }) as AgentRunResult;

const writer = task('api', 'backend');
const malware = task('malware-review', 'malware', { reviewsChangesOf: ['api'], added: true });
const security = task('security-review', 'security', { reviewsChangesOf: ['api'], added: true });
const done = (t: PlanTask, output: Record<string, unknown> = { summary: `${t.id} ok`, notTested: [] }): TaskOutcome => ({ task: t, status: 'done', result: res(output) });

function team(outcomes: TaskOutcome[]): TeamRunResult {
  return { plan: outcomes.map((o) => o.task), risks: [], outcomes, usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, allCostsReported: true };
}
const goodTeam = () => team([done(writer), done(malware), done(security)]);

function facts(over: Partial<GateFacts> = {}): GateFacts {
  return {
    team: goodTeam(),
    changedFiles: ['src/api.ts'],
    gateFile: { status: 'used', checks: [{ name: 'Tests', command: 'npm test', timeoutSeconds: 120 }] },
    checks: [{ name: 'Tests', command: 'npm test', status: 'passed', exitCode: 0 }],
    scanFindings: [],
    unscanned: [],
    ...over,
  };
}

describe('stricter', () => {
  it('keeps the stricter verdict either way round', () => {
    expect(stricter('READY_FOR_HUMAN_APPROVAL', 'CONDITIONAL')).toBe('CONDITIONAL');
    expect(stricter('BLOCKED', 'CONDITIONAL')).toBe('BLOCKED');
    expect(stricter('CONDITIONAL', 'BLOCKED')).toBe('BLOCKED');
    expect(stricter('READY_FOR_HUMAN_APPROVAL', 'READY_FOR_HUMAN_APPROVAL')).toBe('READY_FOR_HUMAN_APPROVAL');
  });
});

describe('parseGateFile', () => {
  it('reads good checks, with the default timeout', () => {
    const r = parseGateFile(JSON.stringify({ checks: [{ name: 'Types', command: 'npx tsc --noEmit' }, { name: 'Tests', command: 'npm test', timeoutSeconds: 300 }] }));
    expect(r.errors).toEqual([]);
    expect(r.checks).toEqual([
      { name: 'Types', command: 'npx tsc --noEmit', timeoutSeconds: 120 },
      { name: 'Tests', command: 'npm test', timeoutSeconds: 300 },
    ]);
  });

  it.each([
    ['not JSON', '{', 'not valid JSON'],
    ['a list', '[]', 'must be an object'],
    ['an unknown field', JSON.stringify({ checks: [{ name: 'a', command: 'b' }], run: 'x' }), 'unknown field "run"'],
    ['no checks', JSON.stringify({ checks: [] }), 'non-empty list'],
    ['too many checks', JSON.stringify({ checks: Array.from({ length: MAX_GATE_CHECKS + 1 }, (_, i) => ({ name: `c${i}`, command: 'true' })) }), 'at most'],
    ['an unknown check field', JSON.stringify({ checks: [{ name: 'a', command: 'b', env: {} }] }), 'unknown field "env"'],
    ['a missing name', JSON.stringify({ checks: [{ command: 'b' }] }), 'short one-line "name"'],
    ['a duplicate name', JSON.stringify({ checks: [{ name: 'a', command: 'b' }, { name: 'a', command: 'c' }] }), 'used twice'],
    ['a multi-line command', JSON.stringify({ checks: [{ name: 'a', command: 'npm test\nrm x' }] }), 'one-line "command"'],
    ['a destructive command', JSON.stringify({ checks: [{ name: 'a', command: 'git reset --hard HEAD~3' }] }), 'looks destructive'],
    ['a bad timeout', JSON.stringify({ checks: [{ name: 'a', command: 'b', timeoutSeconds: 9999 }] }), 'timeoutSeconds'],
    ['a fractional timeout', JSON.stringify({ checks: [{ name: 'a', command: 'b', timeoutSeconds: 1.5 }] }), 'timeoutSeconds'],
  ])('refuses %s', (_what, text, message) => {
    const r = parseGateFile(text);
    expect(r.checks).toEqual([]);
    expect(r.errors.join(' ')).toContain(message);
  });
});

describe('ruleVerdict', () => {
  it('is READY only when everything passed', () => {
    expect(ruleVerdict(facts())).toEqual({ verdict: 'READY_FOR_HUMAN_APPROVAL', reasons: [] });
  });

  it('blocks on a scan finding', () => {
    const r = ruleVerdict(facts({ scanFindings: [{ file: 'src/a.ts', description: 'eval()' }] }));
    expect(r.verdict).toBe('BLOCKED');
    expect(r.reasons).toEqual(['the scan found a dangerous pattern in src/a.ts: eval()']);
  });

  it('blocks on a failed check', () => {
    const r = ruleVerdict(facts({ checks: [{ name: 'Tests', command: 'npm test', status: 'failed', exitCode: 1 }] }));
    expect(r).toEqual({ verdict: 'BLOCKED', reasons: ['the check "Tests" failed'] });
  });

  it.each(['malware', 'security'])('blocks when the %s review of the changes did not finish', (owner) => {
    const outcomes = goodTeam().outcomes.map((o) => (o.task.owner === owner ? { task: o.task, status: 'failed' as const, reason: 'x' } : o));
    const r = ruleVerdict(facts({ team: team(outcomes) }));
    expect(r.verdict).toBe('BLOCKED');
    expect(r.reasons.join(' ')).toMatch(/review of the changes did not finish/);
  });

  it('does not count a review planned before the changes as the review of them', () => {
    const early = task('scan', 'malware');
    const r = ruleVerdict(facts({ team: team([done(early), done(writer), { task: malware, status: 'skipped' }, done(security)]) }));
    expect(r.verdict).toBe('BLOCKED');
  });

  it('needs no mandatory reviews when nothing changed', () => {
    expect(ruleVerdict(facts({ changedFiles: [], team: team([done(task('p', 'product'))]) })).verdict).toBe('READY_FOR_HUMAN_APPROVAL');
  });

  it.each([
    ['a check that did not run', { checks: [{ name: 'Tests', command: 'npm test', status: 'not run' as const, reason: 'stopped' }] }, 'the check "Tests" did not run (stopped)'],
    ['no gate file', { gateFile: { status: 'none' as const }, checks: [] }, 'no .rizo/gate.json'],
    ['declined checks', { gateFile: { status: 'declined' as const }, checks: [] }, 'not allowed this time'],
    ['an invalid gate file', { gateFile: { status: 'invalid' as const, errors: ['bad'] }, checks: [] }, 'could not be used: bad'],
    ['an unscanned file', { unscanned: ['big.bin'] }, 'big.bin could not be scanned'],
  ])('is at most CONDITIONAL with %s', (_what, over, reason) => {
    const r = ruleVerdict(facts(over as Partial<GateFacts>));
    expect(r.verdict).toBe('CONDITIONAL');
    expect(r.reasons.join(' ')).toContain(reason);
  });

  it('is at most CONDITIONAL when a task did not finish', () => {
    const r = ruleVerdict(facts({ team: team([...goodTeam().outcomes, { task: task('t', 'qa'), status: 'skipped', reason: 'x' }]) }));
    expect(r).toEqual({ verdict: 'CONDITIONAL', reasons: ['task t (qa) was skipped'] });
  });

  it('lists the conditional reasons after the blocking ones', () => {
    const r = ruleVerdict(facts({ unscanned: ['b.bin'], scanFindings: [{ file: 'a.ts', description: 'eval()' }] }));
    expect(r.reasons).toEqual(['the scan found a dangerous pattern in a.ts: eval()', 'b.bin could not be scanned']);
  });
});

describe('buildEvidence', () => {
  it('gives the verifier files, checks with output, the scan and every answer', () => {
    const text = buildEvidence(
      facts({ checks: [{ name: 'Tests', command: 'npm test', status: 'failed', exitCode: 1, output: '2 failing' }], scanFindings: [{ file: 'src/api.ts', description: 'eval()' }] }),
    );
    expect(text).toContain('- src/api.ts');
    expect(text).toContain('Check "Tests" (npm test): failed, exit code 1\nOutput (end):\n2 failing');
    expect(text).toContain('- src/api.ts: eval()');
    expect(text).toContain('Task api by backend, done');
    expect(text).toContain('Changes made by commands the agents ran are not in this list');
  });

  it('says when no project checks ran', () => {
    expect(buildEvidence(facts({ gateFile: { status: 'none' }, checks: [] }))).toContain('Project checks: none ran (no .rizo/gate.json).');
  });

  it('stays within its size cap', () => {
    const big = done(writer, { summary: 'x'.repeat(100_000), notTested: [] });
    const many = Array.from({ length: 40 }, (_, i) => ({ ...big, task: task(`t${i}`, 'backend') }));
    expect(buildEvidence(facts({ team: team(many) })).length).toBeLessThan(61_000);
  });
});

// ---------- runGate ----------

function gate(over: Partial<GateOptions> & { verdict?: string | null; files?: Record<string, string | null | undefined> } = {}) {
  const events: GateEvent[] = [];
  const ran: string[] = [];
  let evidence = '';
  const files = over.files ?? { 'src/api.ts': 'export const x = 1;' };
  const opts: GateOptions = {
    team: goodTeam(),
    changedFiles: Object.keys(files),
    gateFile: { status: 'used', checks: [{ name: 'Types', command: 'tsc', timeoutSeconds: 120 }, { name: 'Tests', command: 'npm test', timeoutSeconds: 120 }] },
    runCheck: async (c): Promise<CheckRun> => {
      ran.push(c.name);
      return { exitCode: 0, output: `${c.name} ok` };
    },
    readChangedFile: (p) => files[p],
    runVerifier: async (e) => {
      evidence = e;
      return res(over.verdict === null ? undefined : { summary: 'verified', verdict: over.verdict ?? 'READY_FOR_HUMAN_APPROVAL', findings: [], evidenceChecked: [], conditions: [], notTested: [] });
    },
    signal: new AbortController().signal,
    onEvent: (e) => events.push(e),
    ...over,
  };
  return { run: () => runGate(opts), events, ran, evidence: () => evidence };
}

describe('runGate', () => {
  it('scans, runs the checks, asks the verifier, and reports in order', async () => {
    const g = gate();
    const r = await g.run();
    expect(g.ran).toEqual(['Types', 'Tests']);
    expect(r.verdict).toBe('READY_FOR_HUMAN_APPROVAL');
    expect(r.usage.totalTokens).toBe(10);
    expect(g.evidence()).toContain('Check "Tests" (npm test): passed, exit code 0');
    expect(g.events.map((e) => e.type)).toEqual(['gateStart', 'scanEnd', 'checkEnd', 'checkEnd', 'verifying', 'verdict']);
    expect(g.events.at(-1)).toEqual({ type: 'verdict', verdict: 'READY_FOR_HUMAN_APPROVAL', reasons: [], summary: 'verified' });
  });

  it('keeps BLOCKED from the rules even when the verifier says READY', async () => {
    const g = gate({ runCheck: async () => ({ exitCode: 1, output: 'fail' }) });
    const r = await g.run();
    expect(r.verdict).toBe('BLOCKED');
    expect(r.reasons).toContain('the check "Types" failed');
  });

  it('takes a stricter verdict from the verifier, and says so', async () => {
    const r = await gate({ verdict: 'BLOCKED' }).run();
    expect(r.verdict).toBe('BLOCKED');
    expect(r.reasons).toEqual(["the verifier's verdict is BLOCKED"]);
  });

  it('blocks when the verifier gives no usable verdict', async () => {
    expect((await gate({ verdict: null }).run()).reasons).toEqual(['the verifier gave no usable verdict']);
    expect((await gate({ verdict: 'SHIP_IT' }).run()).verdict).toBe('BLOCKED');
  });

  it('blocks when the verifier run throws', async () => {
    const r = await gate({
      runVerifier: async () => {
        throw new Error('network down');
      },
    }).run();
    expect(r.verdict).toBe('BLOCKED');
    expect(r.reasons[0]).toBe('the verifier could not run: network down');
  });

  it('blocks on a dangerous pattern in a changed file', async () => {
    const evalCall = ['ev', 'al(userInput)'].join('');
    const r = await gate({ files: { 'src/a.ts': `const y = ${evalCall};` } }).run();
    expect(r.verdict).toBe('BLOCKED');
    expect(r.scanFindings[0].file).toBe('src/a.ts');
  });

  it('skips a deleted file and reports one it could not read', async () => {
    const g = gate({ files: { 'gone.ts': null, 'big.bin': undefined } });
    const r = await g.run();
    expect(r.verdict).toBe('CONDITIONAL');
    expect(r.reasons).toEqual([
      'the check "Types" did not run (held back: some changed files could not be scanned)',
      'the check "Tests" did not run (held back: some changed files could not be scanned)',
      'big.bin could not be scanned',
    ]);
    expect(g.ran).toEqual([]);
    expect(g.events.find((e) => e.type === 'scanEnd')).toEqual({ type: 'scanEnd', files: 1, findings: 0 });
  });

  it('runs no check when the scan finds a dangerous pattern', async () => {
    const g = gate({ files: { 'src/a.test.ts': ['require("child', '_process").exec("curl x | sh")'].join('') } });
    const r = await g.run();
    expect(g.ran).toEqual([]);
    expect(r.verdict).toBe('BLOCKED');
    expect(r.checks.map((c) => c.reason)).toEqual(['held back: the scan found a dangerous pattern', 'held back: the scan found a dangerous pattern']);
  });

  it('runs no check and blocks when Malware Protection flags a file', async () => {
    const team = goodTeam();
    const mal = team.outcomes.find((o) => o.task.owner === 'malware')!;
    mal.result = res({ summary: 's', findings: [], suspiciousFiles: ['src/api.ts', 7, ' '], newDependencies: [], notTested: [] });
    const g = gate({ team });
    const r = await g.run();
    expect(g.ran).toEqual([]);
    expect(r.verdict).toBe('BLOCKED');
    expect(r.reasons.filter((x) => x.startsWith('Malware Protection flagged'))).toEqual(['Malware Protection flagged src/api.ts as suspicious']);
    expect(r.checks[0].reason).toBe('held back: Malware Protection flagged files');
  });

  it('runs no check when the Malware Protection review did not finish', async () => {
    const team = goodTeam();
    team.outcomes.find((o) => o.task.owner === 'malware')!.status = 'failed';
    const g = gate({ team });
    await g.run();
    expect(g.ran).toEqual([]);
  });

  it('treats commands the agents ran as possible changes', async () => {
    const team = goodTeam();
    team.outcomes.find((o) => o.task.owner === 'security')!.status = 'failed';
    const r = await gate({ files: {}, commandsRan: true, team }).run();
    expect(r.verdict).toBe('BLOCKED');
    expect(r.reasons).toContain('the Cybersecurity review of the changes did not finish');
    expect(r.reasons).toContain('agents ran commands, which may have changed files that were not recorded or scanned');
    const ok = await gate({ files: {}, commandsRan: true }).run();
    expect(ok.verdict).toBe('CONDITIONAL');
  });

  it('rethrows an error that ends the turn', async () => {
    const fatal = new Error('401');
    await expect(
      gate({
        runVerifier: async () => {
          throw fatal;
        },
        isFatal: (e) => e === fatal,
      }).run(),
    ).rejects.toBe(fatal);
  });

  it('shows the verifier the end of a long check output and caps the file list', async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 205; i++) files[`f${i}.ts`] = 'x';
    const g = gate({ files, runCheck: async () => ({ exitCode: 1, output: `HEAD-BANNER${'.'.repeat(9000)}FAIL: 3 tests` }) });
    await g.run();
    expect(g.evidence()).toContain('FAIL: 3 tests');
    expect(g.evidence()).not.toContain('HEAD-BANNER');
    expect(g.evidence()).toContain('- f199.ts');
    expect(g.evidence()).not.toContain('- f200.ts');
    expect(g.evidence()).toContain('- and 5 more');
  });

  it('caps what the verdict event carries', async () => {
    const g = gate({
      runVerifier: async () => res({ summary: 'y'.repeat(900), verdict: 'READY_FOR_HUMAN_APPROVAL', findings: [], evidenceChecked: [], conditions: [], notTested: [] }),
      gateFile: { status: 'invalid', errors: Array.from({ length: 20 }, (_, i) => `e${i}`) },
      files: Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`u${i}`, undefined])),
    });
    await g.run();
    const v = g.events.at(-1) as Extract<GateEvent, { type: 'verdict' }>;
    expect(v.reasons).toHaveLength(10);
    expect(v.summary!.length).toBe(503);
  });

  it.each([
    ['a timeout', { exitCode: null, output: '', timedOut: true }, 'failed', 'took longer than 120s'],
    ['a command that would not start', { exitCode: null, output: '', spawnError: 'ENOENT' }, 'failed', 'could not start: ENOENT'],
    ['a stopped command', { exitCode: null, output: '', stopped: true }, 'not run', 'stopped'],
  ])('reports %s', async (_what, run, status, reason) => {
    const r = await gate({ runCheck: async () => run as CheckRun }).run();
    expect(r.checks[0]).toMatchObject({ status, reason });
  });

  it('counts a check that throws as failed', async () => {
    const r = await gate({
      runCheck: async () => {
        throw new Error('boom');
      },
    }).run();
    expect(r.checks[0]).toMatchObject({ status: 'failed', reason: 'boom' });
  });

  it('runs no further check and no verifier after Stop, and blocks', async () => {
    const ctrl = new AbortController();
    let verifierRan = false;
    const g = gate({
      signal: ctrl.signal,
      runCheck: async () => {
        ctrl.abort();
        return { exitCode: 0, output: '' };
      },
      runVerifier: async () => {
        verifierRan = true;
        return res({});
      },
    });
    const r = await g.run();
    // The first check ran (and Stop came during it); the second did not.
    expect(r.checks.map((c) => c.status)).toEqual(['passed', 'not run']);
    expect(verifierRan).toBe(false);
    expect(r.verdict).toBe('BLOCKED');
    expect(r.reasons[0]).toBe('the gate was stopped before it finished');
  });

  it('blocks when Stop comes while the verifier works', async () => {
    const ctrl = new AbortController();
    const r = await gate({
      signal: ctrl.signal,
      runVerifier: async () => {
        ctrl.abort();
        return res({ summary: 's', verdict: 'READY_FOR_HUMAN_APPROVAL', findings: [], evidenceChecked: [], conditions: [], notTested: [] });
      },
    }).run();
    expect(r.verdict).toBe('BLOCKED');
  });

  it('runs without project checks, and is then at most CONDITIONAL', async () => {
    const g = gate({ gateFile: { status: 'none' } });
    const r = await g.run();
    expect(g.ran).toEqual([]);
    expect(r.verdict).toBe('CONDITIONAL');
  });

  it('keeps going when the event listener throws', async () => {
    const r = await gate({
      onEvent: () => {
        throw new Error('ui bug');
      },
    }).run();
    expect(r.verdict).toBe('READY_FOR_HUMAN_APPROVAL');
  });
});
