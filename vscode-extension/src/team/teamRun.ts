// Rizo — Copyright (c) 2026 Chaitanya Aggarwal
// Licensed under the Apache License, Version 2.0, modified by the
// Commons Clause (no resale) — see LICENSE for the full terms.

// Runs the agent team on one request. The supervisor plans; the plan is
// checked (known owners, no cycles, size limits); then tasks run in a safe
// order:
//   - a writer runs alone: two agents never change files at the same time,
//     and nobody reads files while they are being changed;
//   - read-only agents whose dependencies are done run together, a few at
//     a time;
//   - if the plan changes anything, Malware Protection and Cybersecurity
//     review the changes once every writer has finished, even writers that
//     failed or were cut short, since those may have changed files too;
//   - any other task whose dependency did not finish well is skipped;
//   - nothing new starts after Stop or once the cost limit is reached (the
//     limit is checked before each agent starts; agents already running
//     finish).
// Every planned task ends with exactly one outcome. A task that never ran
// (skipped, stopped, blocked) gets a taskEnd event without a taskStart.
// How one agent runs comes in through TeamRunOptions.runAgent, so this
// file has no 'vscode' import and is tested in teamRun.test.ts. The
// verifier and the release gate come after this, in the gate step.

import type { Usage } from '../api/openrouter';
import type { AgentDefinition } from './agentDefinition';
import type { AgentRunResult } from './runAgent';

export const MAX_PLAN_TASKS = 12;
export const MAX_PARALLEL_READERS = 4;
const MAX_TASK_CHARS = 4000;
const MAX_CRITERIA = 10;
const MAX_LIST_ITEM_CHARS = 500;
const MAX_RISKS = 10;
// The largest part of one agent's answer passed on to the next.
const MAX_CONTEXT_CHARS_PER_TASK = 12_000;
// Reviewers every change must get, in this order.
export const ALWAYS_REVIEW_CHANGES = ['malware', 'security'] as const;

export interface PlanTask {
  id: string;
  owner: string;
  task: string;
  acceptanceCriteria: string[];
  dependsOn: string[];
  // Set on the mandatory reviews: the writer tasks whose changes this task
  // reviews. It waits until all of them have finished, however they ended,
  // and runs if any of them ran.
  reviewsChangesOf?: string[];
  // Added by Rizo, not by the supervisor.
  added?: boolean;
}

export type TaskStatus = 'done' | 'failed' | 'skipped' | 'stopped';

export interface TaskOutcome {
  task: PlanTask;
  status: TaskStatus;
  result?: AgentRunResult;
  // Why it failed, was skipped or was stopped.
  reason?: string;
}

export type TeamEvent =
  | { type: 'planning' }
  | { type: 'plan'; tasks: PlanTask[]; risks: string[] }
  | { type: 'taskStart'; task: PlanTask }
  // Also sent for a task that never started (no taskStart before it).
  | { type: 'taskEnd'; outcome: TaskOutcome }
  | { type: 'usage'; total: Usage };

export interface TeamRunOptions {
  request: string;
  agents: readonly AgentDefinition[];
  // Runs one agent on one task. taskText includes the acceptance
  // criteria; teamContext is earlier agents' results.
  runAgent: (agent: AgentDefinition, taskText: string, teamContext: string | undefined, task: PlanTask) => Promise<AgentRunResult>;
  signal: AbortSignal;
  // Stop starting new tasks once the total cost (USD) reaches this. 0 or
  // undefined means no limit. With a limit, a run whose cost isn't known
  // stops too, since the limit can't be checked.
  maxCostUsd?: number;
  onEvent?: (event: TeamEvent) => void;
  // Background for the supervisor only (the recent chat, project notes),
  // passed to it as data like other agents' results.
  planningContext?: string;
  // An error no later agent could get past, such as the provider refusing
  // the key. The run stops, and the error is returned as fatalError.
  isFatal?: (err: unknown) => boolean;
}

export interface TeamRunResult {
  supervisor?: AgentRunResult;
  plan: PlanTask[];
  risks: string[];
  outcomes: TaskOutcome[];
  usage: Usage;
  allCostsReported: boolean;
  // Set when the run ended early: no usable plan, Stop or the cost limit.
  stoppedReason?: string;
  // The error that stopped the run, when isFatal said so.
  fatalError?: unknown;
}

