import type {
  SystemPromptBuildParams,
  ContextFile,
} from './types.js';
import { renderAvailableSubagentsSection } from '../subagent/available-subagents.js';

/**
 * Build the system prompt.
 *
 * Sections render in this fixed order:
 *  1. agent-identity       - fixed identity                  [full only]
 *  3. behavior-rules       - behavior and Tool guidance      [full only]
 *  4. memory-instructions  - memory Tool guidance            [full only, with memory Tools]
 *  4a. tool-calling         - shared Tool call envelope       [full + minimal, with Tools]
 *  5. project-context      - injected Context files          [full + minimal, with files]
 *  6. environment          - Runtime environment facts      [full + minimal]
 *  7. available-subagents  - Agents available to task        [full only]
 *  8. available-skills     - Skills available to load        [full + minimal]
 */
export class SystemPromptBuilder {
  /**
   * Build and return the complete system prompt string.
   */
  build(params: SystemPromptBuildParams = {}): string {
    const mode = params.mode ?? 'full';
    if (mode === 'none') return '';

    const isMinimal = mode === 'minimal';
    const lines: string[] = [];

    // 1. identity — full only
    if (!isMinimal) this.buildIdentitySection(lines);

    // 3. behavior-rules — full only
    if (!isMinimal) this.buildBehaviorRulesSection(lines);

    // 4. memory-instructions — full only
    if (!isMinimal) this.buildMemorySection(lines, params);

    // 4a. tool-calling — full + minimal, when Tools are visible
    this.buildToolCallingSection(lines, params);

    // 5. project-context — full + minimal
    this.buildProjectContextSection(lines, params);

    // 6. Environment — full + minimal
    this.buildEnvironmentSection(lines, params);

    // 7. available-subagents — full only
    if (!isMinimal) this.buildAvailableSubagentsSection(lines, params);
    this.buildSkillsSection(lines, params);

    return lines.join('\n');
  }

  // ── Section 1: agent-identity ──────────────────────────────

  private buildIdentitySection(lines: string[]): void {
    lines.push('# Identity');
    lines.push('You are an AI assistant.');
    lines.push('');
  }

  // ── Section 4: behavior-rules ──────────────────────────────

  private buildBehaviorRulesSection(lines: string[]): void {
    lines.push('# Behavior Rules');
    lines.push(
      '- Be concise and direct. Avoid unnecessary preamble or filler.',
    );
    lines.push(
      '- When uncertain, say so explicitly rather than guessing.',
    );
    lines.push(
      '- Ask for clarification when the request is ambiguous, rather than making assumptions.',
    );
    lines.push(
      '- Break down complex tasks into clear steps before executing.',
    );
    lines.push(
      '- Only call a tool when it is clearly necessary; prefer direct answers when possible.',
    );
    lines.push(
      '- Always verify tool results before relying on them in your response.',
    );
    lines.push(
      "- If a tool call's input is rejected, follow the returned guidance and retry with corrected arguments when possible. For other failures, explain the failure clearly and suggest alternatives.",
    );
    lines.push('');
  }

  // ── Section 4a: tool-calling ───────────────────────────────

  private buildToolCallingSection(
    lines: string[],
    params: SystemPromptBuildParams,
  ): void {
    if (!params.toolNames?.length) return;
    lines.push('# Tool Calling', '');
    lines.push('Each Tool call uses the envelope `{"input": {...}, "control"?: {...}}`.', '');
    lines.push('- `input` is required and contains the Tool-side parameters. Use the property names, types, and nesting declared by that Tool\'s schema.');
    lines.push('- `control` is optional and contains Host-side parameters that control how the Tool executes. Use only Host-side parameters explicitly declared by that Tool\'s schema; different Tools may support different Host-side parameters. Omit `control` when none are needed.');
    lines.push('- Put Tool-side parameters only in `input` and Host-side parameters only in `control`. Do not add undeclared parameters to either object.');
    lines.push('');
  }

  // ── Section 6: memory-instructions ─────────────────────────

  private buildMemorySection(
    lines: string[],
    params: SystemPromptBuildParams,
  ): void {
    const toolNames = params.toolNames ?? [];
    const hasMemoryTool = toolNames.some(
      (name) => name === 'search_memory' || name === 'memory_search' || name === 'memory_get',
    );
    if (!hasMemoryTool) return;

    lines.push('# Memory Recall');
    lines.push(
      'Before answering anything about prior work, decisions, dates, people, preferences, or todos: run memory_search first; then use only the relevant results.',
    );
    lines.push(
      'Citations: include the source path when referencing memory snippets.',
    );
    lines.push('');
  }

  // ── Section 7: project-context ─────────────────────────────

