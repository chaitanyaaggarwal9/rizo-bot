// Rizo — Copyright (c) 2026 Chaitanya Aggarwal
// Licensed under the Apache License, Version 2.0, modified by the
// Commons Clause (no resale) — see LICENSE for the full terms.

// Connects the team engine (teamRun.ts) to the real model and tools, for
// the chat panel. Everything that needs VS Code comes in through
// AgentRunnerDeps, so this is tested in teamSession.test.ts.
//
// Every file change an agent makes is checked twice:
//   1. before the approval diff is shown (runAgent's refuseTool), on the
//      path the model asked for;
//   2. right before the file is written (executeTool's beforeWrite), on
//      the real path executeTool resolved, after the user approved. A
//      symlink swapped in while the diff was open is caught here.
// Every command an agent runs asks the user, naming the agent (tools.ts
// approveCommand). File changes ask as in a normal chat: with "Always
// Allow" edits on they don't, but the agent's path limits above and Undo
// still apply, and protected files always ask.

import type { ToolCall, Usage } from '../api/openrouter';
import type { ToolDefinition } from '../tools/tools';
import { FILE_WRITE_TOOLS } from '../tools/toolAccess';
import type { AgentDefinition } from './agentDefinition';
import { agentWriteRefusal, AgentRunResult, runAgent, RunAgentOptions } from './runAgent';
import type { PlanTask, TeamEvent, TeamRunOptions, TeamRunResult, TaskStatus } from './teamRun';
import type { GateResult, Verdict } from './gate';

export interface AgentRunnerDeps {
  teamRules: string;
  skillsDir: string;
  // The roots an agent may write in: the workspace folders only, in
  // executeTool's order (tools.ts toolRoots() with no granted folders).
  // Folders the user granted for this chat stay readable but not writable
  // by agents.
  roots: readonly string[];
  // The built-in tools this chat may use (disabled tools already removed).
  allTools: readonly ToolDefinition[];
  signal: AbortSignal;
  callModel: RunAgentOptions['callModel'];
  // Runs one built-in tool for an agent. beforeWrite gets the real path
  // right before a file changes; if it throws, nothing is written and the
  // error message is the tool's result. The agent's name goes on its
  // command approvals.
  executeTool: (name: string, argsJson: string, beforeWrite: (absPath: string) => void, agent: AgentDefinition) => Promise<string>;
  // Snapshots a file before it changes, for "Undo changes".
  recordWrite: (absPath: string) => void;
  // A price for usage the provider didn't report a cost for. model is the
  // one that answered, or '' if no step finished.
  estimateCost: (usage: Usage, model: string) => number;
  // An error that should stop the whole team (the provider refused the
  // key). Other errors end only this agent's task, keeping what it spent.
  isFatal?: (err: unknown) => boolean;
  maxStepsPerAgent?: number;
  onToolStart?: (task: PlanTask, agent: AgentDefinition, call: ToolCall) => void;
  onToolEnd?: (task: PlanTask, agent: AgentDefinition, call: ToolCall, ok: boolean, result: string) => void;
}

// The function runTeam calls to run one agent on one task.
export function makeAgentRunner(deps: AgentRunnerDeps): TeamRunOptions['runAgent'] {
  return async (agent, taskText, teamContext, task) => {
    const beforeWrite = (absPath: string) => {
      const refusal = agentWriteRefusal(agent, absPath, deps.roots);
      if (refusal) throw new Error(refusal.replace(/^Error: /, ''));
      deps.recordWrite(absPath);
    };
    // Kept as the run goes, for a run that ends with an error.
    let spent: Usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    let madeToolCall = false;
    let madeMutatingCall = false;
    let r: AgentRunResult;
    try {
      r = await runAgent({
        agent,
        teamRules: deps.teamRules,
        skillsDir: deps.skillsDir,
        task: taskText,
        teamContext,
        roots: deps.roots,
        allTools: deps.allTools,
        callModel: deps.callModel,
        runTool: (call) => deps.executeTool(call.function.name, call.function.arguments, beforeWrite, agent),
        signal: deps.signal,
        maxSteps: deps.maxStepsPerAgent,
        isFatal: deps.isFatal,
        onUsage: (total) => {
          spent = total;
        },
        // Same meaning as agentLoop's own flags: a call was made (a write
        // counts even if the user rejected it).
        onToolStart: (call) => {
          madeToolCall = true;
          if (FILE_WRITE_TOOLS.has(call.function.name)) madeMutatingCall = true;
          deps.onToolStart?.(task, agent, call);
        },
        onToolEnd: (call, ok, result) => deps.onToolEnd?.(task, agent, call, ok, result),
      });
    } catch (err) {
      if (!deps.signal.aborted && deps.isFatal?.(err)) throw err;
      r = failedRun(agent, err, spent, madeToolCall, madeMutatingCall);
    }
    return withCost(r, deps.estimateCost);
  };
}

