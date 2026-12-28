import { afterEach, describe, expect, it } from 'vitest';

import type { RunningCommand } from './exec-types.js';
import { runCommand } from './run-command.js';

const command = 'node -e "console.log(\'ready\'); setInterval(() => {}, 1000)"';
const runningCommands: RunningCommand[] = [];

afterEach(async () => {
  for (const running of runningCommands.splice(0)) {
    if (!running.control.released) await running.control.terminate('abort');
    await running.completion;
  }
});

describe('managed process operating-system integration', () => {
  it('maps real AbortSignal termination to aborted', async () => {
    const controller = new AbortController();
    let output = '';
    const running = runCommand({
      command, cwd: process.cwd(), env: {}, signal: controller.signal,
      onStdout: chunk => { output += chunk.text; },
    });
    runningCommands.push(running);
    const pid = await running.started;
    await expect.poll(() => output).toContain('ready');
    controller.abort();

    await expect(running.completion).resolves.toMatchObject({ status: 'aborted' });
    expect(() => process.kill(pid, 0)).toThrow();
  }, 10_000);
});
