// Rizo — Copyright (c) 2026 Chaitanya Aggarwal
// Licensed under the Apache License, Version 2.0, modified by the
// Commons Clause (no resale) — see LICENSE for the full terms.

// The agent team's definitions. Each agent is a folder under the
// extension's bundled agents/ directory:
//
//   agents/<id>/agent.json   who it is, what it may use, what it returns
//   agents/<id>/prompt.md    its fixed instructions
//   agents/team-rules.md     rules every agent follows (prepended)
//
// Definitions are validated strictly: an unknown key, an unknown tool, a
// missing skill file or a read-only agent listing a write tool is an
// error, and that agent is not loaded. The access rules here are also
// enforced again when a tool runs; this file only refuses definitions
// that ask for more than their role allows. Only the bundled directory is
// read: project-supplied agents would need the user's consent first, like
// .rizo/instructions.md, and are not supported yet. No 'vscode' import.

import * as fs from 'fs';
import * as path from 'path';
import { FILE_WRITE_TOOLS, READ_ONLY_TOOLS } from '../tools/toolAccess';
import { isProtectedPath, isSecretFile } from '../safety/permissions';

export type AgentKind = 'supervisor' | 'specialist' | 'verifier';
export type AgentAccess = 'read' | 'write';
export type ModelTier = 'small' | 'standard' | 'strong';

// A field of an agent's final JSON answer. 'enum:A|B' is a string that must
// be one of the listed values.
export type OutputFieldType = 'string' | 'string[]' | 'number' | 'boolean' | 'object' | 'object[]' | `enum:${string}`;

export interface AgentDefinition {
  id: string;
  name: string;
  summary: string;
  kind: AgentKind;
  access: AgentAccess;
  modelTier: ModelTier;
  skills: string[];
  tools: string[];
  // Workspace-relative patterns write_file and edit_file may change. Empty
  // for read-only agents. They do not limit run_command: a command can
  // write anywhere, so every command an agent runs still needs the user's
  // approval (approveCommand in tools.ts), as in a normal chat.
  writePaths: string[];
  // Field name -> type. Every agent returns at least summary and notTested.
  output: Record<string, OutputFieldType>;
  prompt: string;
}

export interface ValidationContext {
  knownTools: ReadonlySet<string>;
  // Skill file names that exist in the bundled skills/ directory.
  knownSkills: ReadonlySet<string>;
}

export const MAX_AGENT_JSON_BYTES = 16 * 1024;
export const MAX_PROMPT_BYTES = 8 * 1024;
export const MAX_SKILLS_PER_AGENT = 4;
export const REQUIRED_OUTPUT_FIELDS: Readonly<Record<string, OutputFieldType>> = {
  summary: 'string',
  notTested: 'string[]',
};
export const VERDICTS = ['BLOCKED', 'CONDITIONAL', 'READY_FOR_HUMAN_APPROVAL'] as const;

const ID_PATTERN = /^[a-z][a-z0-9-]{1,31}$/;
const FIELD_PATTERN = /^[a-zA-Z][a-zA-Z0-9]{0,39}$/;
const ENUM_VALUE_PATTERN = /^[A-Z][A-Z0-9_]{0,39}$/;
const PLAIN_TYPES = new Set(['string', 'string[]', 'number', 'boolean', 'object', 'object[]']);
const KINDS = new Set<AgentKind>(['supervisor', 'specialist', 'verifier']);
const ACCESS = new Set<AgentAccess>(['read', 'write']);
const TIERS = new Set<ModelTier>(['small', 'standard', 'strong']);
const ALLOWED_KEYS = new Set(['id', 'name', 'summary', 'kind', 'access', 'modelTier', 'skills', 'tools', 'writePaths', 'output']);

export function isValidOutputType(type: unknown): type is OutputFieldType {
  if (typeof type !== 'string') return false;
  if (PLAIN_TYPES.has(type)) return true;
  if (!type.startsWith('enum:')) return false;
  const values = type.slice('enum:'.length).split('|');
  return values.length >= 2 && values.every((v) => ENUM_VALUE_PATTERN.test(v)) && new Set(values).size === values.length;
}

