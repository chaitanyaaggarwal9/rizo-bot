// Rizo — Copyright (c) 2026 Chaitanya Aggarwal
// Licensed under the Apache License, Version 2.0, modified by the
// Commons Clause (no resale) — see LICENSE for the full terms.

import { describe, expect, it } from 'vitest';
import type { ChatMessage, ToolCall, Usage } from '../api/openrouter';
import { AgentLoopOptions, ModelStep, planModeRefusal, runAgentLoop, stepLimitReply, truncatedCallMessage } from './agentLoop';

let nextId = 0;
function call(name: string, args = '{}'): ToolCall {
  return { id: `call_${++nextId}`, type: 'function', function: { name, arguments: args } } as ToolCall;
}

function usage(total: number, cost?: number): Usage {
  return { promptTokens: total - 1, completionTokens: 1, totalTokens: total, ...(cost === undefined ? {} : { cost }) };
}

function answer(content: string | null, u = usage(10, 0.01)): ModelStep {
  return { model: 'm1', message: { role: 'assistant', content }, usage: u };
}

function tools(calls: ToolCall[], u = usage(10, 0.01), finishReason?: string): ModelStep {
  return { model: 'm1', message: { role: 'assistant', content: null, tool_calls: calls }, usage: u, finishReason };
}

// Runs the loop against a scripted model. Each model step is taken in
// order; tool results come from results (by tool name) or default to "ok".
function setup(steps: ModelStep[], over: Partial<AgentLoopOptions> = {}, results: Record<string, string> = {}) {
  const log: string[] = [];
  const seenByModel: number[] = [];
  const messages: ChatMessage[] = [{ role: 'user', content: 'do it' }];
  let i = 0;
  const opts: AgentLoopOptions = {
    messages,
    maxSteps: 0,
    signal: new AbortController().signal,
    callModel: async (msgs) => {
      seenByModel.push(msgs.length);
      log.push('model');
      if (i >= steps.length) throw new Error('script ran out');
      return steps[i++];
    },
    runTool: async (c) => {
      log.push(`run ${c.function.name}`);
      return results[c.function.name] ?? `ok ${c.function.name}`;
    },
    onToolStart: (c) => log.push(`start ${c.function.name}`),
    onToolEnd: (c, ok) => log.push(`end ${c.function.name} ${ok}`),
    ...over,
  };
  return { opts, log, messages, seenByModel, calls: () => i };
}

