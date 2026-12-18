// src/flows.ts
//
// Flows are data: one file per flow in flows/ (or FLOWS_DIR), named
// <name>.yaml. Adding a flow means adding a file; no code changes.

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import { validateFlowDefinition, type FlowDefinition, type FlowFault } from '@threadbase-sh/agent-types';

export interface RejectedFlow {
  file: string;
  faults: FlowFault[];
}

/** What a worker can run: its flows, and the roles their steps may name. */
export interface Catalogue {
  flows: FlowDefinition[];
  roles: { name: string; description?: string; mayAsk: boolean }[];
}

export function flowsDir(): string {
  return process.env.FLOWS_DIR ?? path.resolve(__dirname, '../flows');
}

/**
 * Every valid flow in the directory, and each file left out with its faults.
 * Read on each call, so an added or edited file applies to the next session.
 */
export function loadFlows(roles: readonly string[], dir = flowsDir()): { flows: FlowDefinition[]; rejected: RejectedFlow[] } {
  const flows: FlowDefinition[] = [];
  const rejected: RejectedFlow[] = [];
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.yaml')).sort()) {
    let definition: unknown;
    let faults: FlowFault[];
    try {
      definition = parse(readFileSync(path.join(dir, file), 'utf8'));
      faults = validateFlowDefinition(definition, { roles });
    } catch (err) {
      faults = [{ path: '', code: 'INVALID_TYPE', message: err instanceof Error ? err.message : String(err) }];
    }
    const name = path.basename(file, '.yaml');
    if (!faults.length && (definition as FlowDefinition).name !== name) {
      // Two files claiming one name would leave which of them runs to the sort order.
      faults = [{ path: 'name', code: 'INVALID_TYPE', message: `name must be "${name}", the file's name` }];
    }
    if (faults.length) rejected.push({ file, faults });
    else flows.push(definition as FlowDefinition);
  }
  return { flows, rejected };
}
