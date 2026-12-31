<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, useId, watch, type CSSProperties } from 'vue';
import { ChevronLeft, ChevronRight, Ellipsis, X } from '@lucide/vue';
import type { SettingsActionResult } from 'my-agent/extension-api';
import {
  agentPolicySettings, builtinCatalogModelId, builtinCredentialPath, executionPolicySettings, sandboxPolicySettings,
  parseSandboxSettings, modelDraft, modelSettings, modelTokenLimits, object, parseSection, settingsProviders, settingsTools, settingsSkills,
  MODEL_EFFORT_OPTIONS, MODEL_THINKING_OPTIONS, MODEL_TOKEN_FIELDS, ModelTokenLimitError,
  type BuiltinSourceDraft, type SandboxMode, type SandboxSettings, type ModelDraft, type SettingsSection, type SettingsProvider,
  type SettingsTool, type SettingsField, type SettingsSkill,
} from '../client/settings';
import SettingsCredential, { type SecretDraft } from './SettingsCredential.vue';
import SettingsToolSelect from './SettingsToolSelect.vue';
import SettingsSelect from './SettingsSelect.vue';
import SettingsSkillSelect from './SettingsSkillSelect.vue';
import { settingsDropdownPosition } from './settings-dropdown-position';
import type { AppearancePreference } from '../client/theme';

const props = defineProps<{
  open: boolean;
  connected: boolean;
  appearance: AppearancePreference;
  execute: (action: string, input: unknown) => Promise<SettingsActionResult>;
}>();
const emit = defineEmits<{ close: []; catalog: [catalog: unknown]; selectAppearance: [appearance: AppearancePreference] }>();
interface Draft {
  section: SettingsSection;
  baseline: string;
  sources: BuiltinSourceDraft[];
  defaultModel?: { providerId: string; modelId: string };
  enabled: boolean;
  config: Record<string, unknown>;
  secrets: Record<string, SecretDraft>;
  stale: boolean;
  fileUnknown: boolean;
  deny: string;
  skillMode: 'inherit' | 'explicit';
  skills: string[];
  sandbox?: {
    mode: SandboxMode;
    network: SandboxSettings['network'];
    read: string;
    write: string;
    deny: string;
  };
}
const dialog = ref<HTMLDialogElement>();
const drafts = ref<Draft[]>([]);
let sourceDraftKey = 0;
const defaultSection = 'llm';
const selectedSection = ref<string>(defaultSection);
const selectedProviderId = ref('');
const builtinSourceViews = ['builtin-source', 'builtin-model'];
const visibleDrafts = computed(() => drafts.value.filter((draft) =>
  draft.section.id === (['builtin', ...builtinSourceViews].includes(selectedSection.value) ? 'llm' : selectedSection.value)));
const extensions = computed(() => drafts.value.filter((draft) => draft.section.id.startsWith('extension:')));
const agents = computed(() => drafts.value.filter(draft => draft.section.agent));
const sharedDefaults = computed(() => drafts.value.find(draft => draft.section.id === 'agents:defaults'));
const globalSettings = computed(() => drafts.value.filter(draft =>
  draft.section.id === 'agents:execution' || draft.section.id === 'agents:defaults' || draft.section.id === 'agents:skills' || draft.section.id === 'agents:memory' || draft.section.sandbox));
const agentSettings = computed(() => drafts.value.filter(draft => draft.section.agent || draft.section.execution || draft.section.skills || draft.section.sandbox || draft.section.id === 'agents:memory'));
const selectedCategory = computed(() => selectedSection.value === 'general' ? 'general'
  : ['llm', 'builtin', ...builtinSourceViews, 'provider'].includes(selectedSection.value) ? 'llm'
  : ['agents', 'agent-global', 'agent-list', 'general-purpose'].includes(selectedSection.value)
    || visibleDrafts.value[0]?.section.agent || visibleDrafts.value[0]?.section.execution || visibleDrafts.value[0]?.section.skills
    || visibleDrafts.value[0]?.section.sandbox || visibleDrafts.value[0]?.section.id === 'agents:memory' ? 'agents' : 'extensions');
const categories = computed(() => [
  { id: 'general', name: 'General', description: 'Web client preferences', drafts: [] },
  { id: 'llm', name: 'LLM', description: 'Models & providers', drafts: drafts.value.filter((draft) => draft.section.id === 'llm') },
  { id: 'agents', name: 'Agents', description: 'Global settings & Agent list', drafts: agentSettings.value },
  { id: 'extensions', name: 'Extensions', description: 'Installed extensions', drafts: extensions.value },
]);
const categoryOptions = computed(() => categories.value.map(category => ({
  value: category.id,
  label: `${category.name}${category.drafts.some(isDirty) ? ' (unsaved)' : ''}${category.drafts.some(draft => draft.section.restartRequired) ? ' (restart required)' : ''}${category.drafts.some(draft => draft.stale || draft.fileUnknown) ? ' (unconfirmed)' : ''}`,
})));
const busy = ref(false);
type FeedbackKind = 'pending' | 'success' | 'error' | 'info';
const feedback = ref<{ kind: FeedbackKind; message: string }>();
let feedbackVersion = 0;
const modelEditor = ref<{ source: BuiltinSourceDraft; model: ModelDraft; isNew: boolean }>();
const editingModel = computed(() => modelEditor.value?.model);
const modelFieldsId = useId();
const modelLimitErrors = computed(() => editingModel.value ? modelTokenLimits(editingModel.value).errors : {});
const modelMenuId = useId();
const modelMenuPanel = ref<HTMLDivElement>();
const modelMenu = shallowRef<{
  source: BuiltinSourceDraft;
  model: ModelDraft;
  trigger: HTMLButtonElement;
  position: CSSProperties;
  scrollTop: number | undefined;
}>();
const actionModelReady = computed(() => Boolean(modelMenu.value?.source.id.trim() && modelMenu.value?.model.modelId.trim()));
const actionModelId = computed(() => modelMenu.value && builtinCatalogModelId(modelMenu.value.source.id, modelMenu.value.model.modelId));
const diagnostics = ref<unknown[]>([]);
const agentDiagnostics = ref<unknown[]>([]);
const agentTab = ref<'configuration' | 'context'>('configuration');
const agentTabsId = useId();
const contextFile = ref('IDENTITY.md');
const contextNames = ['IDENTITY.md', 'SOUL.md', 'AGENTS.md', 'TOOLS.md'];
const sandboxModeOptions: { value: SandboxMode; label: string }[] = [
  { value: 'off', label: 'Off — host-direct Exec' },
  { value: 'permissive', label: 'Permissive — broad read, explicit writes' },
  { value: 'strict', label: 'Strict — explicit paths only' },
];
const sandboxNetworkOptions: { value: SandboxSettings['network']; label: string }[] = [
  { value: 'none', label: 'No external network' },
  { value: 'outbound', label: 'Outbound, no host loopback' },
  { value: 'outbound-and-loopback', label: 'Outbound and host loopback' },
];
const providers = ref<SettingsProvider[]>([]);
const tools = ref<SettingsTool[]>([]);
const skills = ref<SettingsSkill[]>([]);
const skillDiagnostics = ref<unknown[]>([]);
const skillError = ref('');
const selectedProvider = computed(() => providers.value.find((provider) => provider.providerId === selectedProviderId.value));
const restartRequired = computed(() => drafts.value.some((draft) => draft.section.restartRequired));
const llm = computed(() => drafts.value.find((draft) => draft.section.id === 'llm'));
const saveDraft = computed(() => ['provider', 'builtin', ...builtinSourceViews].includes(selectedSection.value) ? llm.value
  : visibleDrafts.value[0]?.section.agent && agentTab.value === 'context' ? undefined : visibleDrafts.value[0]);
const modelChoices = computed(() => [
  ...(llm.value?.sources ?? []).flatMap((source) => source.models.filter((model) => model.modelId).map((model) => ({
    providerId: 'builtin',
    modelId: builtinCatalogModelId(source.id, model.modelId),
    label: `Built-in / ${source.displayName || source.id} / ${model.displayName || model.modelId}`,
  }))),
  ...providers.value.filter((provider) => provider.providerId !== 'builtin').flatMap((provider) =>
    provider.models.map((model) => ({ providerId: provider.providerId, modelId: model.modelId, label: `${provider.name} / ${model.name}` }))),
]);
function modelToken(reference: { providerId: string; modelId: string }) {
  return JSON.stringify([reference.providerId, reference.modelId]);
}
const defaultSelection = computed({
  get: () => llm.value?.defaultModel ? modelToken(llm.value.defaultModel) : '',
  set: (token: string) => {
    const model = modelChoices.value.find((model) => modelToken(model) === token);
    if (!llm.value) return;
    llm.value.defaultModel = model ? { providerId: model.providerId, modelId: model.modelId } : undefined;
    reportFeedback('info', 'Default changed in the LLM draft only. Save LLM to apply it.');
  },
});
const defaultAvailable = computed(() => modelChoices.value.some((model) => modelToken(model) === defaultSelection.value));
const defaultModelOptions = computed(() => [
  { value: '', label: 'None' },
  ...(llm.value?.defaultModel && !defaultAvailable.value ? [{
    value: defaultSelection.value,
    label: `${llm.value.defaultModel.providerId} / ${llm.value.defaultModel.modelId} (unavailable)`,
    disabled: true,
  }] : []),
  ...modelChoices.value.map(model => ({ value: modelToken(model), label: model.label })),
]);
function isDefault(providerId: string, modelId: string): boolean {
  return !!modelId && llm.value?.defaultModel?.providerId === providerId && llm.value.defaultModel.modelId === modelId;
}
function reportFeedback(kind: FeedbackKind, message: string): number {
  feedback.value = { kind, message };
  return ++feedbackVersion;
}
function finishFeedback(version: number, kind: FeedbackKind, message: string) {
  if (version === feedbackVersion) reportFeedback(kind, message);
}
function providerTarget(provider: SettingsProvider): string | undefined {
  return extensions.value.find((draft) => draft.section.id === provider.configurationSectionId)?.section.id;
}
function enumOptions(field: SettingsField) {
  const values = field.schema?.['enum'];
  if (!Array.isArray(values)) throw new Error('Malformed Extension enum.');
  return [
    { value: undefined, label: 'Omit / use declared default' },
    ...values.map((value: unknown) => ({ value, label: typeof value === 'string' ? value : JSON.stringify(value) })),
  ];
}

