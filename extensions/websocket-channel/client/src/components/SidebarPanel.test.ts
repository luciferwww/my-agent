// @vitest-environment happy-dom

import { afterEach, describe, expect, it } from 'vitest';
import { createApp, h, nextTick, reactive, type App } from 'vue';
import SidebarPanel from './SidebarPanel.vue';

let app: App | undefined;
let host: HTMLDivElement;

afterEach(() => {
  app?.unmount();
  app = undefined;
  host?.remove();
});

const permissionModes = [
  {
    mode: 'manual',
    label: 'Manual permissions',
    warning: null,
  },
  {
    mode: 'smart',
    label: 'Smart approvals',
    warning: 'Uses finite rules and your current Model for Exec review. Uncertain or failed reviews still need your decision.',
  },
  {
    mode: 'allow_all',
    label: 'Allow all for this Session',
    warning: 'Tools can run without asking and may change files or execute commands within policy. New Turns use Manual while Sandbox is off.',
  },
] as const;

function normalizedText(element: Element | null): string {
  return element?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
}

async function mount(permissionMode: string, sandboxEnabled = true) {
  host = document.createElement('div');
  document.body.append(host);
  const emitted: string[] = [];
  const props = reactive({
    statusClass: 'connected',
    lastStatusMessage: 'Connected',
    connectionStatusLabel: 'Connected',
    pendingSessionRequestId: null,
    pendingSessionOperation: null,
    selectedSessionId: null,
    chatItemCount: 0,
    pendingSessionsRequestId: null,
    sessions: [],
    sessionsError: '',
    isConnected: true,
    permissionMode,
    sandboxEnabled,
    pendingPermissionRequestId: null,
    hasSessionApprovals: false,
    formatSessionTime: (value: string) => value,
    shortSessionId: (value: string) => value,
    onSelectPermissionMode: (mode: string) => emitted.push(mode),
  });
  app = createApp({ setup: () => () => h(SidebarPanel, props) });
  app.mount(host);
  await nextTick();
  return { props, emitted };
}

function permissionOption(label: string): HTMLButtonElement {
  const option = [...host.querySelectorAll<HTMLButtonElement>('.permission-picker-panel [role="option"]')]
    .find(candidate => normalizedText(candidate.querySelector('.model-picker-option-name')) === label);
  if (!option) throw new Error(`Missing permission option: ${label}`);
  return option;
}

async function openPermissionPicker(): Promise<void> {
  const trigger = host.querySelector<HTMLButtonElement>('.permission-panel .model-picker-trigger');
  if (!trigger) throw new Error('Missing permission picker trigger.');
  trigger.click();
  await nextTick();
}

