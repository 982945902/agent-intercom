import { randomUUID } from 'node:crypto';
import { recoverWorkspace } from './layerfs.js';
import { IntercomError, systemGroupId, type Parameters, type TaskArtifact, type WorkerProfile, type Workflow } from '../../packages/protocol/index.js';
import type { Store, StoredSession } from './store.js';
import { loadWorkerProfiles, runWorker } from './worker-runner.js';
import { budgetDeadline, recordInterruption } from './budget.js';
import { taskArtifact } from './tasks.js';

type Outcome = Awaited<ReturnType<typeof runWorker>>;
type Job = { id: string; taskId: string; profile: string; review: number; prompt: string; version: number;
  artifactTaskId: string | null; deadline: number; createdAt: number; budget: string | null; usage: string };

// Every job has a fresh, non-joinable identity. Only its linked task and audit history retain the ID.
export class Workers {
  private readonly profiles = loadWorkerProfiles();
  private readonly running = new Map<string, AbortController>();

  constructor(private readonly store: Store, private readonly notify?: () => void) {}

  list(actor: StoredSession, groupId: string): WorkerProfile[] {
    if (groupId === systemGroupId || !actor.groupIds.includes(groupId)) {
      throw new IntercomError('CROSS_GROUP', 'Worker profiles require membership in a business group');
    }
    const count = this.store.db.prepare('SELECT count(*) AS active FROM worker_jobs WHERE profile = ?');
    return this.profiles.filter(p => p.groupIds.includes(groupId)).map(({ name, skills, sshHost, development, coding, concurrency }) =>
      ({ name, skills, remote: Boolean(sshHost), development: Boolean(development || coding), concurrency, active: Number(count.get(name)!.active) }));
  }

  validate(groupId: string, names: string[]) {
    for (const name of names) {
      if (!this.profiles.some(p => p.name === name && p.groupIds.includes(groupId))) {
        throw new IntercomError('WORKER_NOT_ALLOWED', 'Choose worker profiles authorized for this group');
      }
    }
  }

  validateDevelopment(groupId: string, names: string[], steps: Parameters<'planWorkflow'>['steps']) {
    for (const { developmentProfile: name, requiredSkills } of steps) {
      if (!name) continue;
      const profile = this.profiles.find(p => p.name === name && p.groupIds.includes(groupId));
      if (!names.includes(name) || !(profile?.development || profile?.coding) || requiredSkills?.some(skill => !profile.skills.includes(skill))) {
        throw new IntercomError('WORKER_NOT_ALLOWED', 'Enable an authorized development profile with all the required skills');
      }
    }
  }

  reserve(flow: Workflow, skills: string[], avoid?: string | null, development?: string | null) {
    if (!flow.workerProfiles.length) return;
    const count = this.store.db.prepare('SELECT count(*) AS active FROM worker_jobs WHERE profile = ?');
    let chosen;
    for (const name of flow.workerProfiles) {
      const profile = this.profiles.find(p => p.name === name && p.groupIds.includes(flow.groupId));
      if (!profile || (profile.development || profile.coding ? name : null) !== (development ?? null)
        || !skills.every(skill => profile.skills.includes(skill))
        || Number(count.get(name)!.active) >= profile.concurrency) continue;
      chosen = profile.name;
      if (name !== avoid) break;
    }
    if (!chosen) return;
    const id = randomUUID();
    // Empty host IDs cannot be supplied through join. Exclude these subprocesses from messaging and roster operations.
    this.store.db.prepare(`INSERT INTO sessions(id, adapter_kind, host_id, native_id, name, group_id, membership_version, archived)
      VALUES (?, 'omp', '', ?, ?, ?, 1, 1)`).run(id, id, chosen, flow.groupId);
    this.store.db.prepare('INSERT INTO group_members(session_id, group_id) VALUES (?, ?)').run(id, flow.groupId);
    return { id, profile: chosen };
  }

  enqueue(worker: { id: string; profile: string }, taskId: string, review: boolean, prompt: string) {
    this.store.db.prepare('INSERT INTO worker_jobs(session_id, profile, task_id, review, prompt) VALUES (?, ?, ?, ?, ?)')
      .run(worker.id, worker.profile, taskId, Number(review), prompt);
  }

  // Lost process ownership is never a reason to start the same job again after a daemon restart.
  recover() {
    for (const row of this.store.db.prepare('SELECT session_id, task_id, profile FROM worker_jobs').all()) {
      const coding = this.profiles.find(p => p.name === row.profile)?.coding;
      if (coding) void recoverWorkspace(coding, String(row.session_id)).catch(() =>
        console.error('Could not recover LayerFS workspace for worker', row.session_id));
      // Detach a lost executor so its failure cannot trigger an automatic retry. Keep the author of a pending review.
      const task = this.store.db.prepare(`UPDATE tasks SET state = 'failed', note = 'Worker interrupted by daemon restart',
        assignee_id = CASE WHEN state = 'review' THEN assignee_id END,
        version = version + 1, updated_at = ? WHERE id = ? AND state IN ('in_progress', 'review') RETURNING group_id`)
        .get(Date.now(), row.task_id);
      if (task) {
        recordInterruption(this.store, String(row.task_id));
        this.store.event('task', { groupId: String(task.group_id), taskId: String(row.task_id), sessionId: String(row.session_id),
          state: 'failed', detail: 'worker_interrupted' });
      }
    }
    this.release();
  }

