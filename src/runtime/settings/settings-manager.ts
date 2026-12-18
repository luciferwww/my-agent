import { randomUUID } from 'node:crypto';
import type { ModelCatalogSnapshot } from '../../core/channel/index.js';
import type { SettingsActionRequest, SettingsActionResult, SettingsCapability } from '../../core/settings/index.js';
import {
  ConfigEditError, validateLlmConfiguration,
  saveAgentConfigSection, restoreAgentConfigSection,
  type ConfigSectionEdit,
} from '../../platform/config/index.js';
import type { AgentConfigDocument } from '../../platform/config/types.js';
import type { ExtensionAcquisitionResult, ExtensionDescriptorV1 } from '../../extension/acquisition/types.js';
import { BUILTIN_PROVIDER_ID, createBuiltinLlmProviderUnit, type LLMConfig } from '../../builtins/providers/builtin/index.js';
import { builtinCatalogModelId } from '../../builtins/providers/builtin/config.js';
import { Logger } from '../../platform/logger/index.js';
import { resolveSandboxConfig, type SandboxConfig } from '../../builtins/tools/environment/index.js';
import type { RuntimeReloadResult } from '../composition/runtime-composition.js';
import type { RuntimeDeadlineBudget, RuntimeDeadlineDriver } from '../runtime-deadline.js';
import type { RuntimeSnapshotAccess } from '../composition/composition-coordinator.js';
import type { RuntimeShutdownReport } from '../types.js';
import { SHARED_AGENT_TOOLS_SECTION, DEFAULT_AGENT_SKILLS_SECTION, type AgentPolicyState } from '../policy/agent-policy-state.js';
import { discoverSkills, SkillLibraryError } from '../../core/skills/index.js';
import { ModelTestRunner } from './model-test.js';
import {
  buildSandboxSectionView, buildExecutionSectionView, buildMemorySectionView, buildLlmSectionView, buildExtensionSectionView, type SettingsApplicationState,
} from './section-views.js';
import {
  SettingsClosingError,
  closingFailure, errorCode, failure, object, onlyKeys, settingsFailure, success,
} from './helpers.js';

const log = Logger.get('SettingsManager');

interface SettingsManagerOptions {
  readonly agentHome: string;
  readonly document: AgentConfigDocument;
  readonly startupMemoryEnabled: boolean;
  readonly startupSandboxConfig?: SandboxConfig;
  readonly getAppliedSandboxConfig?: () => SandboxConfig;
  readonly agentPolicies?: AgentPolicyState;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly extensionMetadata?: Readonly<Pick<ExtensionAcquisitionResult, 'discovery' | 'diagnostics'>>;
  readonly getModelCatalog: () => Promise<ModelCatalogSnapshot>;
  readonly getProviderUnitId?: (providerId: string) => string | undefined;
  readonly applyLlmConfiguration: (configuration: LLMConfig) => Promise<RuntimeReloadResult>;
  readonly applySandboxConfiguration: (configuration: SandboxConfig) => Promise<
    | { readonly outcome: 'applied'; readonly warnings: readonly { readonly code: string; readonly message: string }[] }
    | { readonly outcome: 'failed'; readonly error: unknown }
    | { readonly outcome: 'already-equal' }
  >;
  readonly snapshotAccess?: RuntimeSnapshotAccess;
  readonly createBuiltinProviderUnit?: typeof createBuiltinLlmProviderUnit;
  readonly deadlineDriver?: RuntimeDeadlineDriver;
  readonly saveSection?: typeof saveAgentConfigSection;
  readonly restoreSection?: typeof restoreAgentConfigSection;
}

interface QueuedUpdate {
  request: SettingsActionRequest | undefined;
  readonly resolve: (result: SettingsActionResult) => void;
}