describe('SidebarPanel permission mode status', () => {
  it.each(permissionModes)('keeps the $mode dropdown and warning while exposing its status only as a live region', async ({ mode, label, warning }) => {
    await mount(mode);

    expect(normalizedText(host.querySelector('.permission-panel .section-title h2'))).toBe('Session permissions');
    expect(host.querySelector('.permission-panel .field-label-text')).toBeNull();
    const trigger = host.querySelector('.permission-panel .model-picker-trigger');
    expect(trigger?.getAttribute('aria-labelledby')).toBe('permission-section-title permission-mode-value');
    const dropdownLabel = host.querySelector('.permission-panel .model-picker-trigger-name');
    expect(normalizedText(dropdownLabel)).toBe(label);
    expect(host.querySelector('.permission-indicator')).toBeNull();

    const status = host.querySelector('.permission-panel .visually-hidden[role="status"]');
    expect(status?.getAttribute('aria-live')).toBe('polite');
    expect(status?.getAttribute('aria-atomic')).toBe('true');
    expect(normalizedText(status)).toBe(`Active: ${label}`);

    const warnings = [...host.querySelectorAll('.permission-warning')].map(normalizedText);
    expect(warnings).toEqual(warning ? [warning] : []);
  });

  it('updates the persistent live status when permission mode changes asynchronously', async () => {
    const { props } = await mount('manual');
    const status = host.querySelector('.permission-panel .visually-hidden[role="status"]');
    expect(status).not.toBeNull();

    for (const { mode, label, warning } of [permissionModes[1], permissionModes[2], permissionModes[0]]) {
      props.permissionMode = mode;
      await nextTick();

      expect(host.querySelector('.permission-panel .visually-hidden[role="status"]')).toBe(status);
      expect(normalizedText(status)).toBe(`Active: ${label}`);
      expect(normalizedText(host.querySelector('.permission-panel .model-picker-trigger-name'))).toBe(label);
      const warnings = [...host.querySelectorAll('.permission-warning')].map(normalizedText);
      expect(warnings).toEqual(warning ? [warning] : []);
    }
  });

  it('keeps Allow all visible but disabled with a danger-styled Sandbox requirement while Sandbox is off', async () => {
    const { emitted } = await mount('manual', false);
    await openPermissionPicker();

    const allowAll = permissionOption('Allow all for this Session');
    expect(allowAll.disabled).toBe(true);
    expect(allowAll.getAttribute('aria-selected')).toBe('false');
    expect(normalizedText(allowAll.querySelector('.model-picker-option-id'))).toBe('Sandbox required');
    expect(allowAll.querySelector('.permission-option-danger')).toBe(allowAll.querySelector('.model-picker-option-id'));

    const manual = permissionOption('Manual permissions');
    const smart = permissionOption('Smart approvals');
    expect(manual.disabled).toBe(false);
    expect(smart.disabled).toBe(false);
    expect(normalizedText(manual.querySelector('.model-picker-option-id'))).toBe('Asks before each protected call');
    expect(normalizedText(smart.querySelector('.model-picker-option-id'))).toBe('Evaluates risk before running tools');

    allowAll.click();
    await nextTick();
    expect(emitted).toEqual([]);
    expect(host.querySelector('.permission-panel .model-picker-trigger')?.getAttribute('aria-expanded')).toBe('true');

    smart.click();
    await nextTick();
    expect(emitted).toEqual(['smart']);
  });

  it('enables Allow all with behavior copy when Sandbox is available', async () => {
    const { emitted } = await mount('manual', true);
    await openPermissionPicker();

    const allowAll = permissionOption('Allow all for this Session');
    expect(allowAll.disabled).toBe(false);
    expect(normalizedText(allowAll.querySelector('.model-picker-option-id'))).toBe('Runs tools without asking');
    expect(allowAll.querySelector('.permission-option-danger')).toBeNull();

    allowAll.click();
    await nextTick();
    expect(emitted).toEqual(['allow_all']);
  });

  it('updates the open permission menu in place when applied Sandbox availability changes', async () => {
    const { props, emitted } = await mount('manual', false);
    await openPermissionPicker();

    const allowAll = permissionOption('Allow all for this Session');
    expect(normalizedText(allowAll.querySelector('.model-picker-option-id'))).toBe('Sandbox required');
    expect(allowAll.querySelector('.permission-option-danger')).toBe(allowAll.querySelector('.model-picker-option-id'));
    props.sandboxEnabled = true;
    await nextTick();
    expect(permissionOption('Allow all for this Session')).toBe(allowAll);
    expect(allowAll.disabled).toBe(false);
    expect(normalizedText(allowAll.querySelector('.model-picker-option-id'))).toBe('Runs tools without asking');
    expect(allowAll.querySelector('.permission-option-danger')).toBeNull();

    props.sandboxEnabled = false;
    await nextTick();
    expect(permissionOption('Allow all for this Session')).toBe(allowAll);
    expect(allowAll.disabled).toBe(true);
    expect(normalizedText(allowAll.querySelector('.model-picker-option-id'))).toBe('Sandbox required');
    expect(allowAll.querySelector('.permission-option-danger')).toBe(allowAll.querySelector('.model-picker-option-id'));
    allowAll.click();
    await nextTick();
    expect(emitted).toEqual([]);
  });
});