function draftSignature(draft: Draft): string {
  return JSON.stringify([
    draft.sources, draft.defaultModel,
    draft.enabled, draft.config, draft.secrets,
    draft.deny,
    draft.skillMode, draft.skills,
    draft.sandbox,
  ]);
}
function isDirty(draft: Draft): boolean {
  return draftSignature(draft) !== draft.baseline;
}
function makeDraft(section: SettingsSection): Draft {
  const builtin = section.settings['builtin'] === undefined ? undefined : object(section.settings['builtin']);
  const reference = section.settings['defaultModel'] === undefined ? undefined : object(section.settings['defaultModel']);
  const savedConfig = section.settings['config'] === undefined ? {} : object(section.settings['config']);
  const sandbox = section.sandbox ? parseSandboxSettings(section.settings) : undefined;
  const tools = section.agent && section.settings['tools'] !== undefined ? object(section.settings['tools']) : {};
  if (builtin && !Array.isArray(builtin['sources'])) {
    throw new Error('Malformed Built-in settings.');
  }
  if (reference && (typeof reference['providerId'] !== 'string' || typeof reference['modelId'] !== 'string')) {
    throw new Error('Malformed default model.');
  }
  const sources: BuiltinSourceDraft[] = (Array.isArray(builtin?.['sources']) ? builtin['sources'] : [])
    .map((value: unknown) => {
      const source = object(value);
      if (typeof source['id'] !== 'string' || typeof source['baseURL'] !== 'string' || !Array.isArray(source['models'])) {
        throw new Error('Malformed Built-in source.');
      }
      const id = source['id'];
      return {
        draftKey: sourceDraftKey++,
        originalId: id,
        id,
        displayName: typeof source['displayName'] === 'string' ? source['displayName'] : '',
        baseURL: source['baseURL'],
        models: source['models'].map(modelDraft),
        secret: { operation: 'keep', value: '' },
      };
    });
  const draft: Draft = {
    section, baseline: '', sources,
    defaultModel: reference ? { providerId: String(reference['providerId']), modelId: String(reference['modelId']) } : undefined,
    enabled: section.agent ? section.agent.enabled : section.settings['enabled'] === true,
    deny: Array.isArray(tools['deny']) ? tools['deny'].join('\n') : '',
    skillMode: section.settings['skills'] === undefined ? 'inherit' : 'explicit',
    skills: Array.isArray(section.settings['skills']) ? [...section.settings['skills']] : [],
    config: section.execution ? { ...section.settings } : Object.fromEntries(section.fields.filter((field) => field.editable && !field.sensitive)
      .map((field) => [field.name, Object.hasOwn(savedConfig, field.name) ? savedConfig[field.name] : undefined])),
    secrets: Object.fromEntries(Object.keys(section.credentials).map((path) => [path, { operation: 'keep', value: '' }])),
    stale: false, fileUnknown: false,
    ...(sandbox ? { sandbox: {
      mode: sandbox.mode, network: sandbox.network, read: sandbox.read.join('\n'),
      write: sandbox.write.join('\n'), deny: sandbox.deny.join('\n'),
    } } : {}),
  };
  draft.baseline = draftSignature(draft);
  return draft;
}
function clearSecretValues(target?: Draft) {
  for (const draft of target ? [target] : drafts.value) {
    for (const secret of Object.values(draft.secrets)) secret.value = '';
    for (const source of draft.sources) source.secret.value = '';
  }
}
function applyCatalog(value: unknown) {
  providers.value = settingsProviders(value);
  emit('catalog', value);
}
function applySkillCatalog(value: unknown) {
  const catalog = settingsSkills(value);
  skills.value = catalog.entries;
  skillDiagnostics.value = catalog.diagnostics;
  skillError.value = '';
}
async function load() {
  if (busy.value || !props.connected) return;
  busy.value = true;
  const version = reportFeedback('pending', 'Loading Settings...');
  const activeSourceId = builtinSourceViews.includes(selectedSection.value)
    ? selectedSource.value?.originalId ?? selectedSource.value?.id
    : undefined;
  try {
    const result = await props.execute('load', {});
    if (!result.ok) throw new Error(result.error.message);
    const output = object(result.output);
    if (!Array.isArray(output['sections'])) throw new Error('Malformed Settings view.');
    tools.value = settingsTools(output['toolCatalog']);
    if (output['skillCatalogError'] !== undefined) {
      const catalogError = object(output['skillCatalogError']);
      if (typeof catalogError['code'] !== 'string' || typeof catalogError['message'] !== 'string') {
        throw new Error('Malformed Skill Catalog error.');
      }
      skills.value = [];
      skillDiagnostics.value = [];
      skillError.value = catalogError['message'];
    } else {
      applySkillCatalog(output['skillCatalog']);
    }
    const loaded = output['sections'].map((section: unknown) => makeDraft(parseSection(section)));
    applyCatalog(output['modelCatalog']);
    clearSecretValues();
    drafts.value = loaded;
    restoreSourceView(llm.value, activeSourceId);
    if (!['general', 'llm', 'builtin', ...builtinSourceViews, 'provider', 'extensions', 'agents', 'agent-global', 'agent-list', 'general-purpose'].includes(selectedSection.value)
      && !loaded.some((draft) => draft.section.id === selectedSection.value)) {
      selectedSection.value = 'extensions';
    }
    diagnostics.value = Array.isArray(output['diagnostics']) ? output['diagnostics'] : [];
    agentDiagnostics.value = Array.isArray(output['agentDiagnostics']) ? output['agentDiagnostics'] : [];
    finishFeedback(version, 'success', 'Settings loaded.');
  } catch (failure) {
    finishFeedback(version, 'error', failure instanceof Error ? `Settings load failed: ${failure.message}` : 'Settings could not be loaded.');
  } finally { busy.value = false; }
}
function credentials(draft: Draft) {
  if (draft.section.id === 'llm') {
    return Object.fromEntries(draft.sources.map((source) => {
      if (source.secret.operation === 'replace') {
        if (!source.secret.value.trim()) throw new Error('Re-enter replacement credentials before submitting.');
        return [builtinCredentialPath(source.id), { operation: 'replace', value: source.secret.value }];
      }
      return [builtinCredentialPath(source.id), { operation: source.secret.operation }];
    }));
  }
  return Object.fromEntries(Object.entries(draft.secrets).map(([path, secret]) => {
    if (secret.operation === 'replace') {
      if (!secret.value.trim()) throw new Error('Re-enter replacement credentials before submitting.');
      return [path, { operation: 'replace', value: secret.value }];
    }
    return [path, { operation: secret.operation }];
  }));
}
function builtin(draft: Draft) {
  return {
    sources: draft.sources.map((source) => ({
      id: source.id,
      ...(source.displayName.trim() ? { displayName: source.displayName } : {}),
      baseURL: source.baseURL,
      models: source.models.map((model) => {
        try {
          return modelSettings(model);
        } catch (error) {
          if (error instanceof ModelTokenLimitError) {
            openModel(source, model);
            void nextTick(() => {
              const advanced = dialog.value?.querySelector<HTMLDetailsElement>('.settings-model-advanced');
              if (!advanced) return;
              advanced.open = true;
              advanced.querySelector<HTMLInputElement>('[aria-invalid="true"]')?.focus();
            });
          }
          throw error;
        }
      }),
    })),
  };
}
function sourceIdRenames(draft: Draft): Record<string, string> {
  return Object.fromEntries(draft.sources.flatMap((source) => (
    source.originalId !== undefined && source.id !== source.originalId
      ? [[source.id, source.originalId]]
      : []
  )));
}
function settings(draft: Draft) {
  if (draft.section.id === 'agents:memory') return { enabled: draft.enabled };
  if (draft.sandbox) return sandboxPolicySettings({ ...draft.sandbox }, parseSandboxSettings(draft.section.settings));
  if (draft.section.execution) return executionPolicySettings(draft.config);
  if (draft.section.agent) {
    const result = agentPolicySettings(draft.section, draft);
    if (draft.section.skills) {
      if (draft.skillMode === 'inherit') delete result['skills'];
      else result['skills'] = [...draft.skills];
    }
    return result;
  }
  if (draft.section.skills) return draft.skillMode === 'inherit' ? {} : { skills: [...draft.skills] };
  if (draft.section.id === 'llm') return {
    ...(draft.section.settings['builtin'] !== undefined || draft.sources.length > 0
      || draft.sources.some((source) => source.secret.operation === 'replace') ? { builtin: builtin(draft) } : {}),
    ...(draft.defaultModel ? { defaultModel: { ...draft.defaultModel } } : {}),
  };
  const config = { ...draft.config };
  for (const field of draft.section.fields) {
    if ((field.schema?.['type'] === 'number' || field.schema?.['type'] === 'integer') && config[field.name] === '') {
      delete config[field.name];
    }
  }
  return { enabled: draft.enabled, config };
}
async function save(draft: Draft) {
  if (busy.value || !props.connected || draft.stale) return;
  busy.value = true;
  const version = reportFeedback('pending', `Saving ${draft.section.name}...`);
  try {
    const activeSourceId = draft.section.id === 'llm' && builtinSourceViews.includes(selectedSection.value)
      ? selectedSource.value?.id
      : undefined;
    const values = settings(draft);
    const input = {
      sectionId: draft.section.id, expectedRevision: draft.section.revision,
      settings: values,
      ...(draft.section.id === 'llm' && Object.hasOwn(values, 'builtin') ? { builtinModelFields: 'replace' } : {}),
      ...(draft.section.id === 'llm' && Object.keys(sourceIdRenames(draft)).length > 0
        ? { sourceIdRenames: sourceIdRenames(draft) } : {}),
      ...(draft.section.agent || draft.section.execution || draft.section.skills || draft.section.sandbox || draft.section.id === 'agents:memory' ? {} : { credentials: credentials(draft) }),
    };
    const response = props.execute('update', input);
    clearSecretValues(draft);
    const result = await response;
    const output = result.output === undefined ? undefined : object(result.output);
    if (output?.['section'] !== undefined) {
      let confirmed: Draft;
      try {
        confirmed = makeDraft(parseSection(output['section']));
      } catch (error) {
        draft.stale = true;
        throw error;
      }
      const index = drafts.value.indexOf(draft);
      if (index >= 0) drafts.value[index] = confirmed;
      if (draft.section.id === 'llm') restoreSourceView(confirmed, activeSourceId);
    }
    if (output?.['modelCatalog'] !== undefined) applyCatalog(output['modelCatalog']);
    if (Array.isArray(output?.['agentSections'])) {
      for (const raw of output['agentSections']) {
        const view = parseSection(raw);
        const existing = drafts.value.find(item => item.section.id === view.id);
        if (existing) {
          existing.section.agent = view.agent;
          existing.section.skills = view.skills;
          existing.section.applicationStatus = view.applicationStatus;
        }
      }
    }
    if (Array.isArray(output?.['agentDiagnostics'])) agentDiagnostics.value = output['agentDiagnostics'];
    if (!result.ok) {
      if (result.error.code === 'rollback_failed' && typeof output?.['revision'] === 'string') {
        draft.section.revision = output['revision'];
        draft.fileUnknown = true;
      } else if (['revision_conflict', 'request_timeout', 'connection_lost', 'invalid_response', 'settings_failed', 'file_state_unknown'].includes(result.error.code)) {
        draft.stale = true;
      }
      throw new Error(`${result.error.message}${result.error.fieldPath ? ` (${result.error.fieldPath})` : ''}`);
    }
    if (!output?.['section']) {
      draft.stale = true;
      throw new Error('Save returned no confirmed section. Reload before saving again.');
    }
    const warnings = output['warnings'];
    const warningNotice = Array.isArray(warnings) && warnings.length
      ? draft.section.sandbox ? ' Runtime reported Sandbox warnings.' : ' Runtime reported retirement warnings; check service logs.'
      : '';
    finishFeedback(version, 'success', `${draft.section.name}: saved.${draft.section.agent || draft.section.skills ? ' Applied to subsequent Turns.' : ''}${warningNotice}`);
  } catch (failure) {
    finishFeedback(version, 'error', `${draft.section.name}: ${failure instanceof Error ? failure.message : 'Save outcome could not be confirmed.'}`);
  } finally { busy.value = false; }
}
function editExecutionNumber(draft: Draft, field: string, event: Event) {
  if (!(event.target instanceof HTMLInputElement)) throw new Error('Expected execution policy input.');
  draft.config[field] = event.target.value;
}
function sharedToolSummary(): string {
  const saved = sharedDefaults.value?.section.settings['tools'];
  const values = saved === undefined ? undefined : object(saved)['deny'];
  return Array.isArray(values) && values.length ? values.join(', ') : '(none)';
}
function backLink(draft: Draft) {
  if (draft.section.id === 'llm') {
    if (selectedSection.value === 'builtin-model') return { target: 'builtin-source', label: 'Source' };
    if (selectedSection.value === 'builtin-source') return { target: 'builtin', label: 'Built-in sources' };
    return { target: 'llm', label: 'Providers' };
  }
  if (draft.section.execution || draft.section.sandbox || ['agents:defaults', 'agents:skills', 'agents:memory'].includes(draft.section.id)) {
    return { target: 'agent-global', label: 'Global settings' };
  }
  return draft.section.agent ? { target: 'agent-list', label: 'Agent list' } : { target: 'extensions', label: 'Extensions' };
}
function moveSettingsTab(event: KeyboardEvent) {
  if (!(event.currentTarget instanceof HTMLElement) || !(event.target instanceof HTMLButtonElement)) return;
  const tabs = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button[role="tab"]')];
  const index = tabs.indexOf(event.target);
  if (index < 0) return;
  let next: number;
  switch (event.key) {
    case 'ArrowLeft': next = (index + tabs.length - 1) % tabs.length; break;
    case 'ArrowRight': next = (index + 1) % tabs.length; break;
    case 'Home': next = 0; break;
    case 'End': next = tabs.length - 1; break;
    default: return;
  }
  event.preventDefault();
  tabs[next].focus();
  tabs[next].click();
}
async function testModel(providerId: string, modelId: string) {
  if (busy.value || !props.connected) return;
  busy.value = true;
  const version = reportFeedback('pending', `${providerId}/${modelId}: Testing...`);
  try {
    const draft = llm.value;
    if (draft?.stale) throw new Error('Reload saved settings before testing this draft.');
    const input = {
      reference: { providerId, modelId },
      ...(providerId === 'builtin' && draft ? {
        builtin: {
          settings: builtin(draft), credentials: credentials(draft),
          builtinModelFields: 'replace',
          ...(Object.keys(sourceIdRenames(draft)).length > 0 ? { sourceIdRenames: sourceIdRenames(draft) } : {}),
          expectedRevision: draft.section.revision,
        },
      } : {}),
    };
    const response = props.execute('test_llm_model', input);
    if (providerId === 'builtin' && draft) clearSecretValues(draft);
    const result = await response;
    if (!result.ok) {
      if (draft && result.error.code === 'revision_conflict') draft.stale = true;
      throw new Error(result.error.message);
    }
    if (object(result.output)['outcome'] !== 'completed') throw new Error('Model Test returned no confirmed call outcome.');
    finishFeedback(version, 'success', `${providerId}/${modelId}: Test completed. Nothing was saved or made default.`);
  } catch (failure) {
    finishFeedback(version, 'error', `${providerId}/${modelId}: ${failure instanceof Error ? failure.message : 'Model Test failed.'}`);
  } finally { busy.value = false; }
}
function setDefault(providerId: string, modelId: string) {
  if (!llm.value) return;
  llm.value.defaultModel = { providerId, modelId };
  reportFeedback('info', `${providerId}/${modelId}: default changed in the LLM draft only. Save LLM to apply it.`);
}
function addSource(draft: Draft) {
  let index = draft.sources.length + 1;
  while (draft.sources.some((source) => source.id === `source-${index}`)) index += 1;
  const source: BuiltinSourceDraft = {
    draftKey: sourceDraftKey++,
    id: `source-${index}`,
    displayName: '',
    baseURL: '',
    models: [],
    secret: { operation: 'keep', value: '' },
  };
  draft.sources.push(source);
  selectedSourceKey.value = source.draftKey;
  selectedSection.value = 'builtin-source';
  reportFeedback('info', 'Source added to the LLM draft. Save LLM to apply it.');
}
function openModel(source: BuiltinSourceDraft, model: ModelDraft, isNew = false) {
  if (editingModel.value !== model) {
    discardBlankModel();
    modelEditor.value = { source, model, isNew };
  }
  selectedSourceKey.value = source.draftKey;
  selectedSection.value = 'builtin-model';
}
function addModel(source: BuiltinSourceDraft) {
  const model = modelDraft({ modelId: '', protocol: 'openai-responses' });
  source.models.push(model);
  openModel(source, model, true);
}
function discardBlankModel() {
  const editor = modelEditor.value;
  if (!editor?.isNew) return;
  const { source, model } = editor;
  if (model.protocol !== 'openai-responses' || model.thinking?.length || model.efforts?.length
    || [model.modelId, model.displayName, model.endpoint, ...Object.values(model.limits)].some((value) => value.trim())) {
    return;
  }
  const index = source.models.indexOf(model);
  if (index >= 0) source.models.splice(index, 1);
  modelEditor.value = undefined;
}
function restoreSourceView(draft: Draft | undefined, sourceId: string | undefined) {
  if (!builtinSourceViews.includes(selectedSection.value)) return;
  const source = draft?.sources.find((candidate) => candidate.id === sourceId);
  selectedSourceKey.value = source?.draftKey;
  selectedSection.value = source ? 'builtin-source' : 'builtin';
}
function toggleModelCapability<T extends string>(values: readonly T[] | undefined, value: T): T[] | undefined {
  const next = values?.includes(value) ? values.filter((candidate) => candidate !== value) : [...values ?? [], value];
  return next.length ? next : undefined;
}
function removeModel(draft: Draft, source: BuiltinSourceDraft, index: number) {
  const removed = source.models.splice(index, 1)[0];
  let message = `${removed?.modelId || 'Model'} removed from the LLM draft. Save LLM to apply it.`;
  if (draft.defaultModel?.providerId === 'builtin'
    && draft.defaultModel.modelId === builtinCatalogModelId(source.id, removed?.modelId ?? '')) {
    draft.defaultModel = undefined;
    message = 'The deleted model was the draft default; that draft selection was cleared. Save LLM to apply it.';
  }
  reportFeedback('info', message);
}
function removeSource(draft: Draft, source: BuiltinSourceDraft) {
  draft.sources = draft.sources.filter((candidate) => candidate !== source);
  if (draft.defaultModel?.providerId === 'builtin'
    && source.models.some((model) => draft.defaultModel?.modelId === builtinCatalogModelId(source.id, model.modelId))) {
    draft.defaultModel = undefined;
  }
  selectedSourceKey.value = undefined;
  selectedSection.value = 'builtin';
  reportFeedback('info', `${source.displayName || source.id} removed from the LLM draft. Save LLM to apply it.`);
}
async function openModelMenu(source: BuiltinSourceDraft, model: ModelDraft, event: MouseEvent) {
  const trigger = event.currentTarget;
  if (!(trigger instanceof HTMLButtonElement)) return;
  if (modelMenu.value?.trigger === trigger) { closeModelMenu(true); return; }
  const menu = {
    source, model, trigger, position: settingsDropdownPosition(trigger, 164),
    scrollTop: trigger.closest<HTMLElement>('.settings-content')?.scrollTop,
  };
  modelMenu.value = menu;
  await nextTick();
  if (modelMenu.value !== menu) return;
  modelMenuPanel.value?.showPopover();
  modelMenuPanel.value?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
}
function closeModelMenu(restoreFocus = false) {
  const trigger = modelMenu.value?.trigger;
  if (modelMenuPanel.value?.matches(':popover-open')) modelMenuPanel.value.hidePopover();
  modelMenu.value = undefined;
  if (restoreFocus) trigger?.focus({ preventScroll: true });
}
function syncModelMenu() {
  if (!modelMenuPanel.value?.matches(':popover-open')) modelMenu.value = undefined;
}
function dismissModelMenuOnScroll(event: Event) {
  if (modelMenu.value && event.currentTarget instanceof HTMLElement && event.currentTarget.scrollTop !== modelMenu.value.scrollTop) {
    closeModelMenu();
  }
}
function runModelAction(action: 'test' | 'default' | 'delete') {
  const menu = modelMenu.value;
  const modelId = actionModelId.value;
  if (!menu || modelId === undefined || !llm.value) return;
  closeModelMenu(true);
  if (action === 'test') void testModel('builtin', modelId);
  else if (action === 'default') setDefault('builtin', modelId);
  else {
    const index = menu.source.models.indexOf(menu.model);
    if (index < 0) throw new Error('The selected model is no longer in the draft.');
    removeModel(llm.value, menu.source, index);
    void nextTick(() => {
      if (!menu.trigger.isConnected) dialog.value?.querySelector<HTMLButtonElement>('.settings-add-model')?.focus();
    });
  }
}
const selectedSourceKey = ref<number>();
const selectedSource = computed(() => llm.value?.sources.find((source) => source.draftKey === selectedSourceKey.value));
watch([busy, selectedSection, () => props.open, () => props.connected], () => closeModelMenu());
watch(() => props.open, async (open) => {
  if (!open) {
    dialog.value?.close();
    discardBlankModel();
    clearSecretValues();
    return;
  }
  selectedSection.value = defaultSection;
  selectedProviderId.value = '';
  selectedSourceKey.value = undefined;
  await nextTick();
  if (!props.open) return;
  dialog.value?.showModal();
  for (const area of dialog.value?.querySelectorAll<HTMLElement>('.settings-content, .settings-nav') ?? []) area.scrollTop = 0;
  if (!drafts.value.length) await load();
});
watch(() => props.connected, (connected) => {
  if (connected) return;
  clearSecretValues();
  for (const draft of drafts.value) draft.stale = true;
  reportFeedback('error', 'Disconnected. Reload saved settings after reconnecting; unsaved drafts have not been retried.');
});
watch(selectedSection, (section) => {
  agentTab.value = 'configuration';
  contextFile.value = 'IDENTITY.md';
  if (section !== 'builtin-model') {
    discardBlankModel();
    modelEditor.value = undefined;
  }
});
watch([() => props.open, () => props.connected], ([open, connected], _, onCleanup) => {
  if (!open || !connected) return;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => { stopped = true; clearTimeout(timer); });
  async function refresh() {
    try {
      const result = await props.execute('skills_catalog', {});
      if (stopped) return;
      if (!result.ok) throw new Error(result.error.message);
      applySkillCatalog(result.output);
    } catch (error) {
      if (!stopped) skillError.value = error instanceof Error ? error.message : 'Skill catalog could not be refreshed.';
    } finally {
      if (!stopped) timer = setTimeout(refresh, 2000);
    }
  }
  void refresh();
}, { immediate: true });
</script>

