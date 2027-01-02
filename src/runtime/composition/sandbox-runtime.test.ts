import { describe, expect, it, vi } from 'vitest';
import { resolveSandboxConfig, type SandboxMode } from '../../builtins/tools/environment/index.js';
import { SandboxRuntimeState } from './sandbox-runtime.js';

function configFor(mode: SandboxMode) {
  return resolveSandboxConfig(mode === 'off' ? undefined : { mode });
}

function createState(mode: SandboxMode = 'off', reporter?: (mode: SandboxMode, error: unknown) => void) {
  return new SandboxRuntimeState({ config: configFor(mode) }, reporter);
}

describe('SandboxRuntimeState applied mode projection', () => {
  it('projects the applied mode and increments the runtime generation on publication', () => {
    const state = createState('off');
    expect(state.getMode()).toBe('off');
    expect(state.capture().generation).toBe(0);

    state.publish({ config: configFor('permissive') });
    expect(state.getMode()).toBe('permissive');
    expect(state.capture().generation).toBe(1);

    state.publish({ config: configFor('strict') });
    expect(state.getMode()).toBe('strict');
    expect(state.capture().generation).toBe(2);
  });

  it('notifies each subscribed listener of the applied mode until it unsubscribes', () => {
    const state = createState('off');
    const first = vi.fn();
    const second = vi.fn();
    const unsubscribeFirst = state.onModeChanged(first);
    const unsubscribeSecond = state.onModeChanged(second);

    state.notifyModeChanged('off');
    expect(first).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();

    state.publish({ config: configFor('permissive') });
    state.notifyModeChanged('off');
    expect(first).toHaveBeenCalledExactlyOnceWith('permissive');
    expect(second).toHaveBeenCalledExactlyOnceWith('permissive');

    unsubscribeFirst();
    state.publish({ config: configFor('strict') });
    state.notifyModeChanged('permissive');
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenLastCalledWith('strict');

    unsubscribeSecond();
    state.publish({ config: configFor('off') });
    state.notifyModeChanged('strict');
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(2);
  });

  it('does not notify when a publication keeps the applied mode', () => {
    const state = createState('strict');
    const listener = vi.fn();
    state.onModeChanged(listener);

    state.publish({ config: resolveSandboxConfig({ mode: 'strict', network: 'outbound' }) });
    state.notifyModeChanged('strict');

    expect(state.getMode()).toBe('strict');
    expect(state.capture().generation).toBe(1);
    expect(listener).not.toHaveBeenCalled();
  });

  it('isolates listener failures and reports them while continuing delivery', () => {
    const failure = new Error('Channel unavailable');
    const reporter = vi.fn();
    const state = createState('off', reporter);
    const failing = vi.fn(() => { throw failure; });
    const healthy = vi.fn();
    state.onModeChanged(failing);
    state.onModeChanged(healthy);

    state.publish({ config: configFor('strict') });
    expect(() => state.notifyModeChanged('off')).not.toThrow();

    expect(healthy).toHaveBeenCalledExactlyOnceWith('strict');
    expect(reporter).toHaveBeenCalledExactlyOnceWith('strict', failure);
  });
});
