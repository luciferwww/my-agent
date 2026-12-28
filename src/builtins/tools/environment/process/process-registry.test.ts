import { describe, expect, it, vi } from 'vitest';

import type { ProcessRecord } from './exec-types.js';
import {
  InMemoryProcessRegistry,
  MAX_ACTIVE_MANAGED_PROCESSES,
  MAX_PROCESS_OUTPUT_BYTES,
  MAX_RETAINED_TERMINAL_PROCESSES,
  ProcessRegistryCapacityError,
} from './process-registry.js';

function createRecord(overrides: Partial<ProcessRecord> = {}): ProcessRecord {
  return {
    runId: 'proc_1',
    status: 'starting',
    createdAt: Date.now(),
    output: '',
    ...overrides,
    sessionId: overrides.sessionId ?? 'session-1',
  };
}

describe('InMemoryProcessRegistry', () => {
  it('does not roll back a terminal status', () => {
    const registry = new InMemoryProcessRegistry();
    registry.create(createRecord({ status: 'running' }));

    registry.complete('proc_1', {
      status: 'completed',
      endedAt: Date.now(),
      exitCode: 0,
    });
    registry.complete('proc_1', {
      status: 'failed',
      endedAt: Date.now(),
      exitCode: 1,
    });

    const record = registry.get('proc_1', 'session-1');
    expect(record?.status).toBe('completed');
    expect(record?.exitCode).toBe(0);
  });

  it('isolates lookup by Session', () => {
    const registry = new InMemoryProcessRegistry();
    registry.create(createRecord({ runId: 'owned' }));

    expect(registry.get('owned', 'other-session')).toBeUndefined();
    expect(registry.get('owned', 'session-1')).toBeDefined();
  });

  it('rejects the ninth active managed process without a wait queue', () => {
    const registry = new InMemoryProcessRegistry();
    for (let index = 0; index < MAX_ACTIVE_MANAGED_PROCESSES; index++) {
      registry.create(createRecord({ runId: `active-${index}` }));
    }

    expect(() => registry.create(createRecord({ runId: 'overflow' })))
      .toThrow(ProcessRegistryCapacityError);
  });

  it('retains only the newest bounded output bytes', () => {
    const registry = new InMemoryProcessRegistry();
    registry.create(createRecord());
    registry.appendOutput('proc_1', {
      stream: 'stdout',
      text: 'a'.repeat(MAX_PROCESS_OUTPUT_BYTES + 100),
      timestamp: 1,
    });

    const record = registry.get('proc_1', 'session-1');
    expect(Buffer.byteLength(record?.output ?? '', 'utf8')).toBeLessThanOrEqual(
      MAX_PROCESS_OUTPUT_BYTES,
    );
    expect(record?.output).toMatch(/^\[Earlier process output truncated\]/);
  });

  it('evicts terminal records beyond the fixed retention bound', () => {
    const registry = new InMemoryProcessRegistry();
    for (let index = 0; index <= MAX_RETAINED_TERMINAL_PROCESSES; index++) {
      const runId = `terminal-${index}`;
      registry.create(createRecord({ runId, createdAt: index }));
      registry.complete(runId, {
        status: 'completed',
        endedAt: index,
        exitCode: 0,
      });
    }

    expect(registry.get('terminal-0', 'session-1')).toBeUndefined();
    expect(registry.get(
      `terminal-${MAX_RETAINED_TERMINAL_PROCESSES}`,
      'session-1',
    )).toBeDefined();
  });

  it('cleans up only the requested Session processes', async () => {
    const registry = new InMemoryProcessRegistry();
    let released = false;
    const terminate = vi.fn(async () => { released = true; });
    registry.create(createRecord({
      runId: 'owned',
      status: 'running',
      control: { get released() { return released; }, terminate },
    }));
    registry.create(createRecord({
      runId: 'other',
      sessionId: 'session-2',
    }));

    await registry.cleanupSession('session-1');

    expect(terminate).toHaveBeenCalledWith('abort');
    expect(registry.get('owned', 'session-1')).toBeUndefined();
    expect(registry.get('other', 'session-2')).toBeDefined();
  });

  it('keeps terminal cleanup failures through history eviction and shutdown', async () => {
    const registry = new InMemoryProcessRegistry();
    const terminate = vi.fn(async () => { throw new Error('unconfirmed'); });
    registry.create(createRecord({ runId: 'retained', control: { released: false, terminate } }));
    registry.complete('retained', { status: 'failed', endedAt: 0 });
    for (let index = 0; index <= MAX_RETAINED_TERMINAL_PROCESSES; index++) {
      registry.create(createRecord({ runId: `history-${index}` }));
      registry.complete(`history-${index}`, { status: 'completed', endedAt: index + 1 });
    }
    registry.delete('retained');
    expect(registry.get('retained', 'session-1')?.control).toBeDefined();
    await expect(registry.shutdown()).rejects.toThrow('shutdown did not converge');
    expect(terminate).toHaveBeenCalledWith('abort');
    expect(registry.get('retained', 'session-1')).toBeDefined();
  });

  it('counts a terminal process with unconfirmed resource release against capacity', async () => {
    const registry = new InMemoryProcessRegistry();
    let released = false;
    const terminate = vi.fn(async () => { released = true; });
    for (let index = 0; index < MAX_ACTIVE_MANAGED_PROCESSES - 1; index++) {
      registry.create(createRecord({ runId: `managed-${index}`, sessionId: 'session-2' }));
    }
    registry.create(createRecord({
      runId: 'retained', status: 'completed',
      control: { get released() { return released; }, terminate },
    }));
    expect(() => registry.create(createRecord({ runId: 'managed-overflow', sessionId: 'session-2' })))
      .toThrow(ProcessRegistryCapacityError);
    await registry.cleanupSession('session-1');
    expect(terminate).toHaveBeenCalledExactlyOnceWith('abort');
    expect(registry.get('managed-0', 'session-2')).toBeDefined();
    expect(() => registry.create(createRecord({ runId: 'new' }))).not.toThrow();
  });
});