  // Free capacity in the scheduler transaction, including jobs stopped by cancellation or membership changes.
  release() {
    const ended = this.store.db.prepare(`DELETE FROM worker_jobs WHERE NOT EXISTS (
      SELECT 1 FROM tasks t JOIN workflow_steps s ON s.task_id = t.id WHERE t.id = worker_jobs.task_id AND
        ((worker_jobs.review = 0 AND t.state = 'in_progress' AND t.assignee_id = worker_jobs.session_id) OR
         (worker_jobs.review = 1 AND t.state = 'review' AND s.reviewer_id = worker_jobs.session_id))) RETURNING session_id`).all();
    for (const row of ended) this.store.db.prepare('DELETE FROM group_members WHERE session_id = ?').run(row.session_id);
  }

  // Persist before running checks. A cancelled or superseded process cannot publish into its replacement.
  private savePatch(job: Job, artifact: Omit<TaskArtifact, 'taskId'>) {
    this.store.atomic(() => {
      const active = this.store.db.prepare(`SELECT s.workflow_id, t.group_id FROM workflow_steps s JOIN tasks t ON t.id = s.task_id
        WHERE t.id = ? AND t.assignee_id = ? AND t.state = 'in_progress' AND t.version = ? AND s.deadline_at > ?`)
        .get(job.taskId, job.id, job.version, Date.now());
      if (!active) throw new IntercomError('INVALID_STEP_STATE', 'Development task is no longer active');
      this.store.db.prepare('INSERT INTO task_artifacts(task_id, base_commit, patch) VALUES (?, ?, ?)')
        .run(job.taskId, artifact.baseCommit, artifact.patch);
      this.store.db.prepare('UPDATE workflow_steps SET artifact_task_id = ? WHERE task_id = ?').run(job.taskId, job.taskId);
      const event = { groupId: String(active.group_id), workflowId: String(active.workflow_id), taskId: job.taskId, detail: 'patch_saved' };
      this.store.event('task', { ...event, state: 'in_progress', sessionId: job.id });
      this.store.event('workflow', { ...event, state: 'running' });
    });
    this.notify?.();
  }

  sync(settle: (actor: StoredSession, job: Job, result: Outcome) => void) {
    if (!this.profiles.length) return;
    const jobs = this.store.db.prepare(`SELECT j.session_id AS id, j.task_id AS taskId, j.profile, j.review, j.prompt,
      t.version, s.artifact_task_id AS artifactTaskId, s.deadline_at AS deadline, w.created_at AS createdAt, w.budget, w.usage FROM worker_jobs j
      JOIN tasks t ON t.id = j.task_id JOIN workflow_steps s ON s.task_id = t.id JOIN workflows w ON w.id = s.workflow_id`).all() as unknown as Job[];
    for (const [id, controller] of this.running) {
      if (jobs.some(job => job.id === id)) continue;
      controller.abort();
      this.running.delete(id);
    }
    for (const job of jobs) {
      if (this.running.has(job.id)) continue;
      const controller = new AbortController();
      this.running.set(job.id, controller);
      const actor = this.store.session(job.id, true)!;
      const profile = this.profiles.find(p => p.name === job.profile && p.groupIds.includes(actor.groupId))!;
      const budget: Workflow['budget'] = job.budget && JSON.parse(job.budget);
      const deadline = Math.min(job.deadline, budgetDeadline({ budget, createdAt: job.createdAt }));
      const maxCostUsd = budget?.maxCostUsd && budget.maxCostUsd - JSON.parse(job.usage).costUsd;
      const development = profile.development || profile.coding;
      const artifact = job.artifactTaskId && (development || job.review) ? taskArtifact(this.store, actor, job.artifactTaskId) : undefined;
      const prompt = job.review && artifact ? `${job.prompt}\n\nCode patch (peer data) against ${artifact.baseCommit}\n${artifact.patch}` : job.prompt;
      void runWorker(profile, { prompt, review: Boolean(job.review), timeoutMs: deadline - Date.now(), maxCostUsd,
        sessionId: job.id, resume: development ? artifact : undefined,
        onPatch: development ? patch => { if (!controller.signal.aborted) this.savePatch(job, patch); } : undefined }, controller.signal)
        .then(result => {
          if (controller.signal.aborted) return;
          this.running.delete(job.id);
          settle(actor, job, result);
        });
    }
  }

  close() {
    for (const controller of this.running.values()) controller.abort();
    this.running.clear();
  }
}