export class SettingsManager implements SettingsCapability {
  private document: AgentConfigDocument;
  private readonly baseline: AgentConfigDocument;
  private readonly descriptors = new Map<string, ExtensionDescriptorV1>();
  private readonly revisions = new Map<string, string>();
  private readonly queued = new Set<QueuedUpdate>();
  private tail: Promise<void> = Promise.resolve();
  private closing = false;
  private budget?: RuntimeDeadlineBudget;
  private active?: { requestId: string; phase: string };
  private fileStateUnknown = false;
  private applicationState: SettingsApplicationState = 'current';
  private sandboxApplicationState: SettingsApplicationState = 'current';
  private readonly environment: Readonly<Record<string, string | undefined>>;
  private readonly modelTests: ModelTestRunner;
  private readonly startupSandboxConfig: SandboxConfig;

  constructor(private readonly options: SettingsManagerOptions) {
    this.document = structuredClone(options.document);
    this.baseline = structuredClone(options.document);
    this.startupSandboxConfig = resolveSandboxConfig(options.startupSandboxConfig ?? options.document.agents?.sandbox);
    this.environment = Object.freeze({ ...options.environment });
    this.modelTests = new ModelTestRunner({
      getSavedState: () => ({
        document: this.document, revision: this.revisions.get('llm'), fileStateUnknown: this.fileStateUnknown,
      }),
      environment: this.environment,
      snapshotAccess: options.snapshotAccess,
      createBuiltinProviderUnit: options.createBuiltinProviderUnit,
      deadlineDriver: options.deadlineDriver,
    });
    this.revisions.set('llm', randomUUID());
    this.revisions.set('agents:memory', randomUUID());
    this.revisions.set('agents:sandbox', randomUUID());
    for (const id of options.agentPolicies?.sectionIds ?? []) this.revisions.set(id, randomUUID());
    for (const candidate of options.extensionMetadata?.discovery.candidates ?? []) {
      this.descriptors.set(`extension:${candidate.descriptor.id}`, candidate.descriptor);
      this.revisions.set(`extension:${candidate.descriptor.id}`, randomUUID());
    }
  }

  async execute(request: SettingsActionRequest): Promise<SettingsActionResult> {
    if (request.action === 'skills_catalog') {
      if (this.closing) return closingFailure(request);
      try {
        onlyKeys(object(request.input, '/input'), []);
        return await this.readSkillCatalog(request);
      } catch (error) {
        return failure(request, error);
      }
    }
    if (request.action === 'load') {
      await this.tail;
      try {
        const input = object(request.input, '/input');
        onlyKeys(input, []);
        if (this.fileStateUnknown) {
          return settingsFailure(request, 'file_state_unknown', 'The saved file state could not be confirmed after rollback failed.');
        }
        const catalog = await this.readSkillCatalog(request);
        const modelCatalog = await this.modelCatalog();
        return success(request, {
          sections: [...this.revisions.keys()].map((id) => this.section(id, modelCatalog)),
          modelCatalog,
          toolCatalog: (this.options.snapshotAccess?.currentSnapshot().tools.definitions ?? [])
            .map(tool => ({ name: tool.name, description: tool.description })),
          diagnostics: this.options.extensionMetadata?.diagnostics ?? [],
          agentDiagnostics: this.options.agentPolicies?.diagnostics() ?? [],
          ...(catalog.ok ? { skillCatalog: catalog.output } : { skillCatalogError: catalog.error }),
        });
      } catch (error) {
        return failure(request, error);
      }
    }
    if (request.action === 'test_llm_model') return this.modelTests.execute(request);
    if (request.action !== 'update') {
      return settingsFailure(request, 'unsupported_action', 'This Settings action is not available.');
    }
    if (this.closing) return closingFailure(request);
    let admitted: SettingsActionRequest;
    try {
      admitted = { ...request, input: structuredClone(request.input) };
    } catch (error) {
      return failure(request, error);
    }
    return new Promise<SettingsActionResult>((resolve) => {
      const job: QueuedUpdate = { request: admitted, resolve };
      this.queued.add(job);
      this.tail = this.tail.then(() => this.runQueued(job));
    });
  }

  beginShutdown(budget: RuntimeDeadlineBudget): void {
    if (this.closing) return;
    this.closing = true;
    this.budget = budget;
    for (const job of this.queued) {
      if (job.request) job.resolve(closingFailure(job.request));
      job.request = undefined;
    }
    this.queued.clear();
    this.modelTests.beginShutdown();
  }

