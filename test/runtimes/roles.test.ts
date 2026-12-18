// test/runtimes/roles.test.ts
import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { getRole, loadRoles } from '../../src/roles';

function rolesFile(yaml: string, files: Record<string, string> = {}): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'roles-'));
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(dir, name), text);
  writeFileSync(path.join(dir, 'roles.yaml'), yaml);
  return path.join(dir, 'roles.yaml');
}

describe('roles', () => {
  it('the shipped roles.yaml runs weaver and burler as text', () => {
    const roles = loadRoles(path.resolve(__dirname, '../../roles.yaml'));
    expect(roles.weaver.runtime).toBe('text');
    expect(roles.burler.runtime).toBe('text');
  });

  describe('the code-writing set (roles.code.yaml, opt-in through ROLES_FILE)', () => {
    const roles = () => loadRoles(path.resolve(__dirname, '../../roles.code.yaml'));
    const WRITERS = ['Edit', 'Write', 'NotebookEdit', 'Bash'];

    it('lets the weaver write files, in an agent-sdk session with a spending cap', () => {
      const { weaver } = roles();
      expect(weaver.runtime).toBe('agent-sdk');
      expect(weaver.tools).toEqual(expect.arrayContaining(['Edit', 'Write']));
      expect(weaver.maxBudgetUsd).toBeGreaterThan(0);
      expect(weaver.prompt).toMatch(/\S/);
    });

    it('keeps the burler from editing files', () => {
      const { burler } = roles();
      expect(burler.runtime).toBe('agent-sdk');
      for (const t of WRITERS) expect(burler.tools ?? []).not.toContain(t);
      expect(burler.prompt).toMatch(/git diff/);
    });

    it('scopes Bash to named commands and never to the network or git history', () => {
      for (const r of Object.values(roles())) {
        expect(r.tools ?? []).not.toContain('Bash');
        for (const rule of r.allow ?? []) {
          expect(rule).toMatch(/^Bash\((git (diff|status|log)|npm (test|run typecheck)):\*\)$/);
        }
      }
    });
  });

  it('reads fields and loads the prompt file next to roles.yaml', () => {
    const file = rolesFile(
      'coder:\n  runtime: agent-sdk\n  model: m\n  prompt: coder.md\n  tools: [Read, Edit]\n  maxBudgetUsd: 2\n',
      { 'coder.md': 'Be careful.' },
    );
    expect(getRole('coder', file)).toEqual({
      name: 'coder', runtime: 'agent-sdk', model: 'm', prompt: 'Be careful.', tools: ['Read', 'Edit'], maxBudgetUsd: 2,
    });
  });

  it('defaults a missing runtime and an unknown role to text', () => {
    const file = rolesFile('weaver:\n  model: m\n');
    expect(getRole('weaver', file).runtime).toBe('text');
    expect(getRole('nobody', file)).toEqual({ name: 'nobody', runtime: 'text' });
  });

  it('reads a description and the permission to ask on an agent-sdk role', () => {
    const file = rolesFile('coder:\n  runtime: agent-sdk\n  mayAsk: true\n  description: Writes code.\n');
    expect(getRole('coder', file)).toMatchObject({ mayAsk: true, description: 'Writes code.' });
  });

  it.each(['runtime: text\n  mayAsk: true', 'mayAsk: true'])('rejects the permission to ask on a text role (%s)', (body) => {
    expect(() => loadRoles(rolesFile(`weaver:\n  ${body}\n`))).toThrow(/role "weaver".*mayAsk/);
  });

  it('accepts mayAsk: false on a text role', () => {
    expect(loadRoles(rolesFile('weaver:\n  mayAsk: false\n')).weaver.runtime).toBe('text');
  });

  it('rejects an unknown runtime', () => {
    expect(() => loadRoles(rolesFile('weaver:\n  runtime: gpt\n'))).toThrow(/runtime "gpt"/);
  });
});
