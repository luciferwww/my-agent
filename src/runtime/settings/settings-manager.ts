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
import {
  BUILTIN_PROVIDER_ID,
  builtinCatalogModelId,
  createBuiltinLlmProviderUnit,
  type LLMConfig,
} from '../../builtins/providers/builtin/index.js';
import { Logger } from '../../platform/logger/index.js';
import { resolveSandboxConfig, type SandboxConfig } from '../../builtins/tools/environment/index.js';
import type { RuntimeReloadResult } from '../composition/runtime-composition.js';
import type { RuntimeDeadlineBudget, RuntimeDeadlineDriver } from '../runtime-deadline.js';
import type { RuntimeSnapshotAccess } from '../composition/composition-coordinator.js';
import type { RuntimeShutdownReport } from '../types.js';
import { SHARED_AGENT_TOOLS_SECTION, DEFAULT_AGENT_SKILLS_SECTION } from '../policy/agent-policy-state.js';
import type { AgentPolicyState, AgentPolicyTarget } from '../policy/agent-policy-state.js';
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

type SectionTarget =
  | { readonly kind: 'llm' | 'memory' | 'sandbox' }
  | { readonly kind: 'extension'; readonly descriptor: ExtensionDescriptorV1 }
  | ((AgentPolicyTarget | { readonly kind: 'agent-execution' }) & { readonly policy: AgentPolicyState });

interface SettingsSection {
  readonly id: string;
  readonly target: SectionTarget;
  revision: string;
}

