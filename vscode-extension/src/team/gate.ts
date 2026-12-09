// Rizo — Copyright (c) 2026 Chaitanya Aggarwal
// Licensed under the Apache License, Version 2.0, modified by the
// Commons Clause (no resale) — see LICENSE for the full terms.

// The release gate, run after the team changed files:
//   1. the project's own checks from .rizo/gate.json (tests, type check,
//      lint), each a command, run only with the user's consent;
//   2. a scan of every changed file for dangerous patterns
//      (safety/dangerousPatterns.ts);
//   3. the Independent Verification agent, given all of that as evidence,
//      gives one verdict.
// Fixed rules then make the verdict stricter where the evidence demands
// it (a failed check or a scan finding is always BLOCKED); they never make
// it looser. The best verdict, READY_FOR_HUMAN_APPROVAL, hands the
// decision to a person: nothing here releases anything.
// Everything that needs VS Code comes in through GateOptions, so this is
// tested in gate.test.ts.

import type { Usage } from '../api/openrouter';
import { scanDangerousPatterns } from '../safety/dangerousPatterns';
import { destructiveReasons } from '../safety/destructiveCommands';
import type { AgentRunResult } from './runAgent';
import type { TeamRunResult } from './teamRun';

export type Verdict = 'BLOCKED' | 'CONDITIONAL' | 'READY_FOR_HUMAN_APPROVAL';
const STRICTNESS: Record<Verdict, number> = { READY_FOR_HUMAN_APPROVAL: 0, CONDITIONAL: 1, BLOCKED: 2 };

export function stricter(a: Verdict, b: Verdict): Verdict {
  return STRICTNESS[a] >= STRICTNESS[b] ? a : b;
}

// ---------- .rizo/gate.json ----------

export const GATE_FILE = '.rizo/gate.json';
export const MAX_GATE_FILE_BYTES = 8 * 1024;
export const MAX_GATE_CHECKS = 10;
export const DEFAULT_CHECK_TIMEOUT_SECONDS = 120;
export const MAX_CHECK_TIMEOUT_SECONDS = 600;

export interface GateCheck {
  name: string;
  command: string;
  timeoutSeconds: number;
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

// The project's checks, or why the file can't be used. The file is
// repository content: anything odd refuses the whole file, and every
// command is shown to the user before it runs. A command that looks
// destructive is refused outright, since a check never needs to be.
export function parseGateFile(text: string): { checks: GateCheck[]; errors: string[] } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err: any) {
    return { checks: [], errors: [`${GATE_FILE} is not valid JSON (${err?.message ?? err})`] };
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { checks: [], errors: [`${GATE_FILE} must be an object with a "checks" list`] };
  const errors: string[] = [];
  for (const key of Object.keys(raw)) if (key !== 'checks') errors.push(`unknown field "${key.slice(0, 40)}"`);
  const list = (raw as Record<string, unknown>).checks;
  if (!Array.isArray(list) || list.length === 0) return { checks: [], errors: [...errors, '"checks" must be a non-empty list'] };
  if (list.length > MAX_GATE_CHECKS) return { checks: [], errors: [...errors, `at most ${MAX_GATE_CHECKS} checks`] };
  const checks: GateCheck[] = [];
  const names = new Set<string>();
  list.forEach((item, i) => {
    const where = `check ${i + 1}`;
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      errors.push(`${where} is not an object`);
      return;
    }
    const c = item as Record<string, unknown>;
    for (const key of Object.keys(c)) if (!['name', 'command', 'timeoutSeconds'].includes(key)) errors.push(`${where} has an unknown field "${key.slice(0, 40)}"`);
    const name = typeof c.name === 'string' ? c.name.trim() : '';
    const command = typeof c.command === 'string' ? c.command.trim() : '';
    if (!name || name.length > 60 || CONTROL_CHARS.test(name)) errors.push(`${where} needs a short one-line "name"`);
    else if (names.has(name)) errors.push(`${where}: the name "${name}" is used twice`);
    names.add(name);
    if (!command || command.length > 500 || CONTROL_CHARS.test(command)) errors.push(`${where} needs a one-line "command" (at most 500 characters)`);
    else if (destructiveReasons(command).length) errors.push(`${where}: "${command.slice(0, 80)}" looks destructive, and a check never needs to be`);
    let timeoutSeconds = DEFAULT_CHECK_TIMEOUT_SECONDS;
    if (c.timeoutSeconds !== undefined) {
      if (typeof c.timeoutSeconds !== 'number' || !Number.isInteger(c.timeoutSeconds) || c.timeoutSeconds < 1 || c.timeoutSeconds > MAX_CHECK_TIMEOUT_SECONDS) {
        errors.push(`${where}: "timeoutSeconds" must be a whole number from 1 to ${MAX_CHECK_TIMEOUT_SECONDS}`);
      } else timeoutSeconds = c.timeoutSeconds;
    }
    checks.push({ name, command, timeoutSeconds });
  });
  return errors.length ? { checks: [], errors } : { checks, errors };
}

