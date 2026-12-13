import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { createFilesystemPlan, execTempGrantRoot } from './filesystem-plan.js';
import { resolveSandboxConfig } from '../process/sandbox/config.js';

const root = resolve('sandbox-plan-root');

describe('filesystem plan', () => {
  it('is absent when sandbox is disabled or omitted', () => {
    expect(createFilesystemPlan(undefined)).toBeUndefined();
    expect(createFilesystemPlan(resolveSandboxConfig({ enabled: false, read: [root] }))).toBeUndefined();
  });

  it('retains every contributing source for a shared read grant', () => {
    const plan = createFilesystemPlan(resolveSandboxConfig({
      enabled: true,
      read: [root],
      write: [join(root, 'cache')],
      deny: [join(root, 'secret')],
    }), [root, join(root, 'dependency')])!;

    expect(plan.grants.filter(grant => grant.root === root && grant.access === 'read')).toEqual([{
      root,
      access: 'read',
      sources: ['dependency', 'configured-read'],
    }]);
    expect(plan.grants).toContainEqual({
      root: join(root, 'dependency'),
      access: 'read',
      sources: ['dependency'],
    });
    expect(plan.grants).toContainEqual({
      root: join(root, 'cache'),
      access: 'write',
      sources: ['configured-write'],
    });
    expect(plan.denied).toEqual([join(root, 'secret')]);
  });

  it('adds the shared exec temporary directory as one authored write grant', () => {
    const execTemp = join(root, 'my-agent-tmp');
    const plan = createFilesystemPlan(resolveSandboxConfig({ enabled: true }), [], [], execTemp)!;

    expect(plan.grants).toEqual([{ root: execTemp, access: 'write', sources: ['exec-temp'] }]);
    expect(execTempGrantRoot(plan)).toBe(execTemp);
    // Disabled sandbox has no plan, so the shared directory can never arrive unaccompanied.
    expect(createFilesystemPlan(undefined, [], [], execTemp)).toBeUndefined();
    expect(execTempGrantRoot(createFilesystemPlan(resolveSandboxConfig({ enabled: true })))).toBeUndefined();
  });

  it('uses platform identity for grant deduplication', () => {
    // Identity folds case on Windows only, so the same case variant collapses there and stays
    // distinct on a case-sensitive Host.
    const variant = root.toUpperCase();
    const plan = createFilesystemPlan(resolveSandboxConfig({
      enabled: true,
      read: [root, variant],
    }))!;

    expect(plan.grants).toHaveLength(process.platform === 'win32' ? 1 : 2);
  });
});