export class SettingsManager implements SettingsCapability {
  private document: AgentConfigDocument;
  private readonly baseline: AgentConfigDocument;
  // Insertion order is the client list order; reads and writes share the same targets.
  private readonly sections = new Map<string, SettingsSection>();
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
    const llm = this.addSection('llm', { kind: 'llm' });
    this.addSection('agents:memory', { kind: 'memory' });
    this.addSection('agents:sandbox', { kind: 'sandbox' });
    const policy = options.agentPolicies;
    if (policy) {
      this.addSection('agents:execution', { kind: 'agent-execution', policy });
      this.addSection(SHARED_AGENT_TOOLS_SECTION, { kind: 'agent-defaults', policy });
      this.addSection(DEFAULT_AGENT_SKILLS_SECTION, { kind: 'agent-skills', policy });
      for (const agentId of policy.namedAgentIds) {
        this.addSection(`agent:${agentId}`, { kind: 'agent', agentId, policy });
      }
    }
    for (const { descriptor } of options.extensionMetadata?.discovery.candidates ?? []) {
      this.addSection(`extension:${descriptor.id}`, { kind: 'extension', descriptor });
    }
    this.modelTests = new ModelTestRunner({
      getSavedState: () => ({
        document: this.document, revision: llm.revision, fileStateUnknown: this.fileStateUnknown,
      }),
      environment: this.environment,
      snapshotAccess: options.snapshotAccess,
      createBuiltinProviderUnit: options.createBuiltinProviderUnit,
      deadlineDriver: options.deadlineDriver,
    });
  }

  private addSection(id: string, target: SectionTarget): SettingsSection {
    const section = { id, target, revision: randomUUID() };
    this.sections.set(id, section);
    return section;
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
      // Do not show a saved candidate as settled while application or rollback is in progress.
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
          sections: [...this.sections.values()].map((section) => this.sectionView(section, modelCatalog)),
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
    onlyKeys(input, ['sectionId', 'expectedRevision', 'settings', 'credentials', 'sourceIdRenames', 'builtinModelFields']);
    const id = input['sectionId'];
    const section = typeof id === 'string' ? this.sections.get(id) : undefined;
    if (!section) throw new ConfigEditError('/sectionId', 'Unknown Settings section.');
    if (typeof input['expectedRevision'] !== 'string') throw new ConfigEditError('/expectedRevision');
    // The revision detects stale client edits, not changes made directly to the file.
    if (input['expectedRevision'] !== section.revision) {
      return settingsFailure(request, 'revision_conflict', 'Reload and re-edit this section before saving.');
    }
    const { target } = section;
    const { settings, credentials, sourceIdRenames, builtinModelFields } = input;
    if (target.kind !== 'llm' && target.kind !== 'extension' && credentials !== undefined) throw new ConfigEditError('/credentials');
    if (target.kind !== 'llm' && sourceIdRenames !== undefined) throw new ConfigEditError('/sourceIdRenames');
    if (target.kind !== 'llm' && builtinModelFields !== undefined) throw new ConfigEditError('/builtinModelFields');

    let edit: ConfigSectionEdit;
    let publishAgentPolicy: (() => void) | undefined;
    if ('policy' in target) {
      const { policy, ...agentTarget } = target;
      edit = { ...agentTarget, settings };
      // Prepare now, but do not change the live Agent policy until the file write succeeds.
      publishAgentPolicy = policy.prepare(edit);
    } else if (target.kind === 'llm') {
      edit = { kind: 'llm', settings, credentials, sourceIdRenames, builtinModelFields };
    } else if (target.kind === 'extension') {
      const { descriptor } = target;
      edit = { kind: 'extension', extensionId: descriptor.id, schema: descriptor.configSchema, settings, credentials };
    } else {
      edit = { kind: target.kind, settings };
    }
    const previousApplicationState = this.applicationState;
    const catalog = await this.options.getModelCatalog();
    const committed = await (this.options.saveSection ?? saveAgentConfigSection)(
      this.options.agentHome, edit, (candidate) => {
        if (this.closing) throw new SettingsClosingError();
        if (target.kind === 'llm') this.validateReference(candidate, catalog);
        this.active = { requestId: request.requestId, phase: 'settings-writing' };
      },
    );
    publishAgentPolicy?.();
    this.document = committed.document;
    this.fileStateUnknown = false;
    section.revision = randomUUID();
    // Sandbox and LLM may already be live if publication is uncertain, so keep the saved file.
    if (target.kind === 'sandbox') {
      const configuration = resolveSandboxConfig(committed.document.agents?.sandbox);
      this.sandboxApplicationState = 'not_applied';
      if (this.closing) {
        return this.rollbackSandbox(request, section, committed.previous, 'runtime_closing');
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
          section: this.sectionView(section), fileState: 'saved', rollback: 'not_attempted', applicationState: 'unknown',
        });
      }
      if (application.outcome === 'already-equal') {
        this.sandboxApplicationState = 'current';
        return success(request, { section: this.sectionView(section), applicationOutcome: 'already-equal' });
      }
      if (application.outcome === 'applied') {
        this.sandboxApplicationState = 'current';
        return success(request, {
          section: this.sectionView(section), applicationOutcome: 'applied', warnings: application.warnings,
        });
      }
      log.error('Sandbox candidate failed before publication', { code: errorCode(application.error) });
      return this.rollbackSandbox(request, section, committed.previous, errorCode(application.error));
    }
    if (target.kind !== 'llm') return success(request, {
      section: this.sectionView(section, catalog),
      ...('policy' in target ? {
        agentSections: [...this.sections.values()]
          .filter(section => 'policy' in section.target).map(section => this.sectionView(section, catalog)),
        agentDiagnostics: target.policy.diagnostics(),
      } : {}),
    });
    this.applicationState = 'not_applied';
    let configuration: LLMConfig;
    try {
      configuration = validateLlmConfiguration(committed.document.llm, this.environment);
    } catch (error) {
      log.error('Saved LLM configuration could not be materialized', { code: errorCode(error) });
      return this.rollback(request, section, committed.previous, previousApplicationState, 'materialization_failed');
    }
    if (this.closing) {
      return this.rollback(request, section, committed.previous, previousApplicationState, 'runtime_closing');
    }
    this.active = { requestId: request.requestId, phase: 'settings-applying' };
    let application: RuntimeReloadResult;
    try {
      application = await this.options.applyLlmConfiguration(configuration);
    } catch (error) {
      this.applicationState = 'unknown';
      log.error('LLM application threw without a confirmed publication outcome; file rollback was not attempted', { code: errorCode(error) });
      return settingsFailure(request, 'application_state_unknown', 'Configuration was saved, but Runtime publication could not be confirmed. No rollback was attempted.', {
        section: this.sectionView(section), fileState: 'saved', rollback: 'not_attempted',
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
          section: this.sectionView(section), fileState: 'saved', applicationState: 'current',
        });
      }
      return success(request, {
        section: this.sectionView(section), modelCatalog,
        warnings: application.warnings.map(({ code, unitId }) => ({
          code, ...(unitId === undefined ? {} : { unitId }),
        })),
      });
    }
    log.error('LLM application failed before publication', { outcome: application.outcome });
    return this.rollback(request, section, committed.previous, previousApplicationState, application.outcome);
  }

  private async rollback(
    request: SettingsActionRequest,
    section: SettingsSection,
    previous: Awaited<ReturnType<typeof saveAgentConfigSection>>['previous'],
    previousApplicationState: SettingsApplicationState,
    applicationFailure: string,
  ): Promise<SettingsActionResult> {
    if (this.budget && this.budget.remaining() <= 0) {
      log.error('LLM rollback could not start before the shared shutdown deadline', { applicationFailure });
      return settingsFailure(request, 'rollback_deadline_exhausted', 'Configuration was saved but not applied; the shutdown deadline prevented rollback.', {
        section: this.sectionView(section), fileState: 'saved', rollback: 'not_started', applicationFailure,
      });
    }

    this.active = { requestId: request.requestId, phase: 'settings-rollback' };
    try {
      this.document = await (this.options.restoreSection ?? restoreAgentConfigSection)(this.options.agentHome, previous);
      this.fileStateUnknown = false;
      this.applicationState = previousApplicationState;
      section.revision = randomUUID();
    } catch (error) {
      this.fileStateUnknown = true;
      log.error('LLM file rollback failed after application failed', { applicationFailure, rollbackFailure: errorCode(error) });
      return settingsFailure(request, 'rollback_failed', 'Runtime application failed and restoring the saved file also failed. The file state is unknown; later updates remain allowed.', {
        sectionId: section.id, revision: section.revision,
        fileState: 'unknown', rollback: 'failed', applicationFailure, rollbackFailure: 'file_restore_failed',
      });
    }
    let modelCatalog: ModelCatalogSnapshot;
    try {
      modelCatalog = await this.modelCatalog();
    } catch (error) {
      log.error('LLM rollback completed but catalog query failed', { code: errorCode(error) });
      return settingsFailure(request, 'catalog_failed', 'Runtime application failed and the saved file was restored, but querying models failed.', {
        section: this.sectionView(section), fileState: 'restored', rollback: 'completed', applicationFailure,
      });
    }
    return settingsFailure(request, 'application_failed_rolled_back', 'Runtime application failed; the saved LLM section was restored.', {
      section: this.sectionView(section), modelCatalog,
      fileState: 'restored', rollback: 'completed', applicationFailure,
    });
  }

  private async rollbackSandbox(
    request: SettingsActionRequest,
    section: SettingsSection,
    previous: Awaited<ReturnType<typeof saveAgentConfigSection>>['previous'],
    applicationFailure: string,
  ): Promise<SettingsActionResult> {
    if (this.budget && this.budget.remaining() <= 0) {
      log.error('Sandbox rollback could not start before the shared shutdown deadline', { applicationFailure });
      return settingsFailure(request, 'rollback_deadline_exhausted', 'Configuration was saved but not applied; the shutdown deadline prevented rollback.', {
        section: this.sectionView(section), applicationOutcome: 'failed',
        fileState: 'saved', rollback: 'not_started', applicationFailure,
      });
    }
    this.active = { requestId: request.requestId, phase: 'settings-rollback' };
    try {
      this.document = await (this.options.restoreSection ?? restoreAgentConfigSection)(this.options.agentHome, previous);
      this.fileStateUnknown = false;
      this.sandboxApplicationState = 'current';
      section.revision = randomUUID();
    } catch (error) {
      this.fileStateUnknown = true;
      log.error('Sandbox file rollback failed after candidate preparation failed', {
        applicationFailure, rollbackFailure: errorCode(error),
      });
      return settingsFailure(request, 'rollback_failed', 'Runtime application failed and restoring the saved file also failed. The file state is unknown; later updates remain allowed.', {
        sectionId: section.id, revision: section.revision,
        applicationOutcome: 'failed', fileState: 'unknown', rollback: 'failed',
        applicationFailure, rollbackFailure: 'file_restore_failed',
      });
    }
    return settingsFailure(request, 'application_failed_rolled_back', 'Runtime application failed; the saved Sandbox section was restored.', {
      section: this.sectionView(section), applicationOutcome: 'failed',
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
          : unitId !== undefined && this.sections.get(`extension:${unitId}`)?.target.kind === 'extension'
            ? `extension:${unitId}` : undefined;
        return { ...provider, ...(configurationSectionId === undefined ? {} : { configurationSectionId }) };
      }),
    };
  }

  private sectionView({ id, revision, target }: SettingsSection, catalog?: ModelCatalogSnapshot): Record<string, unknown> {
    switch (target.kind) {
      case 'sandbox':
        return buildSandboxSectionView({
          revision, document: this.document,
          appliedConfig: this.options.getAppliedSandboxConfig?.() ?? this.startupSandboxConfig,
          applicationState: this.sandboxApplicationState,
        });
      case 'memory':
        return buildMemorySectionView({
          revision, document: this.document, startupEnabled: this.options.startupMemoryEnabled,
        });
      case 'agent-execution':
        return buildExecutionSectionView({
          revision, document: this.document, applied: target.policy.capture().agents,
        });
      case 'agent':
      case 'agent-defaults':
      case 'agent-skills': {
        const view = target.policy.section(id, target, this.document);
        const model = 'model' in view ? view.model : undefined;
        return {
          ...view, revision, form: { credentials: {} },
          ...(typeof model !== 'object' ? {} : {
            modelAvailable: catalog?.providers
              .some(provider => provider.providerId === model.providerId
                && provider.models.some(candidate => candidate.modelId === model.modelId)),
          }),
        };
      }
      case 'llm':
        return buildLlmSectionView({ id, revision, llm: this.document.llm, applicationStatus: this.applicationState });
      case 'extension': {
        const { descriptor } = target;
        return buildExtensionSectionView({
          id, revision, descriptor,
          entry: this.document.extensions?.entries?.[descriptor.id],
          baseline: this.baseline.extensions?.entries?.[descriptor.id],
          diagnostics: this.options.extensionMetadata?.diagnostics ?? [],
        });
      }
    }
  }
}
