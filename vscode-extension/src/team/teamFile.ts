// Rizo — Copyright (c) 2026 Chaitanya Aggarwal
// Licensed under the Apache License, Version 2.0, modified by the
// Commons Clause (no resale) — see LICENSE for the full terms.

// The project's .rizo/team.json: extra write paths for the team's writer
// agents, for repositories whose layout the built-in paths don't fit
// (code in vscode-extension/src, a runtime/ folder, docs to update).
//
//   { "writePaths": { "backend": ["vscode-extension/src/**", "runtime/**"] } }
//
// The file is repository content, so it is parsed strictly, every pattern
// must pass the same check as the built-in ones (isSafeWritePattern: no
// protected or secret paths, no "everything" patterns), it can only add
// paths to agents that already write files, and the user approves each
// version of it (ui/trustPrompts.ts approvedTeamPaths) before it is used.
// Protected and secret files stay refused whatever it says.
//
// Project patterns are stricter than the built-in ones: each must start
// with a literal folder or file name ("packages/api/**", "README.md"),
// never a wildcard, so no pattern can reach most of the tree the way
// "**/*.*" would.

import { FILE_WRITE_TOOLS } from '../tools/toolAccess';
import { AgentDefinition, isSafeWritePattern } from './agentDefinition';

export const TEAM_FILE = '.rizo/team.json';
export const MAX_TEAM_FILE_BYTES = 8 * 1024;
export const MAX_EXTRA_PATHS_PER_AGENT = 20;

// Agent id → the extra patterns for it.
export type ExtraWritePaths = Record<string, string[]>;

// A pattern a project may add: safe like a built-in one, and anchored
// to a named folder or file at the top of the workspace folder.
export function isSafeProjectPattern(pattern: unknown): boolean {
  return isSafeWritePattern(pattern) && !(pattern as string).split('/')[0].includes('*');
}

export function writesFiles(agent: AgentDefinition): boolean {
  return agent.access === 'write' && agent.tools.some((t) => FILE_WRITE_TOOLS.has(t));
}

export function parseTeamFile(text: string, agents: readonly AgentDefinition[]): { extra: ExtraWritePaths; errors: string[] } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err: any) {
    return { extra: {}, errors: [`${TEAM_FILE} is not valid JSON (${err?.message ?? err})`] };
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { extra: {}, errors: [`${TEAM_FILE} must be an object with "writePaths"`] };
  const errors: string[] = [];
  for (const key of Object.keys(raw)) if (key !== 'writePaths') errors.push(`unknown field "${key.slice(0, 40)}"`);
  const map = (raw as Record<string, unknown>).writePaths;
  if (typeof map !== 'object' || map === null || Array.isArray(map) || Object.keys(map).length === 0) {
    return { extra: {}, errors: [...errors, '"writePaths" must map agent ids to lists of path patterns'] };
  }
  const byId = new Map(agents.map((a) => [a.id, a]));
  const extra: ExtraWritePaths = {};
  for (const [id, list] of Object.entries(map)) {
    const shownId = id.slice(0, 40);
    const agent = byId.get(id);
    if (!agent) {
      errors.push(`"${shownId}" is not an agent on the team`);
      continue;
    }
    if (!writesFiles(agent)) {
      errors.push(`${agent.name} only reads, so it can't be given write paths`);
      continue;
    }
    if (!Array.isArray(list) || list.length === 0) {
      errors.push(`"${shownId}" needs a non-empty list of path patterns`);
      continue;
    }
    if (list.length > MAX_EXTRA_PATHS_PER_AGENT) {
      errors.push(`"${shownId}" has more than ${MAX_EXTRA_PATHS_PER_AGENT} patterns`);
      continue;
    }
    const patterns: string[] = [];
    for (const p of list) {
      if (!isSafeProjectPattern(p)) errors.push(`"${String(p).slice(0, 80)}" for ${shownId} is not an allowed path pattern (it must start with a folder or file name)`);
      else if (!agent.writePaths.includes(p) && !patterns.includes(p)) patterns.push(p);
    }
    if (patterns.length) extra[id] = patterns;
  }
  return errors.length ? { extra: {}, errors } : { extra, errors };
}

// Copies of the agents with the approved extra paths added.
export function withExtraWritePaths(agents: readonly AgentDefinition[], extra: ExtraWritePaths): AgentDefinition[] {
  return agents.map((a) => {
    const more = Object.prototype.hasOwnProperty.call(extra, a.id) ? extra[a.id] : undefined;
    return more?.length ? { ...a, writePaths: [...a.writePaths, ...more] } : a;
  });
}