<template>
  <dialog ref="dialog" class="settings-dialog" aria-labelledby="settings-heading"
    @cancel.prevent="emit('close')" @keydown.escape.stop.prevent="modelMenu ? closeModelMenu(true) : emit('close')">
    <header class="settings-header">
      <div>
        <h2 id="settings-heading">Settings</h2>
        <p>Web client preferences and service configuration. Save service sections independently.</p>
      </div>
      <div class="settings-header-actions">
        <div class="settings-reload">
          <button type="button" class="secondary" :disabled="busy || !connected" @click="load">Reload saved settings</button>
          <small>Discards all unsaved drafts</small>
        </div>
        <button type="button" class="icon-button" aria-label="Close" @click="emit('close')"><X :size="18" aria-hidden="true" /></button>
      </div>
    </header>
    <div class="settings-layout">
      <nav class="settings-nav" aria-label="Settings sections">
        <p class="settings-nav-heading">Sections</p>
        <div class="settings-nav-list">
          <button v-for="category in categories" :key="category.id" type="button" class="session-item"
            :class="{ selected: selectedCategory === category.id }"
            :aria-current="selectedCategory === category.id ? 'page' : undefined"
            @click="selectedSection = category.id">
            <span class="settings-nav-name">{{ category.name }}</span>
            <span class="settings-nav-description">{{ category.description }}</span>
            <span v-if="category.drafts.some(isDirty)" class="settings-badge">Unsaved</span>
            <span v-if="category.drafts.some(draft => draft.section.restartRequired)" class="settings-badge">Restart required</span>
            <span v-if="category.drafts.some(draft => draft.stale || draft.fileUnknown)" class="settings-badge">Unconfirmed</span>
          </button>
        </div>
        <SettingsSelect class="settings-mobile-select" label="Section" :model-value="selectedCategory"
          :options="categoryOptions" @update:model-value="selectedSection = $event" />
      </nav>
      <div class="settings-content" :key="selectedSection" @scroll.passive="dismissModelMenuOnScroll">
    <section v-if="selectedSection === 'general'" class="settings-section">
      <h3>General</h3>
      <SettingsSelect label="Appearance" :model-value="appearance"
        :options="[{ value: 'system', label: 'System' }, { value: 'light', label: 'Light' }, { value: 'dark', label: 'Dark' }]"
        description="Applies immediately and is saved automatically in this browser only."
        @update:model-value="emit('selectAppearance', $event)" />
    </section>
    <p v-if="restartRequired" class="settings-warning" role="status">Saved settings require a manual service restart. Reverting to startup values clears the corresponding requirement.</p>
    <details v-if="diagnostics.length"><summary>Startup diagnostics</summary><pre>{{ JSON.stringify(diagnostics, null, 2) }}</pre></details>
    <section v-if="selectedSection === 'provider'" class="settings-section">
      <button type="button" class="secondary settings-back" @click="selectedSection = 'llm'"><ChevronLeft :size="16" aria-hidden="true" /> Back to Providers</button>
      <template v-if="selectedProvider">
        <h3>{{ selectedProvider.name }}</h3>
        <div v-if="providerTarget(selectedProvider)" class="settings-list-row">
          <strong>Configure Extension</strong>
          <button type="button" class="icon-button" :aria-label="`Configure ${selectedProvider.name} extension`"
            @click="selectedSection = providerTarget(selectedProvider) ?? 'llm'"><ChevronRight :size="18" aria-hidden="true" /></button>
        </div>
        <p v-else class="settings-description">No editable Extension configuration is available for this Provider.</p>
        <fieldset :disabled="busy || !connected">
          <p class="settings-help">Test uses the currently loaded instance, not saved or draft Extension settings, and may incur charges. It never saves. Deadline: 30 seconds including preparation.</p>
          <p v-if="!selectedProvider.models.length" class="settings-description">No loaded models. Configure the owning Extension and restart before testing.</p>
          <div v-for="model in selectedProvider.models" :key="model.modelId" class="settings-model-row">
            <div class="settings-model-copy">
              <strong>{{ model.name }} <span v-if="isDefault(selectedProvider.providerId, model.modelId)" class="settings-badge">Default</span></strong>
              <span v-if="model.name !== model.modelId" class="settings-description">{{ model.modelId }}</span>
            </div>
            <div class="settings-actions">
              <button type="button" class="secondary" :disabled="llm?.stale"
                @click="testModel(selectedProvider.providerId, model.modelId)">Test</button>
              <button type="button" class="secondary" :disabled="!llm || llm.stale || isDefault(selectedProvider.providerId, model.modelId)"
                @click="setDefault(selectedProvider.providerId, model.modelId)">Set default</button>
            </div>
          </div>
          <p class="settings-description">Set default only updates the LLM draft. Save LLM to apply it.</p>
        </fieldset>
      </template>
      <p v-else class="settings-warning">This Provider is no longer in the loaded catalog. Return to Providers to select an available one.</p>
    </section>
    <section v-if="selectedSection === 'agents'" class="settings-section">
      <h3>Agents</h3>
      <div class="settings-list">
        <div v-for="group in [
          { id: 'agent-global', name: 'Global settings', description: 'Execution policy, Sandbox, Memory, Tool permissions and Skills', drafts: globalSettings },
          { id: 'agent-list', name: 'Agent list', description: 'Built-in and named Agents', drafts: agents.filter(item => !item.section.agent?.builtIn) },
        ]" :key="group.id" class="settings-list-row">
          <div class="settings-list-copy">
            <strong>{{ group.name }}</strong>
            <span>{{ group.description }}</span>
            <div class="settings-markers">
              <span v-if="group.drafts.some(isDirty)" class="settings-badge">Unsaved</span>
              <span v-if="group.drafts.some(item => item.section.restartRequired)" class="settings-badge">Restart required</span>
              <span v-if="group.drafts.some(item => item.stale || item.fileUnknown)" class="settings-badge">Unconfirmed</span>
            </div>
          </div>
          <button type="button" class="icon-button" :aria-label="group.name"
            @click="selectedSection = group.id"><ChevronRight :size="18" aria-hidden="true" /></button>
        </div>
      </div>
    </section>
    <section v-if="selectedSection === 'agent-global'" class="settings-section">
      <button type="button" class="secondary settings-back" @click="selectedSection = 'agents'"><ChevronLeft :size="16" aria-hidden="true" /> Back to Agents</button>
      <h3>Global settings</h3>
      <p class="settings-description">Configure execution policy, Sandbox, Memory, default Tool permissions and Skills. Save each section independently.</p>
      <div class="settings-list">
        <div v-for="draft in globalSettings" :key="draft.section.id" class="settings-list-row">
          <div class="settings-list-copy">
            <strong>{{ draft.section.name }}</strong>
            <span>{{ draft.section.execution ? 'Global execution controls' : draft.section.sandbox ? 'Global Exec containment. Changes apply to new Root Turns without a restart.' : draft.section.id === 'agents:memory' ? 'Global Memory enablement. Saved changes require a service restart.' : draft.section.skills ? 'Default Skill selection for Root and Child Turns.' : 'Shared Tool deny list; does not grant approval.' }}</span>
            <div class="settings-markers">
              <span v-if="isDirty(draft)" class="settings-badge">Unsaved</span>
              <span v-if="draft.section.restartRequired" class="settings-badge">Restart required</span>
              <span v-if="draft.stale || draft.fileUnknown" class="settings-badge">Unconfirmed</span>
            </div>
          </div>
          <button type="button" class="icon-button" :aria-label="`Configure ${draft.section.name}`"
            @click="selectedSection = draft.section.id"><ChevronRight :size="18" aria-hidden="true" /></button>
        </div>
      </div>
    </section>
    <section v-if="selectedSection === 'agent-list'" class="settings-section">
      <button type="button" class="secondary settings-back" @click="selectedSection = 'agents'"><ChevronLeft :size="16" aria-hidden="true" /> Back to Agents</button>
      <h3>Agent list</h3>
      <p class="settings-description">Enablement, Tool policy and Skills apply to subsequent Turns. MD changes require restart.</p>
      <details v-if="agentDiagnostics.length"><summary>Agent definition diagnostics</summary><pre>{{ JSON.stringify(agentDiagnostics, null, 2) }}</pre></details>
      <div class="settings-list">
        <div v-if="sharedDefaults" class="settings-list-row">
          <div class="settings-list-copy"><strong>general-purpose</strong><span>Built-in - inherits default Tool permissions; cannot be disabled.</span></div>
          <button type="button" class="icon-button" aria-label="View general-purpose"
            @click="selectedSection = 'general-purpose'"><ChevronRight :size="18" aria-hidden="true" /></button>
        </div>
        <div v-for="draft in agents.filter(item => !item.section.agent?.builtIn)" :key="draft.section.id" class="settings-list-row">
          <div class="settings-list-copy">
            <strong>{{ draft.section.name }}</strong>
            <span>{{ draft.section.agent?.description || 'No valid startup definition.' }}</span>
            <span>{{ draft.section.agent?.enabled ? 'Enabled' : 'Disabled' }}</span>
            <div class="settings-markers">
              <span v-if="!draft.section.agent?.definitionAvailable" class="settings-badge">Definition unavailable</span>
              <span v-if="isDirty(draft)" class="settings-badge">Unsaved</span>
              <span v-if="draft.stale" class="settings-badge">Unconfirmed</span>
            </div>
          </div>
          <button type="button" class="icon-button" :aria-label="`Configure ${draft.section.name}`"
            @click="selectedSection = draft.section.id"><ChevronRight :size="18" aria-hidden="true" /></button>
        </div>
      </div>
    </section>
    <section v-if="selectedSection === 'general-purpose' && sharedDefaults" class="settings-section">
      <button type="button" class="secondary settings-back" @click="selectedSection = 'agent-list'"><ChevronLeft :size="16" aria-hidden="true" /> Back to Agent list</button>
      <h3>general-purpose</h3>
      <p class="settings-help">Built-in Agent. Uses global default Tool permissions, with no independent override. This type cannot be disabled.</p>
      <div class="settings-list-row">
        <div class="settings-list-copy"><strong>Edit default Tool permissions</strong><span>Shared deny (read-only): {{ sharedToolSummary() }}</span></div>
        <button type="button" class="icon-button" aria-label="Edit default Tool permissions"
          @click="selectedSection = 'agents:defaults'"><ChevronRight :size="18" aria-hidden="true" /></button>
      </div>
      <div class="settings-list-row">
        <div class="settings-list-copy"><strong>Edit default Skills</strong><span>Uses the global default Skills selection, with no independent override.</span></div>
        <button type="button" class="icon-button" aria-label="Edit default Skills"
          @click="selectedSection = 'agents:skills'"><ChevronRight :size="18" aria-hidden="true" /></button>
      </div>
    </section>
    <section v-if="selectedSection === 'extensions'" class="settings-section">
      <h3>Extensions</h3>
      <p class="settings-description">Configure installed extensions individually. Saved changes require a manual restart.</p>
      <p v-if="!extensions.length" class="settings-description">No discovered extensions.</p>
      <div class="settings-list">
        <div v-for="draft in extensions" :key="draft.section.id" class="settings-list-row">
          <div class="settings-list-copy">
            <strong>{{ draft.section.name }}</strong>
            <span>{{ draft.enabled ? 'Enabled after restart' : 'Disabled after restart' }}</span>
            <div class="settings-markers">
              <span v-if="isDirty(draft)" class="settings-badge">Unsaved</span>
              <span v-if="draft.section.restartRequired" class="settings-badge">Restart required</span>
              <span v-if="draft.stale || draft.fileUnknown" class="settings-badge">Unconfirmed</span>
            </div>
          </div>
          <button type="button" class="icon-button" :aria-label="`Configure ${draft.section.name}`"
            @click="selectedSection = draft.section.id"><ChevronRight :size="18" aria-hidden="true" /></button>
        </div>
      </div>
    </section>
    <section v-for="draft in visibleDrafts" :key="draft.section.id" class="settings-section">
      <button v-if="selectedSection !== 'llm'" type="button" class="secondary settings-back" @click="selectedSection = backLink(draft).target">
        <ChevronLeft :size="16" aria-hidden="true" /> Back to {{ backLink(draft).label }}
      </button>
      <h3>{{ selectedSection === 'builtin-model' ? (editingModel?.displayName || editingModel?.modelId || 'New model')
        : selectedSection === 'builtin-source' ? (selectedSource?.displayName || selectedSource?.id || 'Built-in source')
        : selectedSection === 'builtin' ? 'Built-in Provider' : draft.section.id === 'llm' ? 'LLM' : draft.section.name }}</h3>
      <p v-if="draft.section.restartRequired" class="settings-warning">Saved, not applied: restart required.</p>
      <p v-if="draft.section.applicationStatus && draft.section.applicationStatus !== 'current' && !draft.section.restartRequired" class="settings-warning">
        Saved configuration application status: {{ draft.section.applicationStatus }}. Successful file saving alone does not confirm Runtime application.
      </p>
      <p v-if="draft.stale" class="settings-warning">Reload before saving. This editor's revision or connection is no longer confirmed.</p>
      <p v-if="draft.fileUnknown" class="settings-warning">File state is unknown after failed rollback. These are retained drafts, not confirmed saved values. A new explicit save is still allowed.</p>
      <details v-if="draft.section.diagnostics.length"><summary>Extension diagnostics</summary><pre>{{ JSON.stringify(draft.section.diagnostics, null, 2) }}</pre></details>
      <fieldset :disabled="busy || !connected || draft.stale">
        <template v-if="draft.section.id === 'llm'">
          <template v-if="selectedSection === 'llm'">
            <div class="settings-default">
              <SettingsSelect v-model="defaultSelection" label="Default model" :options="defaultModelOptions" />
              <button type="button" class="secondary" :disabled="!defaultAvailable || !draft.defaultModel"
                @click="draft.defaultModel && testModel(draft.defaultModel.providerId, draft.defaultModel.modelId)">Test selected model</button>
            </div>
            <p class="settings-description">Default selection and Built-in configuration share one LLM draft. Save LLM to apply both.</p>
          </template>
          <p v-if="selectedSection !== 'builtin-model'" class="settings-help">Test makes a real model request and may incur charges. Built-in tests use this draft; other Providers use currently loaded instances. Test never saves. Deadline: 30 seconds including preparation.</p>
          <template v-if="selectedSection === 'llm'">
            <h4 class="settings-list-heading">Providers</h4>
            <div class="settings-list">
              <div class="settings-list-row">
                <div class="settings-list-copy">
                  <strong>Built-in</strong>
                  <span>{{ draft.sources.reduce((total, source) => total + source.models.length, 0) }} draft models in {{ draft.sources.length }} source{{ draft.sources.length === 1 ? '' : 's' }}</span>
                </div>
                <button type="button" class="icon-button" aria-label="Built-in details"
                  @click="selectedSection = 'builtin'"><ChevronRight :size="18" aria-hidden="true" /></button>
              </div>
              <div v-for="provider in providers.filter(provider => provider.providerId !== 'builtin')" :key="provider.providerId" class="settings-list-row">
                <div class="settings-list-copy">
                  <strong>{{ provider.name }} <span v-if="providerTarget(provider)" class="settings-badge">Extension</span></strong>
                  <span>{{ provider.models.length }} loaded {{ provider.models.length === 1 ? 'model' : 'models' }}</span>
                  <span v-if="!providerTarget(provider)">No editable Extension configuration is available.</span>
                </div>
                <button type="button" class="icon-button" :aria-label="`${provider.name} details`"
                  @click="selectedProviderId = provider.providerId; selectedSection = 'provider'"><ChevronRight :size="18" aria-hidden="true" /></button>
              </div>
            </div>
          </template>
          <template v-else-if="selectedSection === 'builtin'">
            <p class="settings-description">Each source owns its API prefix and credential. Models are explicitly registered under one source.</p>
            <div class="settings-list">
              <div v-for="source in draft.sources" :key="source.draftKey" class="settings-list-row">
                <div class="settings-list-copy">
                  <strong>{{ source.displayName || source.id || 'New source' }}</strong>
                  <span>{{ source.id }} · {{ source.models.length }} model{{ source.models.length === 1 ? '' : 's' }}</span>
                  <span>{{ source.baseURL || 'Base URL not configured' }}</span>
                </div>
                <button type="button" class="icon-button" :aria-label="`Edit ${source.displayName || source.id || 'source'}`"
                  @click="selectedSourceKey = source.draftKey; selectedSection = 'builtin-source'"><ChevronRight :size="18" aria-hidden="true" /></button>
              </div>
            </div>
            <button type="button" class="secondary settings-add" @click="addSource(draft)">Add source</button>
            <p class="settings-description">Source and model edits share the LLM draft and are applied atomically when you save LLM.</p>
          </template>
          <template v-else-if="selectedSection === 'builtin-source' && selectedSource">
          <div class="settings-group">
            <div class="settings-source-identity">
              <label>Source ID<input v-model="selectedSource.id" autocomplete="off"></label>
              <label>Display name (optional)<input v-model="selectedSource.displayName" autocomplete="off"></label>
            </div>
            <label>Base URL<input v-model="selectedSource.baseURL" type="url" autocomplete="off"></label>
            <SettingsCredential v-model="selectedSource.secret"
              :metadata="draft.section.credentials[builtinCredentialPath(selectedSource.originalId ?? selectedSource.id)] ?? { configured: false }"
              label="API key" />
            <article v-for="(model, index) in selectedSource.models" :key="index" class="settings-model-item">
              <div class="settings-model-row">
                <div class="settings-model-copy">
                  <div class="settings-model-title">
                    <strong>{{ model.displayName || model.modelId || 'New model' }}</strong>
                    <span v-if="isDefault('builtin', builtinCatalogModelId(selectedSource.id, model.modelId))" class="settings-badge">Default</span>
                  </div>
                  <span class="settings-description">{{ model.displayName && model.modelId ? `${model.modelId} / ` : '' }}{{ model.protocol }}</span>
                </div>
                <div class="settings-model-actions">
                  <button type="button" class="icon-button" :aria-label="`Actions for ${model.modelId || 'new model'}`"
                    :aria-expanded="modelMenu?.model === model" :aria-controls="modelMenuId" :popovertarget="modelMenuId"
                    @click.prevent="openModelMenu(selectedSource, model, $event)"><Ellipsis :size="18" aria-hidden="true" /></button>
                  <button type="button" class="icon-button" :aria-label="`Edit ${model.modelId || 'new model'}`"
                    @click="openModel(selectedSource, model)"><ChevronRight :size="18" aria-hidden="true" /></button>
                </div>
              </div>
            </article>
            <button type="button" class="secondary settings-add settings-add-model" @click="addModel(selectedSource)">Add model</button>
            <button type="button" class="secondary settings-delete" @click="removeSource(draft, selectedSource)">Delete source</button>
          </div>
          <p class="settings-description">Save LLM also saves the default model selected on the Providers page.</p>
          </template>
          <template v-else-if="selectedSection === 'builtin-model' && editingModel">
            <div class="settings-model">
              <label>Model ID<input v-model="editingModel.modelId"></label>
              <label>Display name (optional)<input v-model="editingModel.displayName"></label>
              <SettingsSelect v-model="editingModel.protocol" label="Protocol"
                :options="['openai-responses', 'openai-chat-completions', 'anthropic-messages'].map(value => ({ value, label: value }))" />
              <label>Relative endpoint (optional)<input v-model="editingModel.endpoint" placeholder="/v1/responses"></label>
            </div>
            <details class="settings-model-advanced">
              <summary>Advanced (optional)</summary>
              <h4 class="settings-list-heading">Token limits</h4>
              <p class="settings-description">All limits are optional and measured in tokens. Fill in only what the provider documents.</p>
              <div class="settings-model-limits">
                <div v-for="{ field, label, placeholder } in MODEL_TOKEN_FIELDS" :key="field">
                  <label>{{ label }}<input v-model="editingModel.limits[field]" inputmode="numeric" :placeholder="placeholder"
                    :aria-invalid="modelLimitErrors[field] ? 'true' : undefined"
                    :aria-describedby="modelLimitErrors[field] ? `${modelFieldsId}-${field}` : undefined"></label>
                  <small v-if="modelLimitErrors[field]" :id="`${modelFieldsId}-${field}`" class="settings-model-error">{{ modelLimitErrors[field] }}</small>
                </div>
              </div>
              <details class="settings-model-reasoning">
                <summary>Reasoning capabilities</summary>
                <p class="settings-description">Declare what the model supports, not its defaults. Leave unknown groups unselected.</p>
                <fieldset>
                  <legend>Thinking switches</legend>
                  <div class="settings-model-checks">
                    <label v-for="value in MODEL_THINKING_OPTIONS" :key="value" class="settings-checkbox">
                      <input type="checkbox" :checked="editingModel.thinking?.includes(value)"
                        @change="editingModel.thinking = toggleModelCapability(editingModel.thinking, value)"><span>{{ value }}</span>
                    </label>
                  </div>
                </fieldset>
                <fieldset>
                  <legend>Reasoning effort levels</legend>
                  <div class="settings-model-checks">
                    <label v-for="value in MODEL_EFFORT_OPTIONS" :key="value" class="settings-checkbox">
                      <input type="checkbox" :checked="editingModel.efforts?.includes(value)"
                        @change="editingModel.efforts = toggleModelCapability(editingModel.efforts, value)"><span>{{ value }}</span>
                    </label>
                  </div>
                </fieldset>
              </details>
            </details>
          </template>
        </template>
        <template v-else-if="draft.section.id === 'agents:memory'">
          <label class="settings-checkbox"><input v-model="draft.enabled" type="checkbox"><span>Enable Memory</span></label>
          <p class="settings-help">Memory uses a local embedding model. When required files are not cached, they are downloaded from Hugging Face. If the source is unreachable, set HF_ENDPOINT to a trusted Hugging Face-compatible mirror and restart.</p>
          <p class="settings-description">Saved changes require a service restart.</p>
        </template>
        <template v-else-if="draft.sandbox && draft.section.sandbox">
          <p class="settings-help">OS containment and software path checks for Exec and Builtin file/search tools in enabled modes. Explicit dependency reads are added at execution, not saved here. Host web tools and arbitrary Extensions remain outside this boundary. Tool approval remains separate.</p>
          <p class="settings-description" role="status">Currently running: Sandbox {{ draft.section.sandbox.applied.mode === 'off' ? 'off (host-direct Exec)' : draft.section.sandbox.applied.mode }}.
            Network policy: {{ draft.section.sandbox.applied.mode === 'off' ? 'inactive while Sandbox is off' : draft.section.sandbox.applied.network }}.</p>
          <SettingsSelect v-model="draft.sandbox.mode" label="Sandbox mode" :options="sandboxModeOptions" />
          <p v-if="draft.sandbox.mode === 'off'" class="settings-warning">Turning Sandbox off makes Exec run directly on the host for new Root Turns and their Child Turns. Those commands use normal account access without Sandbox network or path restrictions. Path and network values are saved but inactive.</p>
          <p v-else-if="draft.sandbox.mode === 'strict'" class="settings-help">Strict grants only configured paths, explicit dependency reads, eligible host PATH reads, Session files and the shared Exec temp directory. It adds no implicit filesystem baseline or hard protections.</p>
          <p v-else class="settings-help">Permissive adds broad local reads from fixed Windows drives or Linux platform roots and your account home. Writes remain limited to configured paths, Session files and the shared Exec temp directory. System secrets, current-user ~/.ssh and Agent Home state remain hard denied, and an existing direct .git under a configured write root stays read-only.</p>
          <SettingsSelect v-model="draft.sandbox.network" label="Network access" :options="sandboxNetworkOptions" :disabled="draft.sandbox.mode === 'off'" />
          <p v-if="draft.sandbox.mode !== 'off' && draft.sandbox.network === 'outbound-and-loopback'" class="settings-warning" role="status">Host loopback lets commands and dependencies reach local services that may trust localhost. Access is bidirectional. Selecting and saving this mode explicitly authorizes it.</p>
          <p v-if="draft.sandbox.mode !== 'off' && draft.section.sandbox.platform === 'linux' && draft.sandbox.network === 'outbound-and-loopback'" class="settings-warning" role="status">Linux MXC 1.1.0 does not support host-loopback access. Saving this enabled configuration will fail without changing the applied Sandbox settings.</p>
          <p v-if="draft.sandbox.mode !== 'off' && !['win32', 'linux'].includes(draft.section.sandbox.platform)" class="settings-warning" role="status">Sandbox execution is not supported on this Host platform. Saving an enabled configuration will fail without changing the applied Sandbox settings.</p>
          <p v-if="draft.sandbox.mode !== 'off' && draft.section.sandbox.platform === 'linux' && draft.sandbox.network !== 'none'" class="settings-help">Linux outbound requires operator-provisioned private-network helpers and can reach private-network destinations. The Agent does not install helpers automatically.</p>
          <p class="settings-help">Use absolute paths from the Host filesystem, one per line. No globs or UNC paths. The working directory is not granted automatically.</p>
          <p class="settings-help">Read: read-only. Write: read and write. Deny: denied content access under the native policy rules.</p>
          <label>Read paths<textarea v-model="draft.sandbox.read" rows="4" spellcheck="false"></textarea></label>
          <label>Write paths<textarea v-model="draft.sandbox.write" rows="4" spellcheck="false"></textarea></label>
          <label>Deny paths<textarea v-model="draft.sandbox.deny" rows="4" spellcheck="false"></textarea></label>
          <p class="settings-description">Saving a non-off configuration checks Host capability before applying it. Successful changes apply to new Root Turns without a restart. Already admitted Root Turns and their Child Turns keep their current Sandbox settings.</p>
        </template>
        <template v-else-if="draft.section.execution">
          <label class="settings-checkbox">
            <input type="checkbox" :checked="(draft.config['steeringEnabled'] ?? draft.section.execution.defaults.steeringEnabled) === true"
              @change="draft.config['steeringEnabled'] = !(draft.config['steeringEnabled'] ?? draft.section.execution.defaults.steeringEnabled)">
            <span>Enable steering</span>
          </label>
          <div class="settings-reset">
            <small>Default: {{ draft.section.execution.defaults.steeringEnabled }}. {{ Object.hasOwn(draft.config, 'steeringEnabled') ? 'Explicit override' : 'Using default' }}.</small>
            <button type="button" class="secondary" aria-label="Reset steeringEnabled" :disabled="!Object.hasOwn(draft.config, 'steeringEnabled')" @click="delete draft.config['steeringEnabled']">Reset to default</button>
          </div>
          <label>Maximum Subagent depth
            <input type="number" min="0" step="1" :value="draft.config['maxSubagentDepth'] ?? draft.section.execution.defaults.maxSubagentDepth"
              @input="editExecutionNumber(draft, 'maxSubagentDepth', $event)">
          </label>
          <div class="settings-reset">
            <small>0 disables delegation. Default: {{ draft.section.execution.defaults.maxSubagentDepth }}. {{ Object.hasOwn(draft.config, 'maxSubagentDepth') ? 'Explicit override' : 'Using default' }}.</small>
            <button type="button" class="secondary" aria-label="Reset maxSubagentDepth" :disabled="!Object.hasOwn(draft.config, 'maxSubagentDepth')" @click="delete draft.config['maxSubagentDepth']">Reset to default</button>
          </div>
          <label class="settings-checkbox">
            <input type="checkbox" :checked="draft.config['maxLlmCallsPerTurn'] !== undefined"
              @change="draft.config['maxLlmCallsPerTurn'] === undefined ? draft.config['maxLlmCallsPerTurn'] = '' : delete draft.config['maxLlmCallsPerTurn']">
            <span>Limit Model calls per Turn</span>
          </label>
          <label v-if="draft.config['maxLlmCallsPerTurn'] !== undefined">Maximum Model calls per Turn
            <input type="number" min="1" step="1" :value="draft.config['maxLlmCallsPerTurn']"
              @input="editExecutionNumber(draft, 'maxLlmCallsPerTurn', $event)">
          </label>
          <div class="settings-reset">
            <small>Default: {{ draft.section.execution.defaults.maxLlmCallsPerTurn ?? 'No count limit' }}. Applies independently to each Root and Child Turn.</small>
            <button type="button" class="secondary" aria-label="Reset maxLlmCallsPerTurn" :disabled="!Object.hasOwn(draft.config, 'maxLlmCallsPerTurn')" @click="delete draft.config['maxLlmCallsPerTurn']">Reset to default</button>
          </div>
        </template>
        <template v-else-if="draft.section.skills && !draft.section.agent">
          <p class="settings-help">Default Skill selection for subsequent Root and Child Turns. Newly discovered Skills are not selected automatically.</p>
          <label class="settings-checkbox"><input type="checkbox" :checked="draft.skillMode === 'inherit'"
            @change="draft.skillMode = draft.skillMode === 'inherit' ? 'explicit' : 'inherit'"><span>Use default (no Skills)</span></label>
          <SettingsSkillSelect :skills="skills" :model-value="draft.skillMode === 'inherit' ? [] : draft.skills"
            :disabled="draft.skillMode === 'inherit'" @update:model-value="draft.skills = $event" />
          <p v-if="skillError" class="settings-warning" role="status">{{ skillError }}</p>
          <details v-if="skillDiagnostics.length"><summary>Skill diagnostics</summary><pre>{{ JSON.stringify(skillDiagnostics, null, 2) }}</pre></details>
        </template>
        <template v-else-if="draft.section.agent">
          <div v-if="!draft.section.agent.builtIn" class="settings-tabs settings-tabs-primary" role="tablist"
            aria-label="Agent settings" @keydown="moveSettingsTab">
            <button :id="`${agentTabsId}-configuration-tab`" type="button" role="tab"
              :aria-controls="`${agentTabsId}-configuration`" :aria-selected="agentTab === 'configuration'"
              :tabindex="agentTab === 'configuration' ? 0 : -1" @click="agentTab = 'configuration'">Configuration</button>
            <button :id="`${agentTabsId}-context-tab`" type="button" role="tab"
              :aria-controls="`${agentTabsId}-context`" :aria-selected="agentTab === 'context'"
              :tabindex="agentTab === 'context' ? 0 : -1" @click="agentTab = 'context'">Context</button>
          </div>
          <div v-show="agentTab === 'configuration' || draft.section.agent.builtIn" class="settings-tab-panel"
            :id="draft.section.agent.builtIn ? undefined : `${agentTabsId}-configuration`"
            :role="draft.section.agent.builtIn ? undefined : 'tabpanel'"
            :aria-labelledby="draft.section.agent.builtIn ? undefined : `${agentTabsId}-configuration-tab`">
          <template v-if="agentTab === 'configuration' || draft.section.agent.builtIn">
            <p class="settings-description">{{ draft.section.agent.description }}</p>
            <p v-if="draft.section.agent.builtIn" class="settings-help">Shared Tool defaults for subsequent Root and Child Turns, including general-purpose and named Agents that inherit them. Already admitted Turns retain their captured policy.</p>
            <template v-else>
              <label class="settings-checkbox"><input v-model="draft.enabled" type="checkbox"><span>Enabled</span></label>
              <p v-if="!draft.section.agent.definitionAvailable" class="settings-warning">No valid startup definition. This override cannot register an Agent. A requested specialist falls back to general-purpose unless explicitly disabled.</p>
              <p class="settings-description">Model: {{ draft.section.agent.model === 'inherit' || !draft.section.agent.model ? 'Inherit Parent model' : `${draft.section.agent.model.providerId} / ${draft.section.agent.model.modelId}` }} (read-only)</p>
              <p v-if="draft.section.agent.modelAvailable === false" class="settings-warning">The configured or recommended model is not in the loaded catalog. Task-time resolution will report unavailable models; no silent model fallback.</p>
            </template>
            <p class="settings-help">Prohibited Tools are unavailable. Other Tools request authorization for their operations; this list does not grant approval.</p>
            <p v-if="!draft.section.agent.builtIn" class="settings-help">Shared deny (read-only): {{ draft.section.agent.sharedDeny.join(', ') || '(none)' }}. Local settings cannot remove these entries.</p>
            <SettingsToolSelect v-model="draft.deny" :label="draft.section.agent.builtIn ? 'Shared prohibited tools' : 'Additional prohibited tools'"
              :tools="tools" :locked-tools="draft.section.agent.sharedDeniedTools" />
            <template v-if="draft.section.skills">
              <h4>Skills</h4>
              <label class="settings-checkbox"><input type="checkbox" :checked="draft.skillMode === 'inherit'"
                @change="draft.skillMode = draft.skillMode === 'inherit' ? 'explicit' : 'inherit'"><span>Inherit default Skills</span></label>
              <p v-if="draft.skillMode === 'inherit'" class="settings-description">Default selection (read-only): {{ draft.section.skills.shared.join(', ') || '(none)' }}</p>
              <p v-else-if="!draft.skills.length" class="settings-description">Custom empty selection: no Skills enabled.</p>
              <SettingsSkillSelect :skills="skills" :model-value="draft.skillMode === 'inherit' ? draft.section.skills.shared : draft.skills"
                :disabled="draft.skillMode === 'inherit'" @update:model-value="draft.skills = $event" />
              <p v-if="skillError" class="settings-warning" role="status">{{ skillError }}</p>
              <details v-if="skillDiagnostics.length"><summary>Skill diagnostics</summary><pre>{{ JSON.stringify(skillDiagnostics, null, 2) }}</pre></details>
            </template>
          </template>
          </div>
          <div v-if="!draft.section.agent.builtIn" v-show="agentTab === 'context'" class="settings-tab-panel"
            :id="`${agentTabsId}-context`" role="tabpanel" :aria-labelledby="`${agentTabsId}-context-tab`">
          <template v-if="agentTab === 'context'">
            <p class="settings-help">Read-only startup snapshot. Manual MD edits, additions and deletions require restart. Reload saved settings does not reread MD.</p>
            <div class="settings-tabs settings-tabs-files" role="tablist" aria-label="Context files" @keydown="moveSettingsTab">
              <button v-for="name in contextNames" :id="`${agentTabsId}-${name}-tab`" :key="name" type="button"
                role="tab" :aria-controls="`${agentTabsId}-${name}`" :aria-selected="contextFile === name"
                :tabindex="contextFile === name ? 0 : -1" @click="contextFile = name">{{ name }}</button>
            </div>
            <div v-for="name in contextNames" :id="`${agentTabsId}-${name}`" :key="name" v-show="contextFile === name"
              class="settings-tab-panel" role="tabpanel" :aria-labelledby="`${agentTabsId}-${name}-tab`" tabindex="0">
              <template v-if="contextFile === name">
                <p v-if="draft.section.agent.missingFiles.includes(name)" class="settings-warning">Missing {{ name }} at startup. Child Context inherits the corresponding Parent file.</p>
                <template v-else-if="name === 'IDENTITY.md'">
                  <h4>Frontmatter metadata (not child instructions)</h4>
                  <pre class="settings-context">{{ JSON.stringify(draft.section.agent.metadata, null, 2) }}</pre>
                  <h4>Body (running Context)</h4>
                  <pre class="settings-context">{{ draft.section.agent.instructionFiles.find(file => file.path === name)?.content || '(empty or omitted by Context budget)' }}</pre>
                  <details><summary>Raw startup snapshot</summary><pre class="settings-context">{{ draft.section.agent.contextFiles.find(file => file.path === name)?.content }}</pre></details>
                </template>
                <pre v-else class="settings-context">{{ draft.section.agent.contextFiles.find(file => file.path === name)?.content || '(empty or omitted by Context budget)' }}</pre>
              </template>
            </div>
          </template>
          </div>
        </template>
        <template v-else>
          <p>Extension parameters and enablement take effect only after a manual restart.</p>
          <label class="settings-checkbox">
            <input v-model="draft.enabled" type="checkbox">
            <span>Enabled <small class="settings-description">(requires service restart after saving)</small></span>
          </label>
          <template v-for="field in draft.section.fields" :key="field.path">
            <p v-if="!field.editable">{{ field.name }}: {{ field.supported ? 'read-only' : 'unsupported Schema form' }}; retained by the server, value not exposed.</p>
            <SettingsSelect v-else-if="!field.sensitive && Array.isArray(field.schema?.['enum'])"
              v-model="draft.config[field.name]" :label="String(field.schema?.['title'] || field.name)"
              :description="String(field.schema?.['description'] ?? '')" :options="enumOptions(field)" />
            <label v-else-if="!field.sensitive && field.schema?.['type'] === 'boolean'" class="settings-checkbox">
              <input v-model="draft.config[field.name]" type="checkbox">
              <span class="settings-checkbox-copy">
                <span>{{ field.schema?.['title'] || field.name }}</span>
                <small v-if="field.schema?.['description']">{{ field.schema['description'] }}</small>
              </span>
            </label>
            <label v-else-if="!field.sensitive">
              {{ field.schema?.['title'] || field.name }}
              <span v-if="field.schema?.['description']">{{ field.schema['description'] }}</span>
              <input v-if="field.schema?.['type'] === 'number' || field.schema?.['type'] === 'integer'"
                v-model.number="draft.config[field.name]" type="number" :step="field.schema['type'] === 'integer' ? 1 : 'any'">
              <input v-else v-model="draft.config[field.name]" :placeholder="String(field.schema?.['default'] ?? '')">
            </label>
          </template>
          <SettingsCredential v-for="(secret, path) in draft.secrets" :key="path" v-model="draft.secrets[path]"
            :metadata="draft.section.credentials[path]" :label="String(path)" />
        </template>
      </fieldset>
    </section>
      </div>
    </div>
      <div :id="modelMenuId" ref="modelMenuPanel" popover="auto" class="settings-model-menu" role="group"
        aria-label="Model actions" :style="modelMenu?.position" @toggle="syncModelMenu">
        <template v-if="modelMenu">
          <button type="button" :disabled="!actionModelReady" @click="runModelAction('test')">Test model</button>
          <button v-if="actionModelId !== undefined && !isDefault('builtin', actionModelId)" type="button"
            :disabled="!actionModelReady" @click="runModelAction('default')">Set as default</button>
          <button type="button" class="settings-delete" @click="runModelAction('delete')">Delete model</button>
        </template>
      </div>
      <footer class="settings-footer">
        <p v-if="feedback" class="settings-feedback" :class="`settings-feedback-${feedback.kind}`"
          :role="feedback.kind === 'error' ? 'alert' : 'status'" aria-atomic="true">{{ feedback.message }}</p>
        <div v-if="saveDraft" class="settings-savebar">
          <span>{{ saveDraft.fileUnknown ? 'File state unconfirmed' : isDirty(saveDraft) ? 'Unsaved changes' : 'No unsaved changes' }}</span>
          <button type="button" class="primary" :disabled="busy || !connected || saveDraft.stale" @click="save(saveDraft)">
            Save {{ saveDraft.section.id === 'llm' ? 'LLM' : saveDraft.section.name }}
          </button>
        </div>
      </footer>
  </dialog>
