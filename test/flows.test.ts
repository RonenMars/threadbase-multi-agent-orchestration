// test/flows.test.ts
//
// Flows are files: the loader lists the valid ones, leaves a faulty one out
// with its faults, and reads the directory again on every call.
import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { MockActivityEnvironment, TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import { flowCatalogue } from '../src/activities/agents';
import { flowsDir, loadFlows } from '../src/flows';
import { loadRoles } from '../src/roles';

const SHIPPED = path.resolve(__dirname, '../flows');
const ROLES = ['weaver', 'burler'];

const BUILD_FEATURE = `
name: build-feature
version: 3
description: Plan, build, review and test a feature.
steps:
  - id: plan
    role: weaver
    instructions: Write the plan.
  - id: approve-plan
    question: Build this plan?
    options:
      - { label: Build it, action: continue }
      - { label: Change the plan, action: retry }
  - id: build
    role: weaver
  - id: review
    role: burler
    onReject: { backTo: build, max: 2 }
`;

function dir(files: Record<string, string>): string {
  const d = mkdtempSync(path.join(os.tmpdir(), 'flows-'));
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(d, name), text);
  return d;
}

afterEach(() => { vi.unstubAllEnvs(); });

describe('the shipped default flow', () => {
  const load = () => loadFlows(Object.keys(loadRoles(path.resolve(__dirname, '../roles.yaml'))), SHIPPED);

  it('passes the validator against the shipped roles', () => {
    const { flows, rejected } = load();
    expect(rejected).toEqual([]);
    expect(flows.map((f) => f.name)).toEqual(['build-feature', 'default']);
  });

  it("states today's pipeline: worker, reviewer with two send-backs, sign-off", () => {
    const [worker, reviewer, signOff] = load().flows.find((f) => f.name === 'default')!.steps;
    expect(worker).toMatchObject({ role: 'weaver' });
    expect(reviewer).toMatchObject({ role: 'burler', onReject: { backTo: worker.id, max: 2 } });
    expect(reviewer.onLimit).toEqual({
      question: 'The reviewer still rejects this answer after 2 reworks. What now?',
      options: [
        { label: 'Accept anyway', action: 'continue-skip-decisions' },
        { label: 'Retry on a stronger model', action: 'retry-stronger' },
        { label: 'Stop', action: 'stop' },
      ],
      timeout: '12 hours',
      onTimeout: 2,
    });
    expect(signOff).toMatchObject({
      question: 'Release this answer?',
      options: [
        { label: 'Approve', action: 'continue' },
        { label: 'Request changes', action: 'retry' },
        { label: 'Stop', action: 'stop' },
      ],
      timeout: '12 hours',
      onTimeout: 0,
    });
  });
});