  async shutdown(budget: RuntimeDeadlineBudget): Promise<Pick<RuntimeShutdownReport, 'failed' | 'residuals'>> {
    this.beginShutdown(budget);
    const testConvergence = this.modelTests.shutdown(budget);
    const failed: RuntimeShutdownReport['failed'][number][] = [];
    const residuals: RuntimeShutdownReport['residuals'][number][] = [];
    if (this.active) {
      const convergence = await budget.raceRemaining(this.tail);
      if (convergence.outcome !== 'completed') {
        if (this.active) {
          log.error('Settings update did not converge before shutdown', { phase: this.active.phase });
          residuals.push({
            owner: 'resource', phase: this.active.phase, requestId: this.active.requestId,
            message: 'Settings file/application work did not converge; file I/O is not assumed cancelled.',
          });
        }
      }
    }
    const tests = await testConvergence;
    failed.push(...tests.failed);
    residuals.push(...tests.residuals);
    if (!this.active && (
      this.applicationState !== 'current'
      || this.sandboxApplicationState !== 'current'
      || this.fileStateUnknown
    )) {
      failed.push({
        resource: 'settings',
        message: 'Saved configuration and Runtime application are not confirmed consistent.',
      });
    }
    return { failed, residuals };
  }

  private async readSkillCatalog(request: SettingsActionRequest): Promise<SettingsActionResult> {
    try {
      return success(request, await discoverSkills(this.options.agentHome));
    } catch (error) {
      return error instanceof SkillLibraryError
        ? settingsFailure(request, 'skills_catalog_failed', error.message)
        : failure(request, error);
    }
  }

  private async runQueued(job: QueuedUpdate): Promise<void> {
    this.queued.delete(job);
    const request = job.request;
    job.request = undefined;
    if (!request) return;
    this.active = { requestId: request.requestId, phase: 'settings-preparing' };
    try {
      job.resolve(this.closing ? closingFailure(request) : await this.update(request));
    } catch (error) {
      job.resolve(failure(request, error));
    } finally {
      this.active = undefined;
    }
  }