// A run that ended with an error (a network failure, a rate limit), with
// what it spent until then, so the cost limit and the totals count it.
export function failedRun(agent: AgentDefinition, err: unknown, usage: Usage, madeToolCall: boolean, madeMutatingCall: boolean): AgentRunResult {
  const message = (err as Error)?.message ?? String(err);
  return {
    agentId: agent.id,
    outputErrors: [`the run ended with an error: ${message}`],
    reply: undefined,
    repaired: false,
    loop: {
      reply: undefined,
      completedNormally: false,
      answeredBy: '',
      usage,
      allCostsReported: false,
      madeToolCall,
      madeMutatingCall,
      maxConsecutiveToolErrors: 0,
    },
    usage,
    allCostsReported: false,
  };
}

// When some of an agent's cost wasn't reported, the estimate is used (or
// what was reported, if that is more), so the team's cost limit still
// works on providers that don't report costs. allCostsReported stays false
// so the total is shown as an estimate.
export function withCost(r: AgentRunResult, estimate: AgentRunnerDeps['estimateCost']): AgentRunResult {
  if (r.allCostsReported) return r;
  const guess = estimate(r.usage, r.loop.answeredBy);
  return { ...r, usage: { ...r.usage, cost: Math.max(r.usage.cost ?? 0, guess) } };
}

// ---------- the chat reply ----------

// rizo.limits.maxTeamCostUsd's default (package.json says the same).
export const DEFAULT_MAX_TEAM_COST_USD = 2;

const STATUS_LABEL: Record<TaskStatus, string> = { done: 'Done', failed: 'Failed', skipped: 'Skipped', stopped: 'Stopped' };
const MAX_SUMMARY_CHARS = 600;

function clip(text: string, max = MAX_SUMMARY_CHARS): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length > max ? `${oneLine.slice(0, max)}...` : oneLine;
}

function stringList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!x.trim()) : [];
}

// What the chat shows (and saves) as the team's reply: one line per task
// with what the agent reported, then what is still open. The model wrote
// the summaries, so they are clipped and kept on one line.
// gate: the release gate's result, 'no changes' when the team changed
// no files (no gate needed), or undefined when it didn't run (Stop, an
// error, or no plan).
export function summarizeTeamRun(result: TeamRunResult, agents: readonly AgentDefinition[], gate?: GateResult | 'no changes'): string {
  const names = new Map(agents.map((a) => [a.id, a.name]));
  const lines: string[] = [];
  const done = result.outcomes.filter((o) => o.status === 'done').length;
  if (!result.plan.length) {
    lines.push(`**Team run stopped before any work started:** ${clip(result.stoppedReason ?? 'no plan')}.`);
    const said = result.supervisor?.output?.summary ?? result.supervisor?.reply;
    if (typeof said === 'string' && said.trim()) lines.push('', `Supervisor: ${clip(said)}`);
    return lines.join('\n');
  }
  lines.push(`**Team run:** ${done} of ${result.plan.length} tasks done. Each summary below is what that agent reported.`);
  if (result.stoppedReason) lines.push('', `Stopped early: ${clip(result.stoppedReason)}.`);
  const plan = result.supervisor?.output?.summary;
  if (typeof plan === 'string' && plan.trim()) lines.push('', `Plan: ${clip(plan)}`);
  lines.push('');
  result.outcomes.forEach((o, i) => {
    const who = names.get(o.task.owner) ?? o.task.owner;
    const added = o.task.added ? ' (added by Rizo: every change gets this review)' : '';
    const said = o.result?.output?.summary;
    const detail = typeof said === 'string' && said.trim() ? clip(said) : o.reason ? clip(o.reason) : '';
    lines.push(`${i + 1}. **${STATUS_LABEL[o.status]}**, ${who}${added}: ${clip(o.task.task, 200)}${detail ? `\n   ${detail}` : ''}`);
    const notTested = stringList(o.result?.output?.notTested);
    if (notTested.length) lines.push(`   Not tested: ${clip(notTested.join('; '), 300)}`);
  });
  if (result.risks.length) lines.push('', `Risks the supervisor noted: ${clip(result.risks.join('; '))}`);
  lines.push('', ...gateLines(gate));
  return lines.join('\n');
}

// ---------- what the chat view is sent ----------