// ---------- plan ----------

function isStringList(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string');
}

// A model-written value, cut short for an error message.
function shown(v: unknown): string {
  const s = String(v);
  return s.length > 40 ? `${s.slice(0, 40)}...` : s;
}

// Turns the supervisor's plan into tasks, refusing anything Rizo can't run
// safely. Returns the tasks or the problems.
export function parsePlan(raw: unknown, agents: readonly AgentDefinition[]): { tasks: PlanTask[]; errors: string[] } {
  const errors: string[] = [];
  if (!Array.isArray(raw) || raw.length === 0) return { tasks: [], errors: ['the plan has no tasks'] };
  if (raw.length > MAX_PLAN_TASKS) return { tasks: [], errors: [`the plan has ${raw.length} tasks; the limit is ${MAX_PLAN_TASKS}`] };
  const specialists = new Set(agents.filter((a) => a.kind === 'specialist').map((a) => a.id));
  const tasks: PlanTask[] = [];
  raw.forEach((item, i) => {
    const where = `task ${i + 1}`;
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      errors.push(`${where} is not an object`);
      return;
    }
    const t = item as Record<string, unknown>;
    const id = typeof t.id === 'string' ? t.id.trim() : '';
    if (!/^[A-Za-z0-9_-]{1,24}$/.test(id)) errors.push(`${where} needs a short id (letters, digits, - or _)`);
    if (typeof t.owner !== 'string' || !specialists.has(t.owner)) errors.push(`${where} has an unknown owner "${shown(t.owner)}"`);
    if (typeof t.task !== 'string' || !t.task.trim()) errors.push(`${where} has no task text`);
    else if (t.task.length > MAX_TASK_CHARS) errors.push(`${where} task text is too long`);
    const criteria = t.acceptanceCriteria ?? [];
    const deps = t.dependsOn ?? [];
    if (!isStringList(criteria) || criteria.length > MAX_CRITERIA || criteria.some((c) => c.length > MAX_LIST_ITEM_CHARS)) {
      errors.push(`${where} acceptanceCriteria must be at most ${MAX_CRITERIA} short strings`);
    }
    if (!isStringList(deps) || deps.length > MAX_PLAN_TASKS) errors.push(`${where} dependsOn must be a short list of task ids`);
    tasks.push({
      id,
      owner: String(t.owner),
      task: typeof t.task === 'string' ? t.task.trim() : '',
      acceptanceCriteria: isStringList(criteria) ? criteria : [],
      dependsOn: isStringList(deps) ? [...new Set(deps)] : [],
    });
  });
  if (errors.length) return { tasks: [], errors };

  const ids = new Set<string>();
  for (const t of tasks) {
    if (ids.has(t.id)) errors.push(`task id "${t.id}" is used twice`);
    ids.add(t.id);
  }
  for (const t of tasks) {
    for (const d of t.dependsOn) {
      if (d === t.id) errors.push(`task "${t.id}" depends on itself`);
      else if (!ids.has(d)) errors.push(`task "${t.id}" depends on unknown task "${shown(d)}"`);
    }
  }
  if (!errors.length && hasCycle(tasks)) errors.push('the plan has a dependency cycle');
  return errors.length ? { tasks: [], errors } : { tasks, errors };
}

// Every task a task waits for: its dependencies, and for a mandatory
// review, the writers it reviews.
function waitsFor(t: PlanTask): string[] {
  return [...t.dependsOn, ...(t.reviewsChangesOf ?? [])];
}

export function hasCycle(tasks: readonly PlanTask[]): boolean {
  const edges = new Map(tasks.map((t) => [t.id, waitsFor(t)]));
  const state = new Map<string, 1 | 2>(); // 1 visiting, 2 done
  const visit = (id: string): boolean => {
    if (state.get(id) === 2) return false;
    if (state.get(id) === 1) return true;
    state.set(id, 1);
    for (const d of edges.get(id) ?? []) if (visit(d)) return true;
    state.set(id, 2);
    return false;
  };
  return tasks.some((t) => visit(t.id));
}