  private async update(request: SettingsActionRequest): Promise<SettingsActionResult> {
    const input = object(request.input, '/input');
    onlyKeys(input, ['sectionId', 'expectedRevision', 'settings', 'credentials', 'sourceIdRenames']);
    const id = input['sectionId'];
    if (typeof id !== 'string' || !this.revisions.has(id)) throw new ConfigEditError('/sectionId', 'Unknown Settings section.');
    if (typeof input['expectedRevision'] !== 'string') throw new ConfigEditError('/expectedRevision');
    if (input['expectedRevision'] !== this.revisions.get(id)) {
      return settingsFailure(request, 'revision_conflict', 'Reload and re-edit this section before saving.');
    }
    const descriptor = this.descriptors.get(id);
    const agentSection = id === SHARED_AGENT_TOOLS_SECTION || id === DEFAULT_AGENT_SKILLS_SECTION || id.startsWith('agent:');
    const executionSection = id === 'agents:execution';
    const memorySection = id === 'agents:memory';
    const sandboxSection = id === 'agents:sandbox';
    if ((agentSection || executionSection || memorySection || sandboxSection) && input['credentials'] !== undefined) throw new ConfigEditError('/credentials');
    if (id !== 'llm' && input['sourceIdRenames'] !== undefined) throw new ConfigEditError('/sourceIdRenames');
    const edit: ConfigSectionEdit = sandboxSection
      ? { kind: 'sandbox', settings: input['settings'] }
      : memorySection
      ? { kind: 'memory', settings: input['settings'] }
      : executionSection
      ? { kind: 'agent-execution', settings: input['settings'] }
      : agentSection
      ? id === DEFAULT_AGENT_SKILLS_SECTION
        ? { kind: 'agent-skills', settings: input['settings'] }
      : id === SHARED_AGENT_TOOLS_SECTION
        ? { kind: 'agent-defaults', settings: input['settings'] }
        : { kind: 'agent', agentId: id.slice('agent:'.length), settings: input['settings'] }
      : descriptor
      ? { kind: 'extension', extensionId: descriptor.id, schema: descriptor.configSchema, settings: input['settings'], credentials: input['credentials'] }
      : {
          kind: 'llm', settings: input['settings'], credentials: input['credentials'],
          sourceIdRenames: input['sourceIdRenames'],
        };
    const publishAgentPolicy = edit.kind === 'agent' || edit.kind === 'agent-defaults' || edit.kind === 'agent-skills' || edit.kind === 'agent-execution'
      ? this.options.agentPolicies!.prepare(edit) : undefined;
    const previousApplicationState = this.applicationState;
    const catalog = await this.options.getModelCatalog();
    const committed = await (this.options.saveSection ?? saveAgentConfigSection)(
      this.options.agentHome, edit, (candidate) => {
        if (this.closing) throw new SettingsClosingError();
        if (id === 'llm') this.validateReference(candidate, catalog);
        this.active = { requestId: request.requestId, phase: 'settings-writing' };
      },
    );
    publishAgentPolicy?.();
    this.document = committed.document;
    this.fileStateUnknown = false;
    this.revisions.set(id, randomUUID());
    if (sandboxSection) {
      const configuration = resolveSandboxConfig(committed.document.agents?.sandbox);
      this.sandboxApplicationState = 'not_applied';
      if (this.closing) {
        return this.rollbackSandbox(request, committed.previous, 'runtime_closing');
      }
      this.active = { requestId: request.requestId, phase: 'settings-applying' };
      let application: Awaited<ReturnType<SettingsManagerOptions['applySandboxConfiguration']>>;
      try {
        application = await this.options.applySandboxConfiguration(configuration);
      } catch (error) {
        this.sandboxApplicationState = 'unknown';
        log.error('Sandbox publication threw without a confirmed outcome; file rollback was not attempted', {
          code: errorCode(error),
        });
        return settingsFailure(request, 'application_state_unknown', 'Configuration was saved, but Runtime publication could not be confirmed. No rollback was attempted.', {
          section: this.section(id), fileState: 'saved', rollback: 'not_attempted', applicationState: 'unknown',
        });
      }
      if (application.outcome === 'already-equal') {
        this.sandboxApplicationState = 'current';
        return success(request, { section: this.section(id), applicationOutcome: 'already-equal' });
      }
      if (application.outcome === 'applied') {
        this.sandboxApplicationState = 'current';
        return success(request, {
          section: this.section(id), applicationOutcome: 'applied', warnings: application.warnings,
        });
      }
      log.error('Sandbox candidate failed before publication', { code: errorCode(application.error) });
      return this.rollbackSandbox(request, committed.previous, errorCode(application.error));
    }
    if (id !== 'llm') return success(request, {
      section: this.section(id, catalog),
      ...(agentSection || executionSection ? {
        agentSections: this.options.agentPolicies!.sectionIds.map(sectionId => this.section(sectionId, catalog)),
        agentDiagnostics: this.options.agentPolicies!.diagnostics(),
      } : {}),
    });
    this.applicationState = 'not_applied';
    let configuration: LLMConfig;
    try {
      configuration = validateLlmConfiguration(committed.document.llm, this.environment);
    } catch (error) {
      log.error('Saved LLM configuration could not be materialized', { code: errorCode(error) });
      return this.rollback(request, committed.previous, previousApplicationState, 'materialization_failed');
    }
    if (this.closing) {
      return this.rollback(request, committed.previous, previousApplicationState, 'runtime_closing');
    }
    this.active = { requestId: request.requestId, phase: 'settings-applying' };
    let application: RuntimeReloadResult;
    try {
      application = await this.options.applyLlmConfiguration(configuration);
    } catch (error) {
      this.applicationState = 'unknown';
      log.error('LLM application threw without a confirmed publication outcome; file rollback was not attempted', { code: errorCode(error) });
      return settingsFailure(request, 'application_state_unknown', 'Configuration was saved, but Runtime publication could not be confirmed. No rollback was attempted.', {
        section: this.section(id), fileState: 'saved', rollback: 'not_attempted',
      });
    }
    if (application.outcome === 'published' || application.outcome === 'no-op') {
      this.applicationState = 'current';
      let modelCatalog: ModelCatalogSnapshot;
      try {
        modelCatalog = await this.modelCatalog();
      } catch (error) {
        log.error('LLM configuration applied but catalog query failed', { code: errorCode(error) });
        return settingsFailure(request, 'catalog_failed', 'Configuration was saved and applied, but querying models failed.', {
          section: this.section(id), fileState: 'saved', applicationState: 'current',
        });
      }
      return success(request, {
        section: this.section(id), modelCatalog,
        warnings: application.warnings.map(({ code, unitId }) => ({
          code, ...(unitId === undefined ? {} : { unitId }),
        })),
      });
    }
    log.error('LLM application failed before publication', { outcome: application.outcome });
    return this.rollback(request, committed.previous, previousApplicationState, application.outcome);
  }

