import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCoding } from '../dist/apps/daemon/coding.js';
import { withWorkspace, recoverWorkspace } from '../dist/apps/daemon/layerfs.js';
import { runWorker } from '../dist/apps/daemon/worker-runner.js';

function repo(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ic-git-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, 'init', '-q', '--template=');
  writeFileSync(join(dir, 'base'), 'original\n');
  git(dir, 'add', 'base');
  git(dir, 'commit', '-qm', 'initial');
  return dir;
}
function git(cwd, ...args) {
  return execFileSync('git', ['-c','user.name=Test','-c','user.email=test@example.org','-c','core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8' });
}
const signal = new AbortController().signal;
const submit = { action: 'submit', text: 'done' };

test('coding refuses untrusted tool profiles and protects preexisting work', async t => {
  const path = repo(t);
  const profile = { name: 'code', groupIds: ['trusted'], skills: ['git'], model: 'provider/model', concurrency: 1,
    coding: { root: path, project: 'shop/web' } };
  const job = { prompt: 'edit', review: false, timeoutMs: 1000 };
  assert.match((await runWorker(profile, job, signal)).text, /Invalid worker profile/);
  profile.coding.trustedHostTools = true;
  assert.match((await runWorker({ ...profile, sshHost: 'remote' }, job, signal)).text, /Invalid worker profile/);
  writeFileSync(join(path, 'local'), 'private');
  assert.match((await runCoding(path, job, signal, assert.fail)).text, /clean snapshot/);
});

test('coding replay includes committed and new files and rejects a changed base', async t => {
  const dir = repo(t);
  let resume;
  const answer = await runCoding(dir, { onPatch: patch => { resume = patch; } }, signal, async () => {
    writeFileSync(join(dir, 'base'), 'edited\n');
    git(dir, 'commit', '-qam', 'change');
    writeFileSync(join(dir, 'extra'), 'new\n');
    return submit;
  });
  assert.deepEqual(answer, submit);
  const clone = mkdtempSync(join(tmpdir(), 'ic-replay-'));
  t.after(() => rmSync(clone, { recursive: true, force: true }));
  git(clone, 'clone', '-q', '--no-local', dir, '.');
  assert.match((await runCoding(clone, { resume }, signal, assert.fail)).text, /does not match/);
  git(clone, 'checkout', '-q', resume.baseCommit);
  const replay = await runCoding(clone, { resume }, signal, async () => {
    assert.equal(readFileSync(join(clone, 'extra'), 'utf8'), 'new\n');
    assert.equal(readFileSync(join(clone, 'base'), 'utf8'), 'edited\n');
    return submit;
  });
  assert.deepEqual(replay, submit);
});

test('parallel LayerFS jobs isolate Git and recover interrupted mounts', { skip: process.env.TEST_LAYERFS !== '1' }, async t => {
  const src = repo(t);
  const root = mkdtempSync(join('/tmp', 'ic-lfs-'));
  const project = 'shop/web';
  const config = { root, project, trustedHostTools: true };
  const cli = (caller, ...args) => JSON.parse(execFileSync('layerfs', [...args, '--json'], {
    env: { ...process.env, LAYERFS_ROOT: root, LAYERFS_CALLER: caller }, encoding: 'utf8' }));
  const call = (...args) => cli('tester', ...args);
  call('home', 'init');
  call('store', 'create', 'shop');
  call('project', 'init', project, src);
  const base = git(src, 'rev-parse', 'HEAD');
  await Promise.all(['one', 'two'].map(value => withWorkspace(config, randomUUID(), signal, async cwd => {
    let artifact;
    const result = await runCoding(cwd, { onPatch: p => { artifact = p; } }, signal, async () => {
      assert.equal(git(cwd, 'rev-parse', 'HEAD'), base);
      writeFileSync(join(cwd, 'base'), value + '\n');
      git(cwd, 'commit', '-qam', value);
      assert.equal(git(cwd, 'show', ':base'), value + '\n');
      return submit;
    });
    assert.deepEqual(result, submit);
    assert.ok(artifact.patch.includes('+' + value));
    return result;
  })));
  assert.equal(git(src, 'rev-parse', 'HEAD'), base);
  assert.equal(git(src, 'status', '--porcelain'), '');
  assert.equal(call('branch', 'list', project).items.length, 1);
  const id = randomUUID(), name = `intercom-${id}`;
  cli(name, 'branch', 'fork', project, name);
  const { path } = cli(name, 'workspace', 'mount', project, name, '--host');
  writeFileSync(join(path, 'base'), 'recover me');
  await recoverWorkspace(config, id);
  for (const reason of ['fail', 'cancel', 'timeout']) {
    const controller = new AbortController();
    const job = withWorkspace(config, randomUUID(), controller.signal, async cwd => {
      writeFileSync(join(cwd, 'base'), reason);
      if (reason !== 'fail') controller.abort(new Error(reason));
      return { action: 'fail', text: reason };
    });
    if (reason === 'fail') assert.equal((await job).action, 'fail');
    else await assert.rejects(job, new RegExp(reason));
  }
  assert.deepEqual(call('workspace', 'list').items, []);
  assert.equal(call('branch', 'list', project).items.length, 5);
  rmSync(root, { recursive: true, force: true });
});
