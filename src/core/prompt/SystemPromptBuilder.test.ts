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
      toolNames: ['publish_image'],
    };
    for (const mode of ['full', 'minimal'] as const) {
      const prompt = builder.build({ ...params, mode });
      expect(prompt).toContain('# Environment\nAgent Home: /agent/home\nWrite session files to: /agent/home/work/session/files');
      expect(prompt).not.toMatch(/^# (Agent Home|Session files)$/m);
      expect(prompt).toContain('The default exec working directory is Agent Home, not this directory.');
      expect(prompt).toContain('use a built-in file tool with an absolute path inside this directory');
      expect(prompt).toContain('Using an explicit path or cwd does not change existing exec permissions.');
    }
    expect(builder.build({ ...params, mode: 'none' })).toBe('');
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