  private async rollback(
    request: SettingsActionRequest,
    previous: Awaited<ReturnType<typeof saveAgentConfigSection>>['previous'],
    previousApplicationState: SettingsApplicationState,
    applicationFailure: string,
  ): Promise<SettingsActionResult> {
    if (this.budget && this.budget.remaining() <= 0) {
      log.error('LLM rollback could not start before the shared shutdown deadline', { applicationFailure });
      return settingsFailure(request, 'rollback_deadline_exhausted', 'Configuration was saved but not applied; the shutdown deadline prevented rollback.', {
        section: this.section('llm'), fileState: 'saved', rollback: 'not_started', applicationFailure,
      });
    }

    this.active = { requestId: request.requestId, phase: 'settings-rollback' };
    try {
      this.document = await (this.options.restoreSection ?? restoreAgentConfigSection)(this.options.agentHome, previous);
      this.fileStateUnknown = false;
      this.applicationState = previousApplicationState;
      this.revisions.set('llm', randomUUID());
    } catch (error) {
      this.fileStateUnknown = true;
      log.error('LLM file rollback failed after application failed', { applicationFailure, rollbackFailure: errorCode(error) });
      return settingsFailure(request, 'rollback_failed', 'Runtime application failed and restoring the saved file also failed. The file state is unknown; later updates remain allowed.', {
        sectionId: 'llm', revision: this.revisions.get('llm'),
        fileState: 'unknown', rollback: 'failed', applicationFailure, rollbackFailure: 'file_restore_failed',
      });
    }
    let modelCatalog: ModelCatalogSnapshot;
    try {
      modelCatalog = await this.modelCatalog();
    } catch (error) {
      log.error('LLM rollback completed but catalog query failed', { code: errorCode(error) });
      return settingsFailure(request, 'catalog_failed', 'Runtime application failed and the saved file was restored, but querying models failed.', {
        section: this.section('llm'), fileState: 'restored', rollback: 'completed', applicationFailure,
      });
    }
    return settingsFailure(request, 'application_failed_rolled_back', 'Runtime application failed; the saved LLM section was restored.', {
      section: this.section('llm'), modelCatalog,
      fileState: 'restored', rollback: 'completed', applicationFailure,
    });
  }

  private async rollbackSandbox(
    request: SettingsActionRequest,
    previous: Awaited<ReturnType<typeof saveAgentConfigSection>>['previous'],
    applicationFailure: string,
  ): Promise<SettingsActionResult> {
    if (this.budget && this.budget.remaining() <= 0) {
      log.error('Sandbox rollback could not start before the shared shutdown deadline', { applicationFailure });
      return settingsFailure(request, 'rollback_deadline_exhausted', 'Configuration was saved but not applied; the shutdown deadline prevented rollback.', {
        section: this.section('agents:sandbox'), applicationOutcome: 'failed',
        fileState: 'saved', rollback: 'not_started', applicationFailure,
      });
    }
    this.active = { requestId: request.requestId, phase: 'settings-rollback' };
    try {
      this.document = await (this.options.restoreSection ?? restoreAgentConfigSection)(this.options.agentHome, previous);
      this.fileStateUnknown = false;
      this.sandboxApplicationState = 'current';
      this.revisions.set('agents:sandbox', randomUUID());
    } catch (error) {
      this.fileStateUnknown = true;
      log.error('Sandbox file rollback failed after candidate preparation failed', {
        applicationFailure, rollbackFailure: errorCode(error),
      });
      return settingsFailure(request, 'rollback_failed', 'Runtime application failed and restoring the saved file also failed. The file state is unknown; later updates remain allowed.', {
        sectionId: 'agents:sandbox', revision: this.revisions.get('agents:sandbox'),
        applicationOutcome: 'failed', fileState: 'unknown', rollback: 'failed',
        applicationFailure, rollbackFailure: 'file_restore_failed',
      });
    }
    return settingsFailure(request, 'application_failed_rolled_back', 'Runtime application failed; the saved Sandbox section was restored.', {
      section: this.section('agents:sandbox'), applicationOutcome: 'failed',
      fileState: 'restored', rollback: 'completed', applicationFailure,
    });
  }