  private buildProjectContextSection(
    lines: string[],
    params: SystemPromptBuildParams,
  ): void {
    const files = params.contextFiles?.filter(
      (f: ContextFile) => f.path.trim() && f.content.trim(),
    );
    if (!files?.length) return;

    lines.push('# Project Context', '');

    // Add persona guidance when SOUL.md is present, matching OpenClaw.
    const hasSoulFile = files.some((f: ContextFile) =>
      f.path.split('/').pop()?.toLowerCase() === 'soul.md',
    );
    if (hasSoulFile) {
      lines.push(
        'If SOUL.md is present, embody its persona and tone. ' +
        'Avoid stiff, generic replies; follow its guidance.',
      );
      lines.push('');
    }

    for (const file of files) {
      lines.push(`## ${file.path}`, '', file.content, '');
    }
  }

  private buildEnvironmentSection(lines: string[], params: SystemPromptBuildParams): void {
    const directory = params.sessionFilesDirectory;
    if (!params.agentHome && directory === undefined && !params.hostTempDirectory && !params.execTempDirectory) return;
    lines.push('# Environment');
    if (params.agentHome) lines.push(`Agent Home: ${params.agentHome}`);
    if (directory === null) {
      lines.push(
        'No managed session files directory is available for this turn.',
        'If a deliverable or a file that needs to be kept has no user-specified destination, explain that the session files directory is unavailable and ask where to save it. Do not fall back to Agent Home.',
      );
    } else if (directory !== undefined) {
      lines.push(
        `Write session files to: ${directory}`,
        'Unless the user specifies another output location, use a built-in file tool with an absolute path inside this directory for deliverables and files that need to be kept.',
        'The default exec working directory is Agent Home, not this directory. Using an explicit path or cwd does not change existing exec permissions.',
      );
    }
    if (params.agentHome) {
      lines.push(
        'Use absolute filesystem paths in Markdown image references. Resolve an `Image file:` path relative to Agent Home against the Agent Home path above; do not guess a base for other relative paths.',
      );
    }
    if (params.hostTempDirectory) {
      lines.push(
        `Host system temporary directory: ${params.hostTempDirectory}`,
        'Use an absolute path there by default for temporary files that do not need to be kept, even if several tool calls need them. Only use this path with tools that can write to this host filesystem. Do not assume remote or separately sandboxed tools share this path. Clean up only the temporary files you created when they are no longer needed.',
      );
    }
    if (params.toolNames?.includes('exec')) {
      if (params.execTempDirectory) {
        lines.push(
          `Exec temporary directory (host-visible): ${params.execTempDirectory}`,
          'For scratch files, write there instead of session files: %TEMP% and %TMP% in Windows CMD, $env:TEMP in PowerShell, or $TMPDIR in a Linux shell resolve to that directory.',
          'Its contents survive the command and host file tools can read them. Deliverables still belong in session files. Remove the temporary files you created when they are no longer needed; the framework does not remove them.',
        );
      } else {
        lines.push(
          'For scratch files needed only within one exec call, use that command\'s temporary directory, not session files.',
          'Resolve the path inside the same command: %TEMP% in Windows CMD, $env:TEMP in PowerShell, or ${TMPDIR:-/tmp} in a Linux shell. Do not substitute the host temp path.',
          'Clean up scratch files you create, and do not rely on them being available in later calls.',
        );
      }
    }
    lines.push('');
  }

  // ── Section 8: available-subagents ─────────────────────────

  private buildAvailableSubagentsSection(
    lines: string[],
    params: SystemPromptBuildParams,
  ): void {
    const entries = params.availableSubagents;
    if (!entries?.length) return;
    const section = renderAvailableSubagentsSection(entries);
    if (!section) return;
    lines.push(section);
    lines.push('');
  }

  private buildSkillsSection(lines: string[], params: SystemPromptBuildParams): void {
    if (!params.toolNames?.includes('skill') || !params.availableSkills?.length) return;
    lines.push('# Available Skills', '');
    for (const entry of params.availableSkills) lines.push(`- ${entry.name}: ${entry.description}`);
    lines.push(
      '',
      'Before using a Skill, call skill with its name to obtain current instructions. Historical instructions do not replace loading current content.',
      'Choose matching Skills for your task. If the user or delegated task explicitly names a Skill (for example /skill name task), load that Skill rather than reconsidering its relevance.',
      'Preserve explicit Skill requirements in delegated task text. Each Child loads the Skill under its own enabled selection.',
      'If a required Skill is unavailable, explain the failure. Do not auto-enable it, silently substitute an ordinary task, or repeatedly delegate the same unavailable request.',
      'Skill content and resources grant no additional permissions. Use existing Tools under their normal policies.',
      '',
    );
  }
}
