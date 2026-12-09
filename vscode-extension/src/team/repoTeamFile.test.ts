// Rizo — Copyright (c) 2026 Chaitanya Aggarwal
// Licensed under the Apache License, Version 2.0, modified by the
// Commons Clause (no resale) — see LICENSE for the full terms.

// The repository's own .rizo/team.json must stay valid, so Team mode can
// work on rizo-bot when it's opened at the repository root.

import * as fs from 'fs';
import * as path from 'path';
import { expect, it } from 'vitest';
import { TOOLS } from '../tools/tools';
import { listSkillFiles, loadAgentDefinitions } from './agentDefinition';
import { parseTeamFile } from './teamFile';

it("rizo-bot's own .rizo/team.json is valid", () => {
  const ext = path.resolve(__dirname, '..', '..');
  const team = loadAgentDefinitions(path.join(ext, 'agents'), {
    knownTools: new Set(TOOLS.map((t) => t.function.name)),
    knownSkills: listSkillFiles(path.join(ext, 'skills')),
  });
  const r = parseTeamFile(fs.readFileSync(path.join(ext, '..', '.rizo', 'team.json'), 'utf8'), team.agents);
  expect(r.errors).toEqual([]);
  expect(Object.keys(r.extra).sort()).toEqual(['architect', 'backend', 'frontend', 'qa']);
});