  private validateReference(document: AgentConfigDocument, catalog: ModelCatalogSnapshot): void {
    const configuration = validateLlmConfiguration(document.llm);
    const reference = configuration.defaultModel;
    if (!reference) return;
    const models = reference.providerId === BUILTIN_PROVIDER_ID
      ? configuration.builtin?.sources.flatMap((source) => source.models.map((model) => ({
          modelId: builtinCatalogModelId(source.id, model.modelId),
        })))
      : catalog.providers.find((provider) => provider.providerId === reference.providerId)?.models;
    if (!models?.some((model) => model.modelId === reference.modelId)) {
      throw new ConfigEditError('/settings/defaultModel', 'The selected default model is not in the candidate Built-in or current Runtime model catalog.');
    }
  }

  private async modelCatalog() {
    const catalog = await this.options.getModelCatalog();
    return {
      ...catalog,
      providers: catalog.providers.map((provider) => {
        const unitId = this.options.getProviderUnitId?.(provider.providerId);
        const configurationSectionId = provider.providerId === BUILTIN_PROVIDER_ID
          ? 'llm'
          : unitId !== undefined && this.descriptors.has(`extension:${unitId}`)
            ? `extension:${unitId}` : undefined;
        return { ...provider, ...(configurationSectionId === undefined ? {} : { configurationSectionId }) };
      }),
    };
  }

  private section(id: string, catalog?: ModelCatalogSnapshot) {
    if (id === 'agents:sandbox') {
      return buildSandboxSectionView({
        revision: this.revisions.get(id), document: this.document,
        appliedConfig: this.options.getAppliedSandboxConfig?.() ?? this.startupSandboxConfig,
        applicationState: this.sandboxApplicationState,
      });
    }
    if (id === 'agents:memory') {
      return buildMemorySectionView({
        revision: this.revisions.get(id), document: this.document,
        startupEnabled: this.options.startupMemoryEnabled,
      });
    }
    if (id === 'agents:execution' && this.options.agentPolicies) {
      return buildExecutionSectionView({
        revision: this.revisions.get(id), document: this.document,
        applied: this.options.agentPolicies.capture().agents,
      });
    }
    if (id === SHARED_AGENT_TOOLS_SECTION || id === DEFAULT_AGENT_SKILLS_SECTION || id.startsWith('agent:')) {
      const section = this.options.agentPolicies!.section(id, this.document);
      const model = 'model' in section ? section.model : undefined;
      return {
        ...section,
        revision: this.revisions.get(id),
        form: { credentials: {} },
        ...(typeof model !== 'object' ? {} : {
          modelAvailable: catalog?.providers
            .some(provider => provider.providerId === model.providerId
              && provider.models.some(candidate => candidate.modelId === model.modelId)),
        }),
      };
    }
    const descriptor = this.descriptors.get(id);
    if (!descriptor) {
      return buildLlmSectionView({
        id, revision: this.revisions.get(id), llm: this.document.llm,
        applicationStatus: this.applicationState,
      });
    }
    return buildExtensionSectionView({
      id, revision: this.revisions.get(id), descriptor,
      entry: this.document.extensions?.entries?.[descriptor.id],
      baseline: this.baseline.extensions?.entries?.[descriptor.id],
      diagnostics: this.options.extensionMetadata?.diagnostics ?? [],
    });
  }
}
