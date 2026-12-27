import { lstat, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runProcess } from './development.js';
import type { Job, Outcome } from './worker-runner.js';

const maxPatchBytes = 64 * 1024;
const gitEnv = {
  PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '',
};

function validatePatch(patch: string) {
  if (!patch.trim() || !patch.isWellFormed() || patch.includes('\0') || Buffer.byteLength(patch) > maxPatchBytes) {
    throw new Error('Expected a nonempty Git patch of at most 64 KiB');
  }
}

export async function runCoding(cwd: string, job: Job, signal: AbortSignal, ask: () => Promise<Outcome>): Promise<Outcome> {
  let usage: Outcome['usage'];
  try {
    const root = await realpath(cwd);
    const gitDir = join(root, '.git');
    const git = async (args: string[], input?: string, index?: string) => {
      const result = await runProcess('/usr/bin/git', [
        '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args,
      ], root, index ? { ...gitEnv, GIT_INDEX_FILE: index } : gitEnv, signal, maxPatchBytes, input);
      signal.throwIfAborted();
      if (result.overflow) throw new Error('Coding Git output exceeds 64 KiB');
      if (result.code !== 0 || result.inputFailed) throw new Error(`Coding git ${args[0]} failed`);
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(result.stdout);
    };
    const validateRepository = async () => {
      if (!(await lstat(gitDir).catch(error => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      }))?.isDirectory() || await git([
        'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-dir', '--git-common-dir',
      ]) !== `${root}\n${gitDir}\n${gitDir}\n`) {
        throw new Error('Expected a standalone Git repository with an independent .git directory');
      }
    };

    await validateRepository();
    const baseCommit = (await git(['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
    if (await git(['status', '--porcelain', '--untracked-files=normal'])) {
      throw new Error('Coding requires a clean snapshot so existing changes cannot enter the task patch');
    }
    const apply = ['apply', '--whitespace=nowarn'];
    if (job.resume) {
      if (job.resume.baseCommit !== baseCommit) throw new Error('Resume patch does not match repository HEAD');
      validatePatch(job.resume.patch);
      await git([...apply, '--index', '-'], job.resume.patch);
    }

    const answer = await ask();
    usage = answer.usage;
    signal.throwIfAborted();
    if (answer.action !== 'submit') return answer;
    await validateRepository();

    const scratch = await mkdtemp(join(tmpdir(), 'intercom-coding-'));
    try {
      // Seed from the worker index so explicitly tracked ignored files stay tracked.
      const snapshot = join(scratch, 'snapshot');
      const staged = (await git(['write-tree'])).trim();
      await git(['read-tree', staged], undefined, snapshot);
      await git(['add', '--all', '--', '.'], undefined, snapshot);
      const tree = (await git(['write-tree'], undefined, snapshot)).trim();
      const patch = await git([
        'diff', '--binary', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames',
        '--ignore-submodules=none', '--src-prefix=a/', '--dst-prefix=b/', baseCommit, tree, '--',
      ]);
      validatePatch(patch);

      const replay = join(scratch, 'replay');
      await git(['read-tree', baseCommit], undefined, replay);
      await git([...apply, '--cached', '-'], patch, replay);
      if ((await git(['write-tree'], undefined, replay)).trim() !== tree) {
        throw new Error('Coding patch did not reproduce the submitted tree');
      }
      signal.throwIfAborted();
      job.onPatch?.({ baseCommit, patch });
      return answer;
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  } catch (error) {
    return { action: 'fail', text: error instanceof Error ? error.message.slice(0, 4096) : 'Coding worker failed', usage };
  }
}
