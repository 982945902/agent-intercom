import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';

export type LayerConfig = { root: string; project: string; trustedHostTools: true };

const exec = promisify(execFile);
const mountedWorkspace = z.object({ workspace: z.string(), path: z.string() });
const workspacePage = z.object({
  items: z.array(z.object({ workspace: z.string(), branch: z.string(), project: z.string(), caller: z.string() })),
  next_cursor: z.string().nullish(),
  not_listed: z.array(z.unknown()).optional(),
});
const snapshot = z.object({ commit: z.string().min(1) });

function sessionName(id: string): string {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) {
    throw new Error('LayerFS workspace requires a UUID worker session');
  }
  return `intercom-${id.toLowerCase()}`;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type LayerCommand = (family: string, command: string, ...args: string[]) => Promise<unknown>;

function layerCommand(config: LayerConfig, caller: string): LayerCommand {
  if (config.trustedHostTools !== true || !isAbsolute(config.root) || !config.project.includes('/') ||
    config.project.startsWith('-')) {
    throw new Error('LayerFS requires trusted host tools, an absolute root and a store/project name');
  }
  const env = { ...process.env, LAYERFS_ROOT: config.root, LAYERFS_CALLER: caller };
  return async (family: string, command: string, ...args: string[]): Promise<unknown> => {
    try {
      const { stdout } = await exec('layerfs', [family, command, ...args, '--json', '--detail'], {
        env, timeout: 120_000,
      });
      return JSON.parse(stdout);
    } catch (error) {
      const output = error as { stderr?: string; stdout?: string };
      const detail = output.stderr?.trim() || output.stdout?.trim() || describe(error);
      throw new Error(`LayerFS ${family} ${command} failed: ${detail}`, { cause: error });
    }
  };
}

async function saveAndUnmount(call: LayerCommand, workspace: string): Promise<string> {
  const { commit } = snapshot.parse(await call('workspace', 'commit', workspace, '-m', 'Recover Intercom worker session'));
  try {
    await call('workspace', 'unmount', workspace, '--force');
  } catch (error) {
    throw new Error(`Saved LayerFS commit ${commit}, but could not unmount ${workspace}: ${describe(error)}`, { cause: error });
  }
  return commit;
}

async function recoverMount(call: LayerCommand, project: string, name: string): Promise<string | undefined> {
  const workspace = `host:${name}`;
  let cursor: string | null | undefined;
  let incomplete = false;
  do {
    const args = ['--project', project, '--by', name];
    if (cursor) args.push('--cursor', cursor);
    const page = workspacePage.parse(await call('workspace', 'list', ...args));
    if (page.items.some(item => item.workspace === workspace && item.project === project &&
      item.branch === name && item.caller === name)) {
      return saveAndUnmount(call, workspace);
    }
    incomplete ||= !!page.not_listed?.length;
    cursor = page.next_cursor;
  } while (cursor);
  if (incomplete) throw new Error(`LayerFS could not establish whether ${workspace} is still mounted`);
  return undefined;
}

export async function recoverWorkspace(config: LayerConfig, id: string): Promise<void> {
  const name = sessionName(id);
  const call = layerCommand(config, name);
  try {
    await recoverMount(call, config.project, name);
  } catch (error) {
    throw new Error(`LayerFS recovery failed for ${config.project} branch ${name} (host:${name}): ${describe(error)}`,
      { cause: error });
  }
}

export async function withWorkspace<T>(config: LayerConfig, id: string, signal: AbortSignal,
  work: (cwd: string) => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const name = sessionName(id);
  const workspace = `host:${name}`;
  const branch = `LayerFS recovery branch ${config.project} ${name}`;
  const call = layerCommand(config, name);
  await call('branch', 'fork', config.project, name, 'main');
  let mountAttempted = false;
  let mounted = false;
  let result: T;
  try {
    signal.throwIfAborted();
    mountAttempted = true;
    const mount = mountedWorkspace.parse(await call('workspace', 'mount', config.project, name, '--host', '--name', name));
    if (mount.workspace !== workspace || !isAbsolute(mount.path)) throw new Error('Unexpected LayerFS mount response');
    mounted = true;
    signal.throwIfAborted();
    // Wait for the callback to stop its host processes before snapshotting their writes.
    result = await work(mount.path);
    signal.throwIfAborted();
  } catch (error) {
    let commit: string | undefined;
    try {
      if (mounted) commit = await saveAndUnmount(call, workspace);
      else if (mountAttempted) commit = await recoverMount(call, config.project, name);
    } catch (recoveryError) {
      throw new AggregateError([error, recoveryError],
        `${describe(error)}. ${branch} (workspace ${workspace}): ${describe(recoveryError)}`);
    }
    throw new Error(`${describe(error)}. ${branch}${commit ? ` at commit ${commit}` : ''}`, { cause: error });
  }
  if (typeof result === 'object' && result !== null && 'action' in result && result.action === 'fail') {
    const failure = 'text' in result && typeof result.text === 'string' ? result.text : 'Worker failed';
    let commit: string;
    try {
      commit = await saveAndUnmount(call, workspace);
    } catch (error) {
      throw new Error(`${failure}. ${branch} (workspace ${workspace}): ${describe(error)}`, { cause: error });
    }
    return { ...result, text: `${failure}. ${branch} at commit ${commit}` };
  }
  try {
    await call('workspace', 'unmount', workspace, '--discard', '--force');
    await call('branch', 'remove', config.project, name);
  } catch (error) {
    throw new Error(`LayerFS cleanup failed for ${config.project} branch ${name} (${workspace}): ${describe(error)}`,
      { cause: error });
  }
  return result;
}