// Every task that, directly or through others, waits for this one.
function downstreamOf(id: string, tasks: readonly PlanTask[]): Set<string> {
  const found = new Set<string>();
  const stack = [id];
  while (stack.length) {
    const cur = stack.pop()!;
    for (const t of tasks) {
      if (!found.has(t.id) && waitsFor(t).includes(cur)) {
        found.add(t.id);
        stack.push(t.id);
      }
    }
  }
  return found;
}

// If any task changes files, each mandatory reviewer must review all the
// changes. A planned review that no writer waits for becomes that review;
// otherwise (for example a scan planned before the build) it stays as
// planned and a review after the writers is added. Refuses a plan with
// writers when a mandatory reviewer is missing or not a read-only
// specialist.
export function addMandatoryReviews(tasks: readonly PlanTask[], agents: readonly AgentDefinition[]): { tasks: PlanTask[]; error?: string } {
  const byId = new Map(agents.map((a) => [a.id, a]));
  const writers = tasks.filter((t) => byId.get(t.owner)?.access === 'write').map((t) => t.id);
  if (!writers.length) return { tasks: [...tasks] };
  for (const reviewer of ALWAYS_REVIEW_CHANGES) {
    const a = byId.get(reviewer);
    if (!a || a.kind !== 'specialist' || a.access !== 'read') {
      return { tasks: [], error: `the ${reviewer} agent is missing or not a read-only reviewer, so changes can't be checked` };
    }
  }
  const result = tasks.map((t) => ({ ...t, dependsOn: [...t.dependsOn] }));
  const usedIds = new Set(result.map((t) => t.id));
  const upstreamOfWriters = new Set(result.filter((t) => writers.some((w) => downstreamOf(t.id, result).has(w))).map((t) => t.id));
  for (const reviewer of ALWAYS_REVIEW_CHANGES) {
    const planned = result.find((t) => t.owner === reviewer && !upstreamOfWriters.has(t.id));
    if (planned) {
      planned.reviewsChangesOf = [...writers];
      continue;
    }
    let id = `${reviewer}-review`;
    for (let n = 2; usedIds.has(id); n++) id = `${reviewer}-review-${n}`;
    usedIds.add(id);
    result.push({
      id,
      owner: reviewer,
      task:
        reviewer === 'malware'
          ? 'Review every file the team changed in this run for malicious or obfuscated code, unsafe scripts and suspicious dependencies.'
          : 'Do a defensive security assessment of every change the team made in this run.',
      acceptanceCriteria: [],
      dependsOn: [],
      reviewsChangesOf: [...writers],
      added: true,
    });
  }
  // Can't happen (a reviewer chosen above is downstream of no writer), but
  // a cycle would leave tasks waiting forever, so it's checked.
  if (hasCycle(result)) return { tasks: [], error: 'the plan has a dependency cycle once the mandatory reviews are added' };
  return { tasks: result };
}

// ---------- run ----------

export function addUsage(a: Usage, b: Usage): Usage {
  const sum: Usage = {
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    totalTokens: a.totalTokens + b.totalTokens,
  };
  if (a.cost !== undefined || b.cost !== undefined) sum.cost = (a.cost ?? 0) + (b.cost ?? 0);
  return sum;
}

// What earlier agents reported, as JSON the next agent reads as data: the
// task's dependencies and, for a mandatory review, the writers it reviews.
// Long answers are cut, and say so.
export function teamContextFor(task: PlanTask, done: ReadonlyMap<string, TaskOutcome>): string | undefined {
  const parts = [...new Set(waitsFor(task))]
    .map((id) => done.get(id))
    // Tasks that ran: an answer, or a failure whose changes may be there.
    .filter((o): o is TaskOutcome => !!o && (!!o.result || o.status === 'failed'))
    .map((o) => {
      const how = o.status === 'done' ? '' : ` (this task ${o.status}; its changes may be incomplete)`;
      let answer: string;
      if (o.result?.output) {
        answer = JSON.stringify(o.result.output, null, 1);
        if (answer.length > MAX_CONTEXT_CHARS_PER_TASK) answer = answer.slice(0, MAX_CONTEXT_CHARS_PER_TASK) + '\n... (cut: answer too long)';
      } else {
        answer = `(no usable answer: ${(o.reason ?? 'unknown').slice(0, MAX_LIST_ITEM_CHARS)}). Check the workspace for anything it changed.`;
      }
      return `Task ${o.task.id} by ${o.task.owner}${how}: ${o.task.task}\nAnswer:\n${answer}`;
    });
  return parts.length ? parts.join('\n\n') : undefined;
}