describe('loadFlows', () => {
  it('lists every flow in the directory with its steps and version', () => {
    const { flows, rejected } = loadFlows(ROLES, dir({
      'default.yaml': 'name: default\nversion: 1\nsteps:\n  - { id: write, role: weaver }\n',
      'build-feature.yaml': BUILD_FEATURE,
      'notes.txt': 'not a flow',
    }));
    expect(rejected).toEqual([]);
    expect(flows.map((f) => [f.name, f.version, f.steps.map((s) => s.id)])).toEqual([
      ['build-feature', 3, ['plan', 'approve-plan', 'build', 'review']],
      ['default', 1, ['write']],
    ]);
  });

  it('leaves a file with a fault out, names it with its faults, and still loads the others', () => {
    const { flows, rejected } = loadFlows(ROLES, dir({
      'good.yaml': 'name: good\nsteps:\n  - { id: write, role: weaver }\n',
      'bad.yaml': 'name: bad\nsteps:\n  - { id: write, role: nobody, tools: [Bash] }\n',
    }));
    expect(flows.map((f) => f.name)).toEqual(['good']);
    expect(rejected.map((r) => [r.file, r.faults.map((f) => [f.path, f.code])])).toEqual([
      ['bad.yaml', [['steps[0].tools', 'UNKNOWN_FIELD'], ['steps[0].role', 'UNKNOWN_ROLE']]],
    ]);
  });

  it('leaves out a file that is not YAML', () => {
    const { flows, rejected } = loadFlows(ROLES, dir({ 'broken.yaml': 'name: [unclosed\n' }));
    expect(flows).toEqual([]);
    expect(rejected.map((r) => r.file)).toEqual(['broken.yaml']);
    expect(rejected[0].faults[0].message).toMatch(/\S/);
  });

  it('leaves out a flow whose name is not its file name, so two files cannot claim one name', () => {
    const { flows, rejected } = loadFlows(ROLES, dir({
      'default.yaml': 'name: default\nsteps:\n  - { id: write, role: weaver }\n',
      'copy.yaml': 'name: default\nsteps:\n  - { id: write, role: weaver }\n',
    }));
    expect(flows.map((f) => f.name)).toEqual(['default']);
    expect(rejected.map((r) => [r.file, r.faults.map((f) => f.path)])).toEqual([['copy.yaml', ['name']]]);
  });

  it('returns an edited file changed on the next read, with no restart', () => {
    const d = dir({ 'default.yaml': 'name: default\nversion: 1\nsteps:\n  - { id: write, role: weaver }\n' });
    expect(loadFlows(ROLES, d).flows[0].version).toBe(1);
    writeFileSync(path.join(d, 'default.yaml'), 'name: default\nversion: 2\nsteps:\n  - { id: write, role: weaver }\n');
    writeFileSync(path.join(d, 'added.yaml'), 'name: added\nsteps:\n  - { id: write, role: burler }\n');
    expect(loadFlows(ROLES, d).flows.map((f) => [f.name, f.version])).toEqual([['added', undefined], ['default', 2]]);
  });

  it('reads the shipped directory unless FLOWS_DIR names another', () => {
    expect(flowsDir()).toBe(SHIPPED);
    vi.stubEnv('FLOWS_DIR', '/somewhere/else');
    expect(flowsDir()).toBe('/somewhere/else');
  });
});

describe('the catalogue', () => {
  function stubFiles() {
    const roles = dir({
      'roles.yaml': 'coder:\n  runtime: agent-sdk\n  mayAsk: true\n  description: Writes code.\nchecker:\n  model: m\n',
    });
    const d = dir({
      'default.yaml': 'name: default\nversion: 1\ndescription: One step.\nsteps:\n  - { id: write, role: coder }\n',
      'bad.yaml': 'name: bad\nsteps:\n  - { id: write, role: weaver }\n',
    });
    vi.stubEnv('ROLES_FILE', path.join(roles, 'roles.yaml'));
    vi.stubEnv('FLOWS_DIR', d);
  }
  const expected = {
    flows: [{ name: 'default', version: 1, description: 'One step.', steps: [{ id: 'write', role: 'coder' }] }],
    roles: [{ name: 'coder', description: 'Writes code.', mayAsk: true }, { name: 'checker', mayAsk: false }],
  };

  it("lists the valid flows and each role's name, description and mayAsk, and logs a file it left out", async () => {
    stubFiles();
    const env = new MockActivityEnvironment();
    const warn = vi.spyOn(env.context.log, 'warn');
    expect(await env.run(flowCatalogue)).toEqual(expected);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][1]).toMatchObject({ file: 'bad.yaml', faults: [{ path: 'steps[0].role', code: 'UNKNOWN_ROLE' }] });
  });

  describe('as a workflow', () => {
    let env: TestWorkflowEnvironment;
    beforeAll(async () => { env = await TestWorkflowEnvironment.createTimeSkipping(); });
    afterAll(async () => { await env?.teardown(); });

    it('returns what the activity read, with no session running', async () => {
      stubFiles();
      const worker = await Worker.create({
        connection: env.nativeConnection,
        namespace: env.client.options.namespace,
        taskQueue: 'catalogue',
        workflowsPath: path.resolve(__dirname, '../src/workflows/index.ts'),
        activities: { flowCatalogue },
      });
      const result = await worker.runUntil(
        env.client.workflow.execute('catalogueWorkflow', { taskQueue: 'catalogue', workflowId: 'catalogue-1' }),
      );
      expect(result).toEqual(expected);
    });
  });
});