</template>

<style scoped>
.settings-dialog { --settings-nav-width: 210px; width: min(1060px, calc(100vw - 32px)); height: min(800px, calc(100dvh - 40px)); max-height: calc(100dvh - 40px); padding: 0; color: var(--text); background: var(--panel); border: 1px solid var(--border); border-radius: var(--radius); overflow: hidden; box-shadow: var(--shadow); }
.settings-dialog[open] { display: flex; flex-direction: column; }
.settings-dialog::backdrop { background: rgb(0 0 0 / 40%); }
.settings-header { display: flex; align-items: center; justify-content: space-between; gap: 20px; padding: 22px 26px; border-bottom: 1px solid var(--border); flex: none; }
.settings-header h2 { margin: 0 0 6px; font-size: 17px; }
.settings-header p { margin: 0; color: var(--muted); font-size: 12px; line-height: 1.5; }
.settings-header-actions { display: flex; align-items: flex-start; gap: 10px; flex: none; }
.settings-reload { display: grid; gap: 5px; text-align: center; }
.settings-reload small { color: var(--muted); font-size: 12px; }
.settings-layout { display: grid; grid-template-columns: var(--settings-nav-width) minmax(0, 1fr); min-height: 0; flex: 1; }
.settings-nav { padding: 20px 12px; border-right: 1px solid var(--border); background: var(--surface); overflow: auto; }
.settings-nav-heading { margin: 0 12px 12px; color: var(--muted); font-size: 12px; font-weight: 600; }
.settings-nav-list { display: grid; gap: 6px; }
.settings-nav-list button { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; width: 100%; padding: 12px; text-align: left; color: var(--text); }
.settings-nav-name { width: 100%; overflow-wrap: anywhere; font-weight: 600; }
.settings-nav-description { width: 100%; color: var(--muted); font-size: 12px; }
.settings-badge { padding: 2px 6px; border: 1px solid var(--border-strong); border-radius: 4px; color: var(--accent); background: var(--surface-soft); font-size: 12px; }
.settings-mobile-select { display: none; }
.settings-content { padding: 24px 28px; min-width: 0; overflow: auto; }
.settings-section h3 { margin: 0 0 20px; font-size: 17px; overflow-wrap: anywhere; }
.settings-section p { line-height: 1.6; }
.settings-back { display: inline-flex; align-items: center; gap: 8px; margin-bottom: 18px; }
.settings-description { margin: 0; color: var(--muted); font-size: 12px; }
.settings-list-heading { margin: 8px 0 0; font-size: 14px; font-weight: 600; }
.settings-list { display: grid; }
.settings-list-row { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 16px 0; border-bottom: 1px solid var(--border); }
.settings-list-copy { display: grid; gap: 6px; min-width: 0; overflow-wrap: anywhere; }
.settings-list-copy strong { font-size: 14px; font-weight: 600; }
.settings-list-copy > span { color: var(--muted); font-size: 12px; }
.settings-list-copy .settings-badge { margin-left: 6px; font-weight: normal; }
.settings-markers { display: flex; gap: 6px; flex-wrap: wrap; }
.settings-markers:empty { display: none; }
.settings-list-row > button { flex: none; }
.settings-actions, .settings-savebar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.settings-reset { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; color: var(--muted); }
.settings-actions { justify-content: flex-end; }
.settings-savebar { justify-content: space-between; }
.settings-default { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: end; gap: 12px; }
.settings-group { display: grid; gap: 16px; }
.settings-help { margin: 0; padding: 12px 14px; color: var(--muted); background: var(--surface-soft); border-radius: 6px; font-size: 12px; }
.settings-tabs { display: flex; flex-wrap: wrap; align-items: center; }
.settings-tabs > button { color: var(--muted); background: transparent; }
.settings-tabs > button:hover:not(:disabled), .settings-tabs > [aria-selected="true"] { color: var(--text); transform: none; }
.settings-tabs > button:focus-visible { outline-offset: -2px; }
.settings-tabs-primary { gap: 18px; border-bottom: 1px solid var(--border); }
.settings-tabs-primary > button { padding: 8px 2px; border-bottom: 2px solid transparent; border-radius: 0; }
.settings-tabs-primary > [aria-selected="true"] { border-bottom-color: var(--accent); }
.settings-tabs-files { gap: 4px; }
.settings-tabs-files > button { padding: 5px 8px; border-radius: 4px; font-size: 12px; }
.settings-tabs-files > [aria-selected="true"] { background: var(--surface-soft); }
.settings-tab-panel { display: grid; min-width: 0; gap: 14px; }
.settings-context { max-height: 360px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; padding: 12px; background: var(--surface-soft); font-size: 12px; }
fieldset { display: grid; gap: 14px; padding: 0; border: 0; min-width: 0; }
.settings-model-item { border-bottom: 1px solid var(--border); }
.settings-source-identity { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 210px), 1fr)); gap: 14px; }
.settings-model { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
.settings-model-actions, .settings-model-checks { display: flex; align-items: center; gap: 8px; }
.settings-model-actions { justify-content: flex-end; }
.settings-model-actions > button { flex: none; }
.settings-model-menu { position: fixed; inset: auto; margin: 0; overflow: auto; padding: 4px; color: var(--text); background: var(--panel); border: 1px solid var(--border-strong); border-radius: 6px; box-shadow: var(--shadow); }
.settings-model-menu:popover-open { display: grid; }
.settings-model-menu button { padding: 8px; border: 0; border-radius: 3px; text-align: left; font-size: 13px; color: inherit; background: transparent; }
.settings-model-menu button:hover:not(:disabled), .settings-model-menu button:focus-visible { background: var(--surface-soft); transform: none; }
.settings-model-menu .settings-delete { border-top: 1px solid var(--border); border-radius: 0 0 3px 3px; }
.settings-dialog button.settings-delete { color: var(--danger); }
.settings-model-advanced { padding: 12px; border: 1px solid var(--border); border-radius: 6px; container-type: inline-size; }
.settings-model-limits { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; margin-top: 10px; }
.settings-model-reasoning { margin-top: 12px; }
.settings-model-reasoning fieldset { gap: 4px; margin-top: 8px; }
.settings-model-reasoning legend { padding: 0; font-size: 12px; font-weight: 600; }
.settings-model-checks { flex-wrap: wrap; }
.settings-model-error { color: var(--danger); }
.settings-model-limits input[aria-invalid="true"] { border-color: var(--danger); }
.settings-model-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 12px; padding: 10px 0; border-bottom: 1px solid var(--border); font-size: 12px; }
.settings-model-item > .settings-model-row { grid-template-columns: minmax(0, 1fr) auto; border-bottom: 0; }
.settings-model-copy { display: grid; gap: 5px; min-width: 0; overflow-wrap: anywhere; }
.settings-model-title { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.settings-model-title strong { font-size: 14px; }
.settings-add { justify-self: start; }
.settings-actions span { overflow-wrap: anywhere; min-width: 0; }
.settings-footer { flex: none; padding: 12px 28px 12px calc(var(--settings-nav-width) + 28px); border-top: 1px solid var(--border); background: var(--panel); }
.settings-feedback { margin: 0; max-height: min(140px, 20dvh); overflow: auto; overflow-wrap: anywhere; white-space: pre-wrap; color: var(--muted); font-size: 12px; line-height: 1.5; }
.settings-feedback-success { color: var(--success); }
.settings-feedback-error { color: var(--danger); }
.settings-feedback-pending { color: var(--accent); }
.settings-feedback + .settings-savebar { margin-top: 10px; }
.settings-savebar > span { color: var(--muted); font-size: 12px; }
.settings-savebar > button { margin-left: auto; flex: none; }
.secondary { padding: 8px 11px; font-size: 14px; }
button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
fieldset:disabled { opacity: .6; }
.settings-content :deep(label) { min-width: 0; line-height: 1.5; }
input[type='checkbox'] { width: auto; align-self: start; }
.settings-checkbox { display: flex; flex-direction: row; align-items: flex-start; gap: 8px; cursor: pointer; }
.settings-checkbox > span { min-width: 0; overflow-wrap: anywhere; }
.settings-checkbox-copy { display: grid; gap: 4px; }
.settings-checkbox-copy small { color: var(--muted); font-size: 12px; }
.settings-checkbox input { width: auto; flex: none; align-self: start; margin: 3px 0 0; }
.settings-warning { border-left: 3px solid var(--accent); padding-left: 10px; }
pre { overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; }
textarea { width: 100%; font-family: var(--mono); }
summary { color: var(--muted); cursor: pointer; font-size: 12px; }
@media (max-width: 700px) {
  .settings-dialog { width: calc(100vw - 16px); height: calc(100dvh - 16px); max-height: calc(100dvh - 16px); }
  .settings-header { align-items: flex-start; flex-direction: column; gap: 14px; padding: 18px; }
  .settings-header-actions { width: 100%; justify-content: space-between; }
  .settings-layout { grid-template-columns: minmax(0, 1fr); grid-template-rows: auto minmax(0, 1fr); }
  .settings-nav { padding: 12px 18px; border-right: 0; border-bottom: 1px solid var(--border); }
  .settings-nav-heading, .settings-nav-list { display: none; }
  .settings-mobile-select { display: block; }
  .settings-content { padding: 20px 18px; }
  .settings-footer { padding: 12px 18px; }
  .settings-default, .settings-model { grid-template-columns: minmax(0, 1fr); }
  .settings-default button { justify-self: start; }
  .settings-model-row { grid-template-columns: minmax(0, 1fr); gap: 8px; }
}
@container (max-width: 485px) {
  .settings-model-limits { grid-template-columns: minmax(0, 1fr); }
}
</style>