function taskText(task: PlanTask): string {
  if (!task.acceptanceCriteria.length) return task.task;
  return `${task.task}\n\nAcceptance criteria:\n${task.acceptanceCriteria.map((c) => `- ${c}`).join('\n')}`;
}

export async function runTeam(opts: TeamRunOptions): Promise<TeamRunResult> {
  const { agents, signal } = opts;
  const byId = new Map(agents.map((a) => [a.id, a]));
  const result: TeamRunResult = { plan: [], risks: [], outcomes: [], usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, allCostsReported: true };
  // A bug in whoever listens must not break the run.
  const emit = (event: TeamEvent) => {
    try {
      opts.onEvent?.(event);
    } catch {
      /* ignored */
    }
  };
  const account = (r: AgentRunResult) => {
    result.usage = addUsage(result.usage, r.usage);
    if (!r.allCostsReported) result.allCostsReported = false;
    emit({ type: 'usage', total: result.usage });
  };
  const stopReason = (): string | undefined => {
    if (signal.aborted) return 'stopped';
    if (!opts.maxCostUsd) return undefined;
    if (result.usage.totalTokens > 0 && result.usage.cost === undefined) return 'the cost is not known, so the cost limit cannot be checked';
    if ((result.usage.cost ?? 0) >= opts.maxCostUsd) return `the cost limit of $${opts.maxCostUsd} was reached`;
    return undefined;
  };

  const supervisor = agents.find((a) => a.kind === 'supervisor');
  if (!supervisor) return { ...result, stoppedReason: 'the team has no supervisor' };

  emit({ type: 'planning' });
  let sup: AgentRunResult;
  try {
    sup = await opts.runAgent(supervisor, opts.request, opts.planningContext, { id: 'plan', owner: supervisor.id, task: opts.request, acceptanceCriteria: [], dependsOn: [] });
  } catch (err: any) {
    if (signal.aborted) return { ...result, stoppedReason: 'stopped' };
    return { ...result, stoppedReason: `the supervisor could not plan: ${err?.message ?? String(err)}`, ...(opts.isFatal?.(err) ? { fatalError: err } : {}) };
  }
  result.supervisor = sup;
  account(sup);
  if (signal.aborted) return { ...result, stoppedReason: 'stopped' };
  if (!sup.output) return { ...result, stoppedReason: `the supervisor gave no usable plan: ${sup.outputErrors.join('; ')}` };

  const parsed = parsePlan(sup.output.plan, agents);
  if (parsed.errors.length) return { ...result, stoppedReason: `the plan could not be run: ${parsed.errors.join('; ')}` };
  const withReviews = addMandatoryReviews(parsed.tasks, agents);
  if (withReviews.error) return { ...result, stoppedReason: `the plan could not be run: ${withReviews.error}` };
  result.plan = withReviews.tasks;
  result.risks = isStringList(sup.output.risks) ? sup.output.risks.slice(0, MAX_RISKS).map((r) => r.slice(0, MAX_LIST_ITEM_CHARS)) : [];
  emit({ type: 'plan', tasks: result.plan, risks: result.risks });

  const isWriter = (t: PlanTask) => byId.get(t.owner)?.access === 'write';
  const finished = new Map<string, TaskOutcome>();
  const running = new Map<string, Promise<void>>();
  const finish = (outcome: TaskOutcome) => {
    finished.set(outcome.task.id, outcome);
    emit({ type: 'taskEnd', outcome });
  };
  const started = new Set<string>();
  const start = (task: PlanTask) => {
    started.add(task.id);
    emit({ type: 'taskStart', task });
    const agent = byId.get(task.owner)!;
    const p = (async () => {
      let outcome: TaskOutcome;
      try {
        const r = await opts.runAgent(agent, taskText(task), teamContextFor(task, finished), task);
        account(r);
        if (signal.aborted) {
          outcome = { task, status: 'stopped', result: r, reason: 'stopped while this agent was working; some of its changes may be in place' };
        } else if (r.output) {
          outcome = { task, status: 'done', result: r };
        } else {
          outcome = { task, status: 'failed', result: r, reason: r.outputErrors.join('; ') || 'no usable answer' };
        }
      } catch (err: any) {
        outcome = { task, status: signal.aborted ? 'stopped' : 'failed', reason: err?.message ?? String(err) };
        if (!signal.aborted && opts.isFatal?.(err)) {
          result.fatalError ??= err;
          result.stoppedReason ??= `the provider refused the request: ${err?.message ?? String(err)}`;
        }
      }
      running.delete(task.id);
      finish(outcome);
    })();
    running.set(task.id, p);
  };
  // Whether a task's dependencies let it run: undefined while waiting,
  // otherwise ok or the reason it never will.
  const readiness = (t: PlanTask): { ok: true } | { ok: false; reason: string } | undefined => {
    for (const d of t.dependsOn) {
      const o = finished.get(d);
      if (!o) return undefined;
      if (o.status !== 'done') return { ok: false, reason: `depends on ${d}, which ${o.status === 'skipped' ? 'was skipped' : o.status}` };
    }
    if (t.reviewsChangesOf) {
      const outcomes = t.reviewsChangesOf.map((w) => finished.get(w));
      if (outcomes.some((o) => !o)) return undefined;
      // A writer that started may have changed files, however it ended.
      if (!t.reviewsChangesOf.some((w) => started.has(w))) {
        return { ok: false, reason: 'no writer ran, so there are no changes to review' };
      }
    }
    return { ok: true };
  };

  for (;;) {
    // After Stop or at the cost limit: let running agents finish, then
    // mark everything left as stopped.
    const why = result.stoppedReason ?? stopReason();
    if (why) {
      result.stoppedReason = why;
      if (running.size) {
        await Promise.race(running.values());
        continue;
      }
      for (const t of result.plan) if (!finished.has(t.id)) finish({ task: t, status: 'stopped', reason: why });
      break;
    }
    // Settle tasks that can never run. Plan order is not dependency order,
    // so repeat until nothing changes.
    for (let changed = true; changed; ) {
      changed = false;
      for (const t of result.plan) {
        if (finished.has(t.id) || running.has(t.id)) continue;
        const r = readiness(t);
        if (r && !r.ok) {
          finish({ task: t, status: 'skipped', reason: r.reason });
          changed = true;
        }
      }
    }
    const ready = result.plan.filter((t) => !finished.has(t.id) && !running.has(t.id) && readiness(t)?.ok);
    // A writer only starts when nothing runs, and the loop then waits for
    // it, so this can't be true here today. It is checked anyway: nothing
    // may ever start beside a writer.
    const writerRunning = [...running.keys()].some((id) => isWriter(result.plan.find((t) => t.id === id)!));
    if (!writerRunning) {
      const writer = ready.find(isWriter);
      // A ready writer waits for running readers to finish, then runs
      // alone; no new reader starts meanwhile.
      const toStart = writer ? (running.size === 0 ? [writer] : []) : ready;
      // Costs only change when an agent finishes, so the limit checked at
      // the top of the loop holds for every start here. Readers started
      // together can still go over it by up to their own cost.
      for (const t of toStart) {
        if (running.size >= MAX_PARALLEL_READERS) break;
        start(t);
      }
    }
    if (!running.size) {
      if (finished.size < result.plan.length) {
        // Nothing runs and nothing can start: tasks are waiting on each
        // other. parsePlan and addMandatoryReviews rule this out; if it
        // ever happens, it is reported rather than hidden.
        result.stoppedReason = 'some tasks were waiting on each other';
        for (const t of result.plan) if (!finished.has(t.id)) finish({ task: t, status: 'failed', reason: 'blocked: its dependencies could never finish' });
      }
      break;
    }
    await Promise.race(running.values());
  }

  result.outcomes = result.plan.map((t) => finished.get(t.id)!);
  if (signal.aborted && !result.stoppedReason) result.stoppedReason = 'stopped';
  return result;
}