// Folders no agent may ever be given, checked against every segment of a
// write pattern, case-insensitively (macOS and Windows file systems ignore
// case). isProtectedPath and isSecretFile add the editor's own rules.
const DENIED_SEGMENTS = new Set(['.git', '.github', '.rizo', '.vscode', '.devcontainer', '.husky', 'node_modules']);

// A write pattern must stay inside the workspace and away from git, CI,
// Rizo's and the editor's settings, dependencies and secrets. Only plain
// path characters and "*" wildcards are allowed: braces, "?", ranges and
// "!" could hide a ".." or a denied folder from these checks. Wildcards
// are refused in segments that start with "." (".gi*" could mean .git).
// This checks the pattern only; when a write runs, the concrete path is
// checked again (pathPolicy, permissions) because "src/*" can still match
// a file such as src/.env.
export function isSafeWritePattern(pattern: unknown): boolean {
  if (typeof pattern !== 'string' || pattern.length === 0 || pattern.length > 120) return false;
  if (!/^[\w.*\-/]+$/.test(pattern) || pattern.startsWith('/')) return false;
  const parts = pattern.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) return false;
  // Nothing but wildcards ("**", "*/*", "**/**") would cover the whole tree.
  if (parts.every((part) => /^\*+$/.test(part))) return false;
  // One "**" at most: several in a row make matching slow and add nothing.
  if (parts.filter((part) => part === '**').length > 1) return false;
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (DENIED_SEGMENTS.has(lower) || isAliasName(part)) return false;
    if (lower.startsWith('.') && lower.includes('*')) return false;
  }
  return !isSecretFile(pattern) && !isProtectedPath(pattern.toLowerCase());
}

// Names Windows treats as another name: 8.3 short names (GIT~1 can be
// .git, NODE_M~1 node_modules) and names ending in a dot or space, which
// Windows drops (id_rsa. is id_rsa). Refused everywhere, on every system.
function isAliasName(part: string): boolean {
  return /~\d/.test(part) || /[. ]$/.test(part);
}

// The same rule for a concrete workspace-relative path an agent is about to
// write: no denied folder in any segment (any case), no Windows alias name,
// no secret file and no file that changes git, CI, Rizo or the editor.
export function isForbiddenWriteTarget(relPath: string): boolean {
  const parts = relPath.split(/[\\/]+/).filter(Boolean);
  if (parts.some((part) => DENIED_SEGMENTS.has(part.toLowerCase()) || isAliasName(part))) return true;
  return isSecretFile(relPath) || isProtectedPath(relPath.toLowerCase());
}

// Whether a workspace-relative path (forward slashes) matches a write
// pattern from isSafeWritePattern. "**" is any number of folders, "*" is any
// characters within one name. Like most glob tools, a wildcard never
// matches a name that starts with ".": "src/*" doesn't cover src/.env.
// Case-sensitive, so a pattern never allows more than it says.
export function matchesWritePattern(pattern: string, relPath: string): boolean {
  const parts = pattern.split('/');
  let source = '^';
  parts.forEach((part, i) => {
    const last = i === parts.length - 1;
    if (part === '**') {
      source += last ? '(?:(?!\\.)[^/]+(?:/|$))+' : '(?:(?!\\.)[^/]+/)*';
      return;
    }
    if (part === '*') {
      source += '(?!\\.)[^/]+' + (last ? '' : '/');
      return;
    }
    const segment = part
      .split('*')
      .map((s) => s.replace(/[.+^${}()|[\]\\?-]/g, '\\$&'))
      .join('[^/]*');
    source += (part.startsWith('*') ? '(?!\\.)' : '') + segment + (last ? '' : '/');
  });
  return new RegExp(source + '$').test(relPath);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string');
}

function checkText(errors: string[], raw: Record<string, unknown>, key: string, max: number) {
  const value = raw[key];
  if (typeof value !== 'string' || value.trim().length === 0) errors.push(`"${key}" must be a non-empty string`);
  else if (value.length > max) errors.push(`"${key}" is longer than ${max} characters`);
}

