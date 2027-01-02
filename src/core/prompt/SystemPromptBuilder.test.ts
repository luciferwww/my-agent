import { describe, it, expect, vi } from 'vitest';
import { SystemPromptBuilder } from './SystemPromptBuilder.js';

describe('SystemPromptBuilder', () => {

  // ── 模式控制 ──────────────────────────────────────────────

  describe('mode', () => {
    it('defaults to full mode', () => {
      const prompt = new SystemPromptBuilder().build();
      expect(prompt).toContain('# Identity');
      expect(prompt).toContain('# Behavior Rules');
      expect(prompt).not.toContain('# Safety');
    });

    it('full mode includes all sections', () => {
      const prompt = new SystemPromptBuilder().build({ mode: 'full' });
      expect(prompt).toContain('# Identity');
      expect(prompt).not.toContain('# Current Date & Time');
      expect(prompt).toContain('# Behavior Rules');
    });

    it('minimal mode skips memory-instructions', () => {
      const prompt = new SystemPromptBuilder().build({
        mode: 'minimal',
        toolNames: ['memory_search'],
      });
      expect(prompt).not.toContain('# Memory Recall');
    });

    it('minimal mode skips identity / behavior-rules / memory / available-subagents (spec §11)', () => {
      const prompt = new SystemPromptBuilder().build({
        mode: 'minimal',
        toolNames: ['memory_search'],
        contextFiles: [{ path: 'IDENTITY.md', content: '# test' }],
        availableSubagents: [{ id: 'a', description: 'desc' }],
      });
      expect(prompt).not.toContain('# Identity');
      expect(prompt).not.toContain('# Behavior Rules');
      expect(prompt).not.toContain('# Memory Recall');
      expect(prompt).not.toContain('<available-subagents>');
    });

    it('minimal mode keeps project-context and environment without datetime', () => {
      const prompt = new SystemPromptBuilder().build({
        mode: 'minimal',
        contextFiles: [{ path: 'IDENTITY.md', content: '# test' }],
        agentHome: '/work',
      });
      expect(prompt).not.toContain('# Current Date & Time');
      // tool-definitions section is disabled; tools are passed via LLM API
      expect(prompt).not.toContain('# Available Tools');
      expect(prompt).toContain('# Project Context');
      expect(prompt).toContain('# Environment');
      expect(prompt).toContain('Agent Home: /work');
    });

    it('none mode returns empty string', () => {
      const prompt = new SystemPromptBuilder().build({ mode: 'none' });
      expect(prompt).toBe('');
    });
  });

  // ── agent-identity ────────────────────────────────────────

  describe('agent-identity', () => {
    it('includes fixed identity statement', () => {
      const prompt = new SystemPromptBuilder().build();
      expect(prompt).toContain('You are an AI assistant.');
    });
  });

  // ── agent-datetime ────────────────────────────────────────

  describe('agent-datetime', () => {
    it('keeps system prompts unchanged across time changes', () => {
      vi.useFakeTimers();
      try {
        for (const mode of ['full', 'minimal', 'none'] as const) {
          vi.setSystemTime(new Date('2026-10-16T09:30:00.000Z'));
          const builder = new SystemPromptBuilder();
          const prompt = builder.build({ mode });
          vi.setSystemTime(new Date('2026-10-17T10:31:00.000Z'));
          expect(builder.build({ mode })).toBe(prompt);
          expect(prompt).not.toContain('# Current Date & Time');
        }
      } finally {
        vi.useRealTimers();
      }
    });
  });

  // ── behavior-rules ────────────────────────────────────────

  describe('behavior-rules', () => {
    it('includes behavior rules and tool usage rules', () => {
      const prompt = new SystemPromptBuilder().build();
      expect(prompt).toContain('# Behavior Rules');
      expect(prompt).toContain('Be concise and direct');
      expect(prompt).toContain('Only call a tool when it is clearly necessary');
      expect(prompt).toContain(
        "If a tool call's input is rejected, follow the returned guidance and retry with corrected arguments when possible. For other failures, explain the failure clearly and suggest alternatives.",
      );
      expect(prompt).not.toContain('If a tool call fails, explain the failure clearly');
    });
  });

  // ── tool-calling ──────────────────────────────────────────

  describe('tool-calling', () => {
    const expectedSection = [
      '# Tool Calling',
      '',
      'Each Tool call uses the envelope `{"input": {...}, "control"?: {...}}`.',
      '',
      '- `input` is required and contains the Tool-side parameters. Use the property names, types, and nesting declared by that Tool\'s schema.',
      '- `control` is optional and contains Host-side parameters that control how the Tool executes. Use only Host-side parameters explicitly declared by that Tool\'s schema; different Tools may support different Host-side parameters. Omit `control` when none are needed.',
      '- Put Tool-side parameters only in `input` and Host-side parameters only in `control`. Do not add undeclared parameters to either object.',
      '',
    ].join('\n');

    it.each(['full', 'minimal'] as const)(
      'includes the shared envelope guidance once in %s mode when Tools are visible',
      (mode) => {
        const prompt = new SystemPromptBuilder().build({
          mode,
          toolNames: ['read_file', 'exec'],
        });
        expect(prompt).toContain(expectedSection);
        expect(prompt.match(/^# Tool Calling$/gm)).toHaveLength(1);
        expect(prompt).not.toContain('yieldAfterMs');
        expect(prompt).not.toContain('subagent_type');
        expect(prompt).not.toContain('tool_ctl');
      },
    );

    it.each(['full', 'minimal'] as const)(
      'omits Tool Calling in %s mode when no Tools are visible',
      (mode) => {
        const prompt = new SystemPromptBuilder().build({ mode });
        expect(prompt).not.toContain('# Tool Calling');
      },
    );

    it('omits Tool Calling when toolNames is empty', () => {
      const prompt = new SystemPromptBuilder().build({ toolNames: [] });
      expect(prompt).not.toContain('# Tool Calling');
    });

    it('keeps none mode empty even when Tools are visible', () => {
      const prompt = new SystemPromptBuilder().build({
        mode: 'none',
        toolNames: ['exec'],
      });
      expect(prompt).toBe('');
    });

    it('renders after core guidance and before context and environment in full mode', () => {
      const prompt = new SystemPromptBuilder().build({
        mode: 'full',
        toolNames: ['memory_search', 'exec'],
        contextFiles: [{ path: 'AGENTS.md', content: '# Agents rules' }],
        agentHome: '/agent/home',
      });
      const behavior = prompt.indexOf('# Behavior Rules');
      const memory = prompt.indexOf('# Memory Recall');
      const toolCalling = prompt.indexOf('# Tool Calling');
      const project = prompt.indexOf('# Project Context');
      const environment = prompt.indexOf('# Environment');
      expect(behavior).toBeGreaterThanOrEqual(0);
      expect(memory).toBeGreaterThan(behavior);
      expect(toolCalling).toBeGreaterThan(memory);
      expect(project).toBeGreaterThan(toolCalling);
      expect(environment).toBeGreaterThan(project);
    });

    it('renders first in minimal mode before context and environment', () => {
      const prompt = new SystemPromptBuilder().build({
        mode: 'minimal',
        toolNames: ['exec'],
        contextFiles: [{ path: 'IDENTITY.md', content: '# Identity from context' }],
        agentHome: '/agent/home',
      });
      const toolCalling = prompt.indexOf('# Tool Calling');
      const project = prompt.indexOf('# Project Context');
      const environment = prompt.indexOf('# Environment');
      expect(toolCalling).toBe(0);
      expect(project).toBeGreaterThan(toolCalling);
      expect(environment).toBeGreaterThan(project);
    });
  });

  // ── memory-instructions ───────────────────────────────────

  describe('memory-instructions', () => {
    it('shows when tools contain memory_search', () => {
      const prompt = new SystemPromptBuilder().build({
        toolNames: ['memory_search'],
      });
      expect(prompt).toContain('# Memory Recall');
    });

    it('keeps legacy compatibility for search_memory', () => {
      const prompt = new SystemPromptBuilder().build({
        toolNames: ['search_memory'],
      });
      expect(prompt).toContain('# Memory Recall');
    });

    it('shows when tools contain memory_get', () => {
      const prompt = new SystemPromptBuilder().build({
        toolNames: ['memory_get'],
      });
      expect(prompt).toContain('# Memory Recall');
    });

    it('uses exact Tool names rather than matching nearby capability text', () => {
      const prompt = new SystemPromptBuilder().build({
        mode: 'full',
        toolNames: ['read_file', 'memory_search_extended'],
      });
      expect(prompt).not.toContain('# Memory Recall');
    });

    it('skips when no tools at all', () => {
      const prompt = new SystemPromptBuilder().build();
      expect(prompt).not.toContain('# Memory Recall');
    });

    it('skips in minimal mode even with memory tools', () => {
      const prompt = new SystemPromptBuilder().build({
        mode: 'minimal',
        toolNames: ['memory_search'],
      });
      expect(prompt).not.toContain('# Memory Recall');
    });
  });

  // ── project-context ───────────────────────────────────────

  describe('project-context', () => {
    it('injects context files', () => {
      const prompt = new SystemPromptBuilder().build({
        contextFiles: [
          { path: 'IDENTITY.md', content: '- **Name:** Aria' },
          { path: 'AGENTS.md', content: '# Agents rules' },
        ],
      });
      expect(prompt).toContain('# Project Context');
      expect(prompt).toContain('## IDENTITY.md');
      expect(prompt).toContain('- **Name:** Aria');
      expect(prompt).toContain('## AGENTS.md');
    });

    it('skips when no contextFiles', () => {
      const prompt = new SystemPromptBuilder().build();
      expect(prompt).not.toContain('# Project Context');
    });

    it('skips when contextFiles is empty', () => {
      const prompt = new SystemPromptBuilder().build({ contextFiles: [] });
      expect(prompt).not.toContain('# Project Context');
    });

    it('adds SOUL.md persona hint when SOUL.md is present', () => {
      const prompt = new SystemPromptBuilder().build({
        contextFiles: [
          { path: 'SOUL.md', content: 'Be direct and concise.' },
        ],
      });
      expect(prompt).toContain('embody its persona and tone');
    });

    it('does not add persona hint when no SOUL.md', () => {
      const prompt = new SystemPromptBuilder().build({
        contextFiles: [
          { path: 'IDENTITY.md', content: '- **Name:** Aria' },
        ],
      });
      expect(prompt).not.toContain('embody its persona and tone');
    });

    it('skips files with empty content', () => {
      const prompt = new SystemPromptBuilder().build({
        contextFiles: [
          { path: 'IDENTITY.md', content: '- **Name:** Aria' },
          { path: 'EMPTY.md', content: '   ' },
        ],
      });
      expect(prompt).toContain('## IDENTITY.md');
      expect(prompt).not.toContain('## EMPTY.md');
    });
  });

  describe('Environment section', () => {
    it('reports Agent Home without inventing session files for other prompts', () => {
      const prompt = new SystemPromptBuilder().build({ agentHome: '/agent/home' });
      expect(prompt).toContain('# Environment\nAgent Home: /agent/home');
      expect(prompt).not.toMatch(/session files/i);
    });

    it('omits the section when no environment facts are provided', () => {
      const prompt = new SystemPromptBuilder().build();
      expect(prompt).not.toContain('# Environment');
    });
  });

  it('gives the same session output and exec cwd guidance in full and minimal prompts', () => {
    const builder = new SystemPromptBuilder();
    const params = {
      agentHome: '/agent/home',
      sessionFilesDirectory: '/agent/home/work/session/files',
      toolNames: ['exec'],
    };
    for (const mode of ['full', 'minimal'] as const) {
      const prompt = builder.build({ ...params, mode });
      expect(prompt).toContain('# Environment\nAgent Home: /agent/home\nWrite session files to: /agent/home/work/session/files');
      expect(prompt).not.toMatch(/^# (Agent Home|Session files)$/m);
      expect(prompt).toContain('The default exec working directory is Agent Home, not this directory.');
      expect(prompt).toContain('Use absolute filesystem paths in Markdown image references.');
      expect(prompt).toContain('inside this directory for deliverables and files that need to be kept');
      expect(prompt).toContain('Using an explicit path or cwd does not change existing exec permissions.');
      expect(prompt).toContain("For scratch files needed only within one exec call, use that command's temporary directory, not session files.");
      expect(prompt).toContain('do not rely on them being available in later calls');
    }
    expect(builder.build({ ...params, mode: 'none' })).toBe('');
  });

  it('only gives scratch-file guidance when exec is visible, even without a session output directory', () => {
    const builder = new SystemPromptBuilder();
    const params = { agentHome: '/agent/home', sessionFilesDirectory: null };
    expect(builder.build({ ...params, toolNames: ['write_file'] })).not.toContain('temporary directory');
    const prompt = builder.build({ ...params, toolNames: ['exec'] });
    expect(prompt).toContain('No managed session files directory is available');
    expect(prompt).toContain("use that command's temporary directory");
    expect(prompt).toContain('Resolve the path inside the same command: %TEMP% in Windows CMD, $env:TEMP in PowerShell, or ${TMPDIR:-/tmp} in a Linux shell.');
  });

  it('reports the host-visible exec temporary directory when the plan authorizes one', () => {
    const prompt = new SystemPromptBuilder().build({
      agentHome: '/agent/home',
      sessionFilesDirectory: '/agent/home/work/session/files',
      toolNames: ['exec'],
      execTempDirectory: '/system/temp/my-agent-tmp',
    });
    expect(prompt).toContain('Exec temporary directory (host-visible): /system/temp/my-agent-tmp');
    expect(prompt).toContain('Its contents survive the command and host file tools can read them.');
    expect(prompt).toContain('Deliverables still belong in session files.');
    expect(prompt).not.toContain('Do not substitute the host temp path');
    expect(prompt).not.toContain("do not rely on them being available in later calls");
  });

  it('reports host temp for tools without assuming that they share the host filesystem', () => {
    const prompt = new SystemPromptBuilder().build({
      toolNames: ['export_data_to'],
      hostTempDirectory: '/system/temp',
    });
    expect(prompt).toContain('Host system temporary directory: /system/temp');
    expect(prompt).toContain('for temporary files that do not need to be kept, even if several tool calls need them');
    expect(prompt).toContain('Do not assume remote or separately sandboxed tools share this path.');
    expect(prompt).not.toContain('write_file');
  });

  // ── available-subagents (Section 8) ──────────────────────

  describe('available-subagents section (Section 8)', () => {
    it('renders <available-subagents> block in full mode when entries provided', () => {
      const prompt = new SystemPromptBuilder().build({
        availableSubagents: [
          { id: 'general-purpose', description: 'fallback' },
          { id: 'reviewer', description: 'reviews code' },
        ],
      });
      expect(prompt).toContain('<available-subagents>');
      expect(prompt).toContain('- general-purpose: fallback');
      expect(prompt).toContain('- reviewer: reviews code');
      expect(prompt).toContain('</available-subagents>');
    });

    it('skips the section when entries array is empty', () => {
      const prompt = new SystemPromptBuilder().build({ availableSubagents: [] });
      expect(prompt).not.toContain('<available-subagents>');
    });

    it('skips the section when availableSubagents is undefined', () => {
      const prompt = new SystemPromptBuilder().build();
      expect(prompt).not.toContain('<available-subagents>');
    });

    it('skips the section in minimal mode even when entries are provided', () => {
      const prompt = new SystemPromptBuilder().build({
        mode: 'minimal',
        availableSubagents: [{ id: 'reviewer', description: 'reviews' }],
      });
      expect(prompt).not.toContain('<available-subagents>');
    });
  });
});