// ---------- results ----------

export type CheckStatus = 'passed' | 'failed' | 'not run';

export interface CheckResult {
  name: string;
  command: string;
  status: CheckStatus;
  exitCode?: number | null;
  // The end of the output (already redacted and capped by the runner).
  output?: string;
  reason?: string;
}

// What running one check gave back.
export interface CheckRun {
  exitCode: number | null;
  output: string;
  timedOut?: boolean;
  stopped?: boolean;
  spawnError?: string;
}

export interface ScanFinding {
  file: string;
  description: string;
}

// How the project's checks stood: none in the repo, the user said no, the
// file couldn't be used, or they were used.
export type GateFileState = { status: 'none' } | { status: 'declined' } | { status: 'invalid'; errors: string[] } | { status: 'used'; checks: GateCheck[] };

export interface GateFacts {
  team: TeamRunResult;
  // The workspace-relative files the team changed.
  changedFiles: string[];
  gateFile: GateFileState;
  checks: CheckResult[];
  scanFindings: ScanFinding[];
  // Changed files that couldn't be scanned (too large, unreadable).
  unscanned: string[];
  // An agent ran a command, which may have changed files Rizo did not
  // record and so did not scan.
  commandsRan?: boolean;
}

// The files Malware Protection flagged, from any of its reviews: a flag
// counts even when the review did not finish.
export function suspiciousFiles(team: TeamRunResult): string[] {
  const out: string[] = [];
  for (const o of team.outcomes) {
    if (o.task.owner !== 'malware' || !o.task.reviewsChangesOf) continue;
    const list = o.result?.output?.suspiciousFiles;
    if (Array.isArray(list)) for (const f of list) if (typeof f === 'string' && f.trim()) out.push(f.trim());
  }
  return out;
}

// What the fixed rules say, before the verifier: the strictest verdict
// the evidence forces, with every reason.
export function ruleVerdict(f: GateFacts): { verdict: Verdict; reasons: string[] } {
  const blocked: string[] = [];
  const conditional: string[] = [];
  for (const s of f.scanFindings) blocked.push(`the scan found a dangerous pattern in ${s.file}: ${s.description}`);
  for (const c of f.checks) {
    if (c.status === 'failed') blocked.push(`the check "${c.name}" failed${c.reason ? ` (${c.reason})` : ''}`);
    if (c.status === 'not run') conditional.push(`the check "${c.name}" did not run${c.reason ? ` (${c.reason})` : ''}`);
  }
  for (const file of suspiciousFiles(f.team)) blocked.push(`Malware Protection flagged ${file} as suspicious`);
  const wroteCode = f.changedFiles.length > 0 || !!f.commandsRan;
  for (const reviewer of ['malware', 'security']) {
    const reviews = f.team.outcomes.filter((o) => o.task.owner === reviewer && o.task.reviewsChangesOf);
    if (wroteCode && !reviews.some((o) => o.status === 'done')) blocked.push(`the ${reviewer === 'malware' ? 'Malware Protection' : 'Cybersecurity'} review of the changes did not finish`);
  }
  for (const o of f.team.outcomes) if (o.status !== 'done') conditional.push(`task ${o.task.id} (${o.task.owner}) ${o.status === 'skipped' ? 'was skipped' : o.status}`);
  if (f.gateFile.status === 'none') conditional.push(`this project has no ${GATE_FILE}, so no tests or other project checks ran`);
  if (f.gateFile.status === 'declined') conditional.push(`the project checks in ${GATE_FILE} were not run (not allowed this time)`);
  if (f.gateFile.status === 'invalid') conditional.push(`${GATE_FILE} could not be used: ${f.gateFile.errors.join('; ')}`);
  for (const file of f.unscanned) conditional.push(`${file} could not be scanned`);
  if (f.commandsRan) conditional.push('agents ran commands, which may have changed files that were not recorded or scanned');
  if (blocked.length) return { verdict: 'BLOCKED', reasons: [...blocked, ...conditional] };
  if (conditional.length) return { verdict: 'CONDITIONAL', reasons: conditional };
  return { verdict: 'READY_FOR_HUMAN_APPROVAL', reasons: [] };
}

// ---------- evidence ----------

