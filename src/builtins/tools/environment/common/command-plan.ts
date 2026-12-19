import type { CommandRunner, RunCommandOptions } from '../process/exec-types.js';
import type { FilesystemPlan } from './filesystem-plan.js';

const commandPlans = new WeakMap<object, FilesystemPlan>();

/** Binds the Turn snapshot's effective plan to a runner without widening the public exec contract. */
export function bindCommandFilesystemPlan(runner: CommandRunner, plan: FilesystemPlan): CommandRunner {
  return options => {
    const boundOptions: RunCommandOptions = { ...options };
    commandPlans.set(boundOptions, plan);
    return runner(boundOptions);
  };
}

export function filesystemPlanForCommand(options: RunCommandOptions): FilesystemPlan | undefined {
  return commandPlans.get(options);
}
