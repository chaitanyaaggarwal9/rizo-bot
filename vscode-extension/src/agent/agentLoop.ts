// Rizo — Copyright (c) 2026 Chaitanya Aggarwal
// Licensed under the Apache License, Version 2.0, modified by the
// Commons Clause (no resale) — see LICENSE for the full terms.

// The step loop at the heart of a reply: call the model, run the tools it
// asks for, give it the results, and repeat until it answers without a
// tool call, the step limit is reached or the user stops it. Used by the
// chat panel today and by the agent team next. Everything outside the loop
// (which model, which tools, how a tool runs, what the UI shows) comes in
// through AgentLoopOptions, so this file has no 'vscode' import and is
// tested in agentLoop.test.ts.

import type { AssistantMessage, ChatMessage, ToolCall, Usage } from '../api/openrouter';

// One model round-trip, as the caller's model function reports it.
export interface ModelStep {
  model: string;
  message: AssistantMessage;
  usage: Usage;
  finishReason?: string;
}

export interface AgentLoopOptions {
  // The conversation so far. The loop appends each tool-call message and
  // each tool result to this array, so the caller sees the whole exchange.
  messages: ChatMessage[];
  // 0 means no limit.
  maxSteps: number;
  signal: AbortSignal;
  callModel: (messages: ChatMessage[]) => Promise<ModelStep>;
  runTool: (call: ToolCall) => Promise<string>;
  // An error result when this tool must not run here (plan mode, or an
  // agent's own tool list and write paths), instead of running it.
  // undefined or '' means the tool runs; a refusal should start with
  // "Error:". argsJson is the call's raw arguments.
  refuseTool?: (name: string, argsJson: string) => string | undefined;
  // After every model round-trip, with the running totals.
  onUsage?: (total: Usage) => void;
  onToolStart?: (call: ToolCall) => void;
  onToolEnd?: (call: ToolCall, ok: boolean, result: string) => void;
}

export interface AgentLoopResult {
  // The model's answer, or undefined if the loop ended without one (step
  // limit or Stop).
  reply: string | undefined;
  completedNormally: boolean;
  // The model that answered the last round-trip ('' if none ran).
  answeredBy: string;
  usage: Usage;
  // True only if every round-trip reported an exact cost.
  allCostsReported: boolean;
  madeToolCall: boolean;
  madeMutatingCall: boolean;
  // Longest run of failed tool calls in a row.
  maxConsecutiveToolErrors: number;
}

export const MUTATING_FILE_TOOLS = new Set(['write_file', 'edit_file']);

export function emptyUsage(): Usage {
  return { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
}

export function isParseableJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

// The result a refused tool call gets in plan mode.
export function planModeRefusal(toolName: string): string {
  return `Error: plan mode is on, so ${toolName} isn't available. Finish the plan; the user will run it.`;
}

// The reply saved when a turn reaches rizo.limits.maxStepsPerTurn. It is
// replayed in every later turn's history, so it says exactly what happened.
export function stepLimitReply(maxSteps: number): string {
  return `I stopped after ${maxSteps} steps (your rizo.limits.maxStepsPerTurn setting). Say 'continue' and I'll pick back up.`;
}

// The result given to the model when a write_file or edit_file call was cut
// off by the response size limit: guidance it can act on rather than a
// generic JSON parse error.
export function truncatedCallMessage(toolName: string): string {
  return `Error: this ${toolName} call was cut off before finishing: it hit the response size limit partway through the content, not a formatting mistake. The file is too large for one call. Split it: call ${toolName} now with a smaller amount of content (e.g. a skeleton, or just the first section), then use edit_file in a follow-up call to add the rest in pieces.`;
}

export async function runAgentLoop(opts: AgentLoopOptions): Promise<AgentLoopResult> {
  const { messages, maxSteps, signal } = opts;
  const result: AgentLoopResult = {
    reply: undefined,
    completedNormally: false,
    answeredBy: '',
    usage: emptyUsage(),
    allCostsReported: true,
    madeToolCall: false,
    madeMutatingCall: false,
    maxConsecutiveToolErrors: 0,
  };
  let consecutiveToolErrors = 0;

  for (let step = 0; maxSteps === 0 || step < maxSteps; step++) {
    if (signal.aborted) break;

    const { model, message, usage, finishReason } = await opts.callModel(messages);
    result.answeredBy = model;
    result.usage.promptTokens += usage.promptTokens;
    result.usage.completionTokens += usage.completionTokens;
    result.usage.totalTokens += usage.totalTokens;
    if (usage.cost === undefined) result.allCostsReported = false;
    else result.usage.cost = (result.usage.cost ?? 0) + usage.cost;
    opts.onUsage?.(result.usage);

    if (!message.tool_calls || message.tool_calls.length === 0) {
      result.reply = message.content || '';
      result.completedNormally = true;
      break;
    }

    // Record the assistant's tool-call message before running anything, so
    // the history stays valid even if a tool call throws.
    messages.push({ role: 'assistant', content: message.content, tool_calls: message.tool_calls });

    // Stop only prevents the next call from starting; a call already
    // running finishes.
    for (const call of message.tool_calls) {
      if (signal.aborted) break;
      result.madeToolCall = true;
      if (MUTATING_FILE_TOOLS.has(call.function.name)) result.madeMutatingCall = true;
      opts.onToolStart?.(call);

      // A reply cut off by the length limit whose last write is not valid
      // JSON was too big for one call, not malformed.
      const isLastCall = call === message.tool_calls[message.tool_calls.length - 1];
      const looksTruncated =
        finishReason === 'length' && isLastCall && MUTATING_FILE_TOOLS.has(call.function.name) && !isParseableJson(call.function.arguments);
      const refusal = looksTruncated ? undefined : opts.refuseTool?.(call.function.name, call.function.arguments);
      const output = looksTruncated ? truncatedCallMessage(call.function.name) : refusal || (await opts.runTool(call));

      const ok = !output.startsWith('Error:');
      opts.onToolEnd?.(call, ok, output);
      messages.push({ role: 'tool', tool_call_id: call.id, content: output });
      consecutiveToolErrors = ok ? 0 : consecutiveToolErrors + 1;
      result.maxConsecutiveToolErrors = Math.max(result.maxConsecutiveToolErrors, consecutiveToolErrors);
    }
  }
  return result;
}
