import { randomUUID } from 'node:crypto';
import { IntercomError, systemGroupId, type GroupMemory, type Parameters, type Results } from '../../packages/protocol/index.js';
import type { Store, StoredSession } from './store.js';

function requireMember(actor: StoredSession, groupId?: string) {
  if (!groupId || groupId === systemGroupId || !actor.groupIds.includes(groupId)) {
    throw new IntercomError('CROSS_GROUP', 'Group memory requires membership in a business group');
  }
}

export function saveMemory(store: Store, actor: StoredSession, input: Parameters<'saveMemory'>): GroupMemory {
  const { groupId, title, kind, taskId } = input;
  requireMember(actor, groupId);
  return store.once(actor.id, input.clientRequestId, { operation: 'saveMemory', ...input }, () => {
    let text = input.text;
    if (taskId) {
      const task = store.db.prepare('SELECT state, result FROM tasks WHERE id = ? AND group_id = ?').get(taskId, groupId);
      if (!task) throw new IntercomError('TASK_NOT_FOUND', 'Choose a task in this group');
      if (task.state !== 'done') throw new IntercomError('INVALID_TASK_STATE', 'Only completed results can be saved');
      text = String(task.result);
    }
    const id = randomUUID();
    const createdAt = Date.now();
    store.db.prepare(`INSERT INTO group_memories(id, group_id, author_id, kind, title, text, task_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(id, groupId, actor.id, kind, title, text!, taskId ?? null, createdAt);
    store.event('memory', { groupId, sessionId: actor.id, memoryId: id, state: kind });
    return { id, groupId, authorId: actor.id, kind, title, text: text!, taskId: taskId ?? null, createdAt };
  });
}

export function listMemories(store: Store, input: Parameters<'listMemories'>, actor?: StoredSession): Results['listMemories'] {
  const { groupId, kind, query, before = Number.MAX_SAFE_INTEGER, limit = 20 } = input;
  if (actor) requireMember(actor, groupId);
  const where = ['seq < ?'];
  const values: (string | number)[] = [before];
  if (groupId) { where.push('group_id = ?'); values.push(groupId); }
  if (kind) { where.push('kind = ?'); values.push(kind); }
  if (query) {
    where.push('(instr(lower(title), lower(?)) OR instr(lower(text), lower(?)) OR id = ? OR task_id = ? OR author_id = ?)');
    values.push(query, query, query, query, query);
  }
  const rows = store.db.prepare(`SELECT seq, id, group_id AS groupId, author_id AS authorId, kind, title, text,
    task_id AS taskId, created_at AS createdAt FROM group_memories WHERE ${where.join(' AND ')} ORDER BY seq DESC LIMIT ?`)
    .iterate(...values, limit + 1);
  const memories: GroupMemory[] = [];
  let last = 0;
  let remaining = store.pageBytes;
  for (const { seq, ...entry } of rows) {
    if (memories.length === limit || (actor && (remaining -= Buffer.byteLength(JSON.stringify(entry)) + 1) < 0)) {
      return { memories, nextBefore: last };
    }
    last = Number(seq);
    memories.push(entry as unknown as GroupMemory);
  }
  return { memories, nextBefore: null };
}