const MAX_EVIDENCE_CHARS = 60_000;
const MAX_ANSWER_CHARS = 4_000;
const MAX_CHECK_OUTPUT_CHARS = 4_000;

const MAX_EVIDENCE_FILES = 200;

function cut(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n... (cut)` : text;
}

// The end of a long output, where test runners put their summary.
function cutStart(text: string, max: number): string {
  return text.length > max ? `(cut) ...\n${text.slice(-max)}` : text;
}

// Everything the verifier gets, as one text it reads as data: the
// changed files, each check with its result and output, the scan, and
// every agent's answer.
export function buildEvidence(f: GateFacts): string {
  const parts: string[] = [];
  const listed = f.changedFiles.slice(0, MAX_EVIDENCE_FILES).map((p) => `- ${p}`);
  if (f.changedFiles.length > MAX_EVIDENCE_FILES) listed.push(`- and ${f.changedFiles.length - MAX_EVIDENCE_FILES} more`);
  parts.push(`Files the team changed (${f.changedFiles.length}):\n${listed.join('\n') || '- none recorded'}`);
  parts.push(
    'Changes made by commands the agents ran are not in this list; look for them if a command could have written files.',
  );
  if (f.gateFile.status !== 'used') parts.push(`Project checks: none ran (${f.gateFile.status === 'none' ? `no ${GATE_FILE}` : f.gateFile.status}).`);
  for (const c of f.checks) {
    const exit = c.exitCode === undefined ? '' : `, exit code ${c.exitCode}`;
    parts.push(`Check "${c.name}" (${c.command}): ${c.status}${exit}${c.reason ? `, ${c.reason}` : ''}${c.output ? `\nOutput (end):\n${cutStart(c.output, MAX_CHECK_OUTPUT_CHARS)}` : ''}`);
  }
  parts.push(
    f.scanFindings.length
      ? `Dangerous-pattern scan findings:\n${f.scanFindings.map((s) => `- ${s.file}: ${s.description}`).join('\n')}`
      : `Dangerous-pattern scan: no findings in ${f.changedFiles.length - f.unscanned.length} scanned file(s).`,
  );
  if (f.unscanned.length) parts.push(`Not scanned: ${f.unscanned.join(', ')}`);
  for (const o of f.team.outcomes) {
    const answer = o.result?.output ? cut(JSON.stringify(o.result.output, null, 1), MAX_ANSWER_CHARS) : `(no usable answer: ${o.reason ?? 'unknown'})`;
    parts.push(`Task ${o.task.id} by ${o.task.owner}, ${o.status}: ${o.task.task}\nAnswer:\n${answer}`);
  }
  return cut(parts.join('\n\n'), MAX_EVIDENCE_CHARS);
}

// ---------- run ----------

export type GateEvent =
  | { type: 'gateStart'; checks: string[] }
  | { type: 'checkEnd'; name: string; status: CheckStatus; reason?: string }
  | { type: 'scanEnd'; files: number; findings: number }
  | { type: 'verifying' }
  | { type: 'verdict'; verdict: Verdict; reasons: string[]; summary?: string };

export interface GateOptions {
  team: TeamRunResult;
  changedFiles: string[];
  gateFile: GateFileState;
  // Runs one check (with the user's consent already given).
  runCheck: (check: GateCheck) => Promise<CheckRun>;
  // A changed file's text: null if the team deleted it, undefined if it
  // can't be read (too large, binary, unreadable).
  readChangedFile: (relPath: string) => string | null | undefined;
  // Runs the verifier agent on the evidence.
  runVerifier: (evidence: string) => Promise<AgentRunResult>;
  signal: AbortSignal;
  onEvent?: (e: GateEvent) => void;
  // See GateFacts.commandsRan.
  commandsRan?: boolean;
  // An error that ends the whole turn (a refused key) is rethrown.
  isFatal?: (err: unknown) => boolean;
}

export interface GateResult {
  verdict: Verdict;
  reasons: string[];
  checks: CheckResult[];
  scanFindings: ScanFinding[];
  verifier?: AgentRunResult;
  usage: Usage;
  allCostsReported: boolean;
}

function checkResult(check: GateCheck, run: CheckRun): CheckResult {
  const base = { name: check.name, command: check.command, exitCode: run.exitCode, output: run.output };
  if (run.spawnError) return { ...base, status: 'failed', reason: `could not start: ${run.spawnError}` };
  if (run.stopped) return { ...base, status: 'not run', reason: 'stopped' };
  if (run.timedOut) return { ...base, status: 'failed', reason: `took longer than ${check.timeoutSeconds}s` };
  return { ...base, status: run.exitCode === 0 ? 'passed' : 'failed' };
}

export async function runGate(o: GateOptions): Promise<GateResult> {
  const emit = (e: GateEvent) => {
    try {
      o.onEvent?.(e);
    } catch {
      /* a listener bug must not break the gate */
    }
  };
  const planned = o.gateFile.status === 'used' ? o.gateFile.checks : [];
  emit({ type: 'gateStart', checks: planned.map((c) => c.name) });

  // The scan comes first: the checks run code the team just wrote (its
  // tests, say), so they run only when nothing in it looks dangerous.
  const scanFindings: ScanFinding[] = [];
  const unscanned: string[] = [];
  for (const file of o.changedFiles) {
    const text = o.readChangedFile(file);
    if (text === null) continue;
    if (text === undefined) unscanned.push(file);
    else for (const m of scanDangerousPatterns(text)) scanFindings.push({ file, description: m.description });
  }
  emit({ type: 'scanEnd', files: o.changedFiles.length - unscanned.length, findings: scanFindings.length });

  const wroteCode = o.changedFiles.length > 0 || !!o.commandsRan;
  const malwareDone = o.team.outcomes.some((x) => x.task.owner === 'malware' && x.task.reviewsChangesOf && x.status === 'done');
  const holdChecks = scanFindings.length
    ? 'the scan found a dangerous pattern'
    : unscanned.length
      ? 'some changed files could not be scanned'
      : suspiciousFiles(o.team).length
        ? 'Malware Protection flagged files'
        : wroteCode && !malwareDone
          ? 'the Malware Protection review did not finish'
          : undefined;

  const checks: CheckResult[] = [];
  for (const check of planned) {
    let r: CheckResult;
    if (o.signal.aborted) r = { name: check.name, command: check.command, status: 'not run', reason: 'stopped' };
    else if (holdChecks) r = { name: check.name, command: check.command, status: 'not run', reason: `held back: ${holdChecks}` };
    else {
      try {
        r = checkResult(check, await o.runCheck(check));
      } catch (err: any) {
        r = { name: check.name, command: check.command, status: 'failed', reason: err?.message ?? String(err) };
      }
    }
    checks.push(r);
    emit({ type: 'checkEnd', name: r.name, status: r.status, ...(r.reason ? { reason: r.reason } : {}) });
  }

  const facts: GateFacts = { team: o.team, changedFiles: o.changedFiles, gateFile: o.gateFile, checks, scanFindings, unscanned, commandsRan: o.commandsRan };
  const rule = ruleVerdict(facts);
  const result: GateResult = { ...rule, checks, scanFindings, usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, allCostsReported: true };

  if (o.signal.aborted) {
    result.verdict = 'BLOCKED';
    result.reasons = ['the gate was stopped before it finished', ...rule.reasons];
    emit({ type: 'verdict', verdict: result.verdict, reasons: result.reasons });
    return result;
  }

  emit({ type: 'verifying' });
  let verdictFromVerifier: Verdict | undefined;
  try {
    const v = await o.runVerifier(buildEvidence(facts));
    result.verifier = v;
    result.usage = v.usage;
    result.allCostsReported = v.allCostsReported;
    const said = v.output?.verdict;
    if (said === 'BLOCKED' || said === 'CONDITIONAL' || said === 'READY_FOR_HUMAN_APPROVAL') verdictFromVerifier = said;
  } catch (err: any) {
    if (o.isFatal?.(err)) throw err;
    result.reasons = [`the verifier could not run: ${err?.message ?? err}`, ...result.reasons];
  }
  if (!verdictFromVerifier) {
    result.verdict = 'BLOCKED';
    if (!result.reasons.some((r) => r.startsWith('the verifier'))) result.reasons = ['the verifier gave no usable verdict', ...result.reasons];
  } else {
    result.verdict = stricter(rule.verdict, verdictFromVerifier);
    if (STRICTNESS[verdictFromVerifier] > STRICTNESS[rule.verdict]) result.reasons = [`the verifier's verdict is ${verdictFromVerifier}`, ...result.reasons];
  }
  if (o.signal.aborted) {
    result.verdict = 'BLOCKED';
    result.reasons = ['the gate was stopped before it finished', ...result.reasons];
  }
  const summary = result.verifier?.output?.summary;
  emit({
    type: 'verdict',
    verdict: result.verdict,
    reasons: result.reasons.slice(0, 10),
    ...(typeof summary === 'string' ? { summary: summary.length > 500 ? `${summary.slice(0, 500)}...` : summary } : {}),
  });
  return result;
}