// Checks one parsed agent.json. Returns the errors; an empty list means the
// definition is usable as an AgentDefinition (with its prompt added).
export function validateAgentJson(raw: unknown, folderName: string, ctx: ValidationContext): string[] {
  const errors: string[] = [];
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return ['agent.json must be a JSON object'];
  const def = raw as Record<string, unknown>;

  for (const key of Object.keys(def)) {
    if (!ALLOWED_KEYS.has(key)) errors.push(`unknown key "${key}"`);
  }

  if (typeof def.id !== 'string' || !ID_PATTERN.test(def.id)) errors.push('"id" must be 2-32 lowercase letters, digits or hyphens');
  else if (def.id !== folderName) errors.push(`"id" is "${def.id}" but the folder is "${folderName}"`);
  checkText(errors, def, 'name', 60);
  checkText(errors, def, 'summary', 160);

  const kind = def.kind as AgentKind;
  const access = def.access as AgentAccess;
  if (!KINDS.has(kind)) errors.push('"kind" must be supervisor, specialist or verifier');
  if (!ACCESS.has(access)) errors.push('"access" must be read or write');
  if (!TIERS.has(def.modelTier as ModelTier)) errors.push('"modelTier" must be small, standard or strong');
  // The supervisor plans and the verifier judges: neither changes code.
  if ((kind === 'supervisor' || kind === 'verifier') && access !== 'read') errors.push(`a ${kind} must have "access": "read"`);

  if (!isStringArray(def.skills)) errors.push('"skills" must be a list of skill file names');
  else {
    if (def.skills.length > MAX_SKILLS_PER_AGENT) errors.push(`"skills" lists more than ${MAX_SKILLS_PER_AGENT} files`);
    if (new Set(def.skills).size !== def.skills.length) errors.push('"skills" lists a file twice');
    for (const skill of def.skills) {
      if (!ctx.knownSkills.has(skill)) errors.push(`skill "${skill}" is not in skills/`);
    }
  }

  if (!isStringArray(def.tools) || def.tools.length === 0) errors.push('"tools" must be a non-empty list of tool names');
  else {
    if (new Set(def.tools).size !== def.tools.length) errors.push('"tools" lists a tool twice');
    for (const tool of def.tools) {
      if (!ctx.knownTools.has(tool)) errors.push(`tool "${tool}" does not exist`);
      else if (access === 'read' && !READ_ONLY_TOOLS.has(tool)) errors.push(`read-only agent lists "${tool}", which can change things`);
    }
  }

  if (!isStringArray(def.writePaths)) errors.push('"writePaths" must be a list of path patterns');
  else {
    if (access === 'read' && def.writePaths.length > 0) errors.push('a read-only agent must have an empty "writePaths"');
    for (const p of def.writePaths) {
      if (!isSafeWritePattern(p)) errors.push(`write path "${p}" is not a safe workspace-relative pattern`);
    }
    const writesFiles = isStringArray(def.tools) && def.tools.some((t) => FILE_WRITE_TOOLS.has(t));
    if (access === 'write' && writesFiles && def.writePaths.length === 0) errors.push('a writer that edits files must list "writePaths"');
    if (access === 'write' && !writesFiles && def.writePaths.length > 0) errors.push('"writePaths" is set but no tool writes files');
  }

  const output = def.output;
  if (typeof output !== 'object' || output === null || Array.isArray(output)) errors.push('"output" must be an object of field types');
  else {
    const fields = output as Record<string, unknown>;
    for (const [field, type] of Object.entries(fields)) {
      if (!FIELD_PATTERN.test(field)) errors.push(`output field "${field}" is not a valid name`);
      if (!isValidOutputType(type)) errors.push(`output field "${field}" has an unknown type`);
    }
    for (const [field, type] of Object.entries(REQUIRED_OUTPUT_FIELDS)) {
      if (fields[field] !== type) errors.push(`output must include "${field}": "${type}"`);
    }
    if (kind === 'verifier' && fields.verdict !== `enum:${VERDICTS.join('|')}`) {
      errors.push(`a verifier's output must include "verdict": "enum:${VERDICTS.join('|')}"`);
    }
  }
  return errors;
}