describe('runAgentLoop', () => {
  it('returns a direct answer without touching the history', async () => {
    const totals: number[] = [];
    const { opts, messages } = setup([answer('Hello')], { onUsage: (u) => totals.push(u.totalTokens) });
    const r = await runAgentLoop(opts);
    expect(r).toMatchObject({ reply: 'Hello', completedNormally: true, answeredBy: 'm1', madeToolCall: false, madeMutatingCall: false });
    expect(r.usage).toEqual({ promptTokens: 9, completionTokens: 1, totalTokens: 10, cost: 0.01 });
    expect(totals).toEqual([10]);
    expect(messages).toHaveLength(1);
  });

  it('treats a null answer as an empty reply', async () => {
    const r = await runAgentLoop(setup([answer(null)]).opts);
    expect(r.reply).toBe('');
    expect(r.completedNormally).toBe(true);
  });

  it('runs tool calls in order and feeds every result back to the model', async () => {
    const a = call('read_file');
    const b = call('search_files');
    const { opts, log, messages, seenByModel } = setup([tools([a, b]), answer('Done')]);
    const r = await runAgentLoop(opts);
    expect(log).toEqual(['model', 'start read_file', 'run read_file', 'end read_file true', 'start search_files', 'run search_files', 'end search_files true', 'model']);
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'tool']);
    expect(messages[1].tool_calls).toEqual([a, b]);
    expect(messages[2]).toEqual({ role: 'tool', tool_call_id: a.id, content: 'ok read_file' });
    expect(messages[3].tool_call_id).toBe(b.id);
    // The second model call saw the assistant message and both results.
    expect(seenByModel).toEqual([1, 4]);
    expect(r).toMatchObject({ reply: 'Done', completedNormally: true, madeToolCall: true, madeMutatingCall: false });
  });

  it('marks a turn that changed files', async () => {
    const r = await runAgentLoop(setup([tools([call('edit_file', '{"path":"a"}')]), answer('ok')]).opts);
    expect(r.madeMutatingCall).toBe(true);
  });

  it('adds up usage across round-trips and keeps the last model', async () => {
    const steps = [tools([call('read_file')], usage(5, 0.1)), { ...answer('x', usage(7, 0.2)), model: 'm2' }];
    const totals: number[] = [];
    const r = await runAgentLoop(setup(steps, { onUsage: (u) => totals.push(u.totalTokens) }).opts);
    expect(r.usage.totalTokens).toBe(12);
    expect(r.usage.cost).toBeCloseTo(0.3);
    expect(r.allCostsReported).toBe(true);
    expect(r.answeredBy).toBe('m2');
    expect(totals).toEqual([5, 12]);
  });

  it('says costs are incomplete when any round-trip reports none', async () => {
    const r = await runAgentLoop(setup([tools([call('read_file')], usage(5)), answer('x', usage(5, 0.2))]).opts);
    expect(r.allCostsReported).toBe(false);
  });

  it('stops at the step limit without a reply', async () => {
    const { opts, calls } = setup([tools([call('read_file')]), tools([call('read_file')]), answer('never')], { maxSteps: 2 });
    const r = await runAgentLoop(opts);
    expect(r.reply).toBeUndefined();
    expect(r.completedNormally).toBe(false);
    expect(calls()).toBe(2);
  });

  it('has no step limit when maxSteps is 0', async () => {
    const steps = [...Array.from({ length: 6 }, () => tools([call('read_file')])), answer('finally')];
    const r = await runAgentLoop(setup(steps).opts);
    expect(r.reply).toBe('finally');
  });

  it('gives a refusal as the result instead of running the tool', async () => {
    const { opts, log, messages } = setup([tools([call('write_file', '{}')]), answer('ok')], {
      refuseTool: (name) => (name === 'write_file' ? 'Error: not allowed here' : undefined),
    });
    await runAgentLoop(opts);
    expect(log).not.toContain('run write_file');
    expect(log).toContain('end write_file false');
    expect(messages[2].content).toBe('Error: not allowed here');
  });

  // As in plan mode: write_file is refused, but a cut-off write still gets
  // the "split it up" guidance, which is what the model needs to hear.
  it('explains a cut-off file write instead of running it, ahead of any refusal', async () => {
    const cut = call('write_file', '{"path":"a","content":"half');
    const asked: string[] = [];
    const { opts, log, messages } = setup([tools([call('read_file'), cut], usage(10, 0.01), 'length'), answer('ok')], {
      refuseTool: (name) => {
        asked.push(name);
        return name === 'write_file' ? 'Error: plan mode is on' : undefined;
      },
    });
    await runAgentLoop(opts);
    expect(log).not.toContain('run write_file');
    expect(messages[3].content).toBe(truncatedCallMessage('write_file'));
    expect(messages[3].content).toMatch(/^Error: this write_file call was cut off/);
    // read_file (not the last call) was checked and run normally; the
    // cut-off write never reached the refusal check.
    expect(asked).toEqual(['read_file']);
    expect(log).toContain('run read_file');
  });

  it('runs a cut-off reply normally when the last call is complete JSON or not a write', async () => {
    const complete = setup([tools([call('write_file', '{"path":"a","content":"x"}')], usage(1, 0), 'length'), answer('ok')]);
    await runAgentLoop(complete.opts);
    expect(complete.log).toContain('run write_file');
    const notWrite = setup([tools([call('run_command', '{"command":"ls')], usage(1, 0), 'length'), answer('ok')]);
    await runAgentLoop(notWrite.opts);
    expect(notWrite.log).toContain('run run_command');
    // Only the last call can have been cut off; an earlier broken write runs
    // and gets the tool's own error.
    const notLast = setup([tools([call('write_file', '{"path":"a'), call('read_file')], usage(1, 0), 'length'), answer('ok')]);
    await runAgentLoop(notLast.opts);
    expect(notLast.log).toContain('run write_file');
  });

  it('tracks the longest run of failed tool calls', async () => {
    const results = { a: 'Error: one', b: 'Error: two', c: 'fine', d: 'Error: three' };
    const steps = [tools([call('a'), call('b'), call('c')]), tools([call('d')]), answer('ok')];
    const r = await runAgentLoop(setup(steps, {}, results).opts);
    expect(r.maxConsecutiveToolErrors).toBe(2);
  });

  it('counts a run of failures across round-trips', async () => {
    const results = { a: 'Error: one', b: 'Error: two', c: 'Error: three' };
    const steps = [tools([call('a')]), tools([call('b')]), tools([call('c')]), answer('ok')];
    expect((await runAgentLoop(setup(steps, {}, results).opts)).maxConsecutiveToolErrors).toBe(3);
  });

  it('does nothing when stopped before it starts', async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    const { opts, calls } = setup([answer('x')], { signal: ctrl.signal });
    const r = await runAgentLoop(opts);
    expect(calls()).toBe(0);
    expect(r.reply).toBeUndefined();
  });

  it('finishes the running tool on Stop, skips the rest and asks the model nothing more', async () => {
    const ctrl = new AbortController();
    const { opts, log, calls, messages } = setup([tools([call('first'), call('second')]), answer('never')], {
      signal: ctrl.signal,
      runTool: async (c) => {
        log.push(`run ${c.function.name}`);
        ctrl.abort();
        return 'ok';
      },
    });
    const r = await runAgentLoop(opts);
    expect(log).toEqual(['model', 'start first', 'run first', 'end first true']);
    expect(calls()).toBe(1);
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool']);
    expect(r.reply).toBeUndefined();
    expect(r.completedNormally).toBe(false);
  });

  it('runs the tool when the refusal is empty', async () => {
    const { opts, log } = setup([tools([call('read_file')]), answer('ok')], { refuseTool: () => '' });
    await runAgentLoop(opts);
    expect(log).toContain('run read_file');
  });

  it('keeps the exact texts the model and the saved history rely on', () => {
    expect(planModeRefusal('write_file')).toBe("Error: plan mode is on, so write_file isn't available. Finish the plan; the user will run it.");
    expect(stepLimitReply(25)).toBe("I stopped after 25 steps (your rizo.limits.maxStepsPerTurn setting). Say 'continue' and I'll pick back up.");
  });

  it('lets a model error reach the caller', async () => {
    const boom = Object.assign(new Error('aborted'), { name: 'AbortError' });
    await expect(runAgentLoop(setup([], { callModel: async () => Promise.reject(boom) }).opts)).rejects.toBe(boom);
  });
});