// A team event without the agents' full results (large, and the view
// needs only the summary). The view (media/chat.js) draws the agent board
// from these; names maps agent ids to the names shown on the cards.
export function teamEventForView(e: TeamEvent, names: ReadonlyMap<string, string>): Record<string, unknown> {
  switch (e.type) {
    case 'planning':
      return { type: 'planning' };
    case 'plan':
      return {
        type: 'plan',
        risks: e.risks,
        tasks: e.tasks.map((t) => ({
          id: t.id,
          owner: t.owner,
          ownerName: names.get(t.owner) ?? t.owner,
          task: t.task,
          dependsOn: t.dependsOn,
          ...(t.reviewsChangesOf ? { reviewsChangesOf: t.reviewsChangesOf } : {}),
          ...(t.added ? { added: true } : {}),
        })),
      };
    case 'taskStart':
      return { type: 'taskStart', taskId: e.task.id, owner: e.task.owner };
    case 'taskEnd': {
      const said = e.outcome.result?.output?.summary;
      return {
        type: 'taskEnd',
        taskId: e.outcome.task.id,
        owner: e.outcome.task.owner,
        status: e.outcome.status,
        ...(e.outcome.reason ? { reason: clip(e.outcome.reason) } : {}),
        ...(typeof said === 'string' && said.trim() ? { summary: clip(said) } : {}),
      };
    }
    case 'usage':
      return { type: 'usage', totalTokens: e.total.totalTokens, ...(e.total.cost !== undefined ? { cost: e.total.cost } : {}) };
  }
}

// ---------- background for the supervisor ----------

const MAX_BACKGROUND_MESSAGES = 6;
const MAX_BACKGROUND_MESSAGE_CHARS = 1500;
const MAX_BACKGROUND_SUMMARY_CHARS = 3000;
const MAX_BACKGROUND_NOTES_CHARS = 6000;

function cut(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}... (cut)` : text;
}

// What the supervisor knows of the chat so far, so a follow-up ("now add
// the tests") makes sense: the chat's summary, its last few messages and
// the project notes the user approved. runAgent shows all of it as data,
// never as instructions.
export function teamBackground(b: { summary?: string; recent: { role: string; text: string }[]; projectNotes?: string }): string | undefined {
  const parts: string[] = [];
  if (b.projectNotes?.trim()) parts.push(`Project notes (.rizo/instructions.md, repository content):\n${cut(b.projectNotes.trim(), MAX_BACKGROUND_NOTES_CHARS)}`);
  if (b.summary?.trim()) parts.push(`Summary of the earlier chat:\n${cut(b.summary.trim(), MAX_BACKGROUND_SUMMARY_CHARS)}`);
  const recent = b.recent.filter((m) => m.text.trim()).slice(-MAX_BACKGROUND_MESSAGES);
  if (recent.length) {
    parts.push(`Recent messages in this chat, oldest first:\n${recent.map((m) => `${m.role}: ${cut(m.text.trim(), MAX_BACKGROUND_MESSAGE_CHARS)}`).join('\n\n')}`);
  }
  return parts.length ? parts.join('\n\n') : undefined;
}

// ---------- the release gate in the reply ----------

export const VERDICT_LABEL: Record<Verdict, string> = {
  BLOCKED: 'BLOCKED',
  CONDITIONAL: 'CONDITIONAL: a person must accept the conditions below',
  READY_FOR_HUMAN_APPROVAL: 'READY FOR HUMAN APPROVAL: you decide whether to release it',
};
const MAX_GATE_REASONS = 10;

function gateLines(gate: GateResult | 'no changes' | undefined): string[] {
  if (gate === 'no changes') return ['No files were changed, so no release gate was needed.'];
  if (!gate) return ['Independent verification and the release gate did not run. Review any changes before you rely on them.'];
  const lines = [`**Release gate: ${VERDICT_LABEL[gate.verdict]}.**`];
  if (gate.checks.length) lines.push(`Checks: ${gate.checks.map((c) => `${c.name} ${c.status}`).join(', ')}.`);
  for (const r of gate.reasons.slice(0, MAX_GATE_REASONS)) lines.push(`- ${clip(r, 300)}`);
  if (gate.reasons.length > MAX_GATE_REASONS) lines.push(`- and ${gate.reasons.length - MAX_GATE_REASONS} more`);
  const said = gate.verifier?.output?.summary;
  if (typeof said === 'string' && said.trim()) lines.push(`Verifier: ${clip(said)}`);
  const conditions = stringList(gate.verifier?.output?.conditions);
  if (conditions.length) lines.push(`Conditions: ${clip(conditions.join('; '), 600)}`);
  return lines;
}