export interface LoadResult {
  agents: AgentDefinition[];
  // Rules every agent follows, from agents/team-rules.md ('' if missing).
  teamRules: string;
  // "<folder>: <problem>" for every definition that was refused.
  errors: string[];
}

// One file handle for the checks and the read, so the file can't be
// swapped in between. O_NOFOLLOW refuses a symlink (where the platform
// has it), and only a regular file under the size cap is read: never a
// FIFO or device that would block.
export function readCapped(file: string, max: number): string {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error(`${path.basename(file)} is not a regular file`);
    if (stat.size > max) throw new Error(`${path.basename(file)} is larger than ${max} bytes`);
    const buf = Buffer.alloc(stat.size);
    const read = fs.readSync(fd, buf, 0, stat.size, 0);
    return buf.subarray(0, read).toString('utf-8');
  } finally {
    fs.closeSync(fd);
  }
}

// Reads every agent folder in agentsDir. A broken definition is reported
// in errors and skipped; the rest still load. Sorted by id. The folder
// holds only agent folders and team-rules.md: anything else, a symlink
// included, is reported rather than silently skipped.
export function loadAgentDefinitions(agentsDir: string, ctx: ValidationContext): LoadResult {
  const result: LoadResult = { agents: [], teamRules: '', errors: [] };
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(agentsDir, { withFileTypes: true });
  } catch (err: any) {
    result.errors.push(`agents: cannot read the folder (${err.message})`);
    return result;
  }

  for (const entry of entries) {
    if (entry.isDirectory()) continue;
    if (entry.name === 'team-rules.md' && entry.isFile()) {
      try {
        result.teamRules = readCapped(path.join(agentsDir, entry.name), MAX_PROMPT_BYTES).trim();
      } catch (err: any) {
        result.errors.push(`team-rules.md: ${err.message}`);
      }
      continue;
    }
    result.errors.push(`${entry.name}: not an agent folder (only folders and team-rules.md belong here)`);
  }

  for (const entry of entries.filter((e) => e.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    const folder = path.join(agentsDir, entry.name);
    try {
      const raw = JSON.parse(readCapped(path.join(folder, 'agent.json'), MAX_AGENT_JSON_BYTES));
      const problems = validateAgentJson(raw, entry.name, ctx);
      const prompt = readCapped(path.join(folder, 'prompt.md'), MAX_PROMPT_BYTES).trim();
      if (!prompt) problems.push('prompt.md is empty');
      if (problems.length) {
        result.errors.push(...problems.map((p) => `${entry.name}: ${p}`));
        continue;
      }
      result.agents.push({ ...(raw as Omit<AgentDefinition, 'prompt'>), prompt });
    } catch (err: any) {
      result.errors.push(`${entry.name}: ${err.message}`);
    }
  }
  return result;
}

// A usable team has exactly one supervisor, exactly one verifier and at
// least one writer to do the work. Returns the problems, if any.
export function validateTeam(agents: AgentDefinition[]): string[] {
  const errors: string[] = [];
  const count = (kind: AgentKind) => agents.filter((a) => a.kind === kind).length;
  if (count('supervisor') !== 1) errors.push(`the team needs exactly one supervisor (found ${count('supervisor')})`);
  if (count('verifier') !== 1) errors.push(`the team needs exactly one verifier (found ${count('verifier')})`);
  if (!agents.some((a) => a.kind === 'specialist' && a.access === 'write')) errors.push('the team needs at least one writer');
  return errors;
}

// The skill files bundled with the extension, for ValidationContext.
export function listSkillFiles(skillsDir: string): Set<string> {
  try {
    return new Set(fs.readdirSync(skillsDir).filter((f) => f.endsWith('.md')));
  } catch {
    return new Set();
  }
}
