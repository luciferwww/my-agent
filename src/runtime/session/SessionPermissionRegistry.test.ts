import { describe, expect, it, vi } from 'vitest';
import { SessionPermissionRegistry } from './SessionPermissionRegistry.js';

describe('SessionPermissionRegistry', () => {
  it('initializes a Session to Manual and returns stable state', () => {
    const registry = new SessionPermissionRegistry({ now: () => 10 });

    const first = registry.get('session-1', false);
    const second = registry.get('session-1', false);

    expect(first).toEqual({
      sessionId: 'session-1',
      mode: 'manual',
      changedAt: 10,
    });
    expect(second).toBe(first);
  });

  it('stores Allow All in memory and notifies listeners once per change', () => {
    let now = 10;
    const registry = new SessionPermissionRegistry({ now: () => now });
    registry.setSandboxEnabled(true);
    const listener = vi.fn();
    registry.onChange(listener);
    registry.initialize('session-1', true);
    now = 20;

    const state = registry.set('session-1', 'allow_all', true, 'client-1');

    expect(state).toEqual({
      sessionId: 'session-1',
      mode: 'allow_all',
      changedAt: 20,
      changedByClientId: 'client-1',
    });
    expect(registry.set('session-1', 'allow_all', true, 'client-2')).toBe(state);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('folds stored declarations by explicit capability and emits only published changes', () => {
    let now = 10;
    const registry = new SessionPermissionRegistry({ now: () => now });
    registry.setSandboxEnabled(true);
    const changes = vi.fn();
    registry.onChange(changes);
    const declared = registry.initialize('session-1', true, 'allow_all', 'client-1');

    registry.setSandboxEnabled(false);

    const manual = registry.get('session-1', false);
    expect(manual).toMatchObject({ sessionId: 'session-1', mode: 'manual', changedByClientId: 'client-1' });
    expect(registry.get('session-1', false)).toBe(manual);
    expect(registry.get('session-1', true)).toBe(declared);
    expect(registry.peek('session-1')).toBe(declared);
    expect(changes.mock.calls.map(([state]) => state.mode)).toEqual(['allow_all', 'manual']);

    registry.setSandboxEnabled(true);
    expect(changes.mock.calls.map(([state]) => state.mode)).toEqual(['allow_all', 'manual', 'allow_all']);
    expect(registry.get('session-1', true)).toBe(declared);
  });

  it('keeps Smart effective without Sandbox and emits no capability-driven change', () => {
    const registry = new SessionPermissionRegistry({ now: () => 10 });
    const changes = vi.fn();
    registry.onChange(changes);
    const declared = registry.initialize('session-1', false, 'smart', 'client-1');

    expect(declared).toMatchObject({ sessionId: 'session-1', mode: 'smart', changedByClientId: 'client-1' });
    expect(registry.get('session-1', false)).toBe(declared);
    registry.setSandboxEnabled(true);
    expect(registry.get('session-1', true)).toBe(declared);
    expect(registry.set('session-2', 'smart', false)).toMatchObject({ mode: 'smart' });
    expect(changes.mock.calls.map(([state]) => state.mode)).toEqual(['smart', 'smart']);
  });

  it('keeps an explicit Manual declaration after capability returns', () => {
    const registry = new SessionPermissionRegistry({ now: () => 10 });
    registry.setSandboxEnabled(true);
    registry.initialize('session-1', true, 'smart');
    registry.setSandboxEnabled(false);

    const manual = registry.set('session-1', 'manual', false);
    expect(manual.mode).toBe('manual');
    registry.setSandboxEnabled(true);
    expect(registry.get('session-1', true)).toBe(manual);
  });

  it('removes Session state without affecting other Sessions', () => {
    const registry = new SessionPermissionRegistry({ now: () => 10 });
    registry.setSandboxEnabled(true);
    registry.set('session-1', 'allow_all', true);
    const other = registry.set('session-2', 'allow_all', true);

    registry.delete('session-1');

    expect(registry.peek('session-1')).toBeUndefined();
    expect(registry.peek('session-2')).toBe(other);
  });
});
