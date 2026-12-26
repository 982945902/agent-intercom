import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  dashboardId, defaultGroupId, systemGroupId, IntercomError, maxFrameBytes,
  type Delivery, type EventsPage, type Group, type HistoryPage, type IntercomEvent, type Message,
  type MessageRecord, type MoveResult, type NativeIdentity, type Parameters, type Session,
} from '../../packages/protocol/index.js';
import { leaveTasks } from './tasks.js';
import { maxTelemetryQueue, type NativeEvent, type NativeTelemetry } from './telemetry.js';

const sessionColumns = `s.id, s.adapter_kind AS adapterKind, s.native_id AS nativeSessionId, s.name, s.cwd,
  s.group_id AS groupId, s.membership_version AS membershipVersion,
  s.skills, s.capacity, (SELECT COUNT(*) FROM tasks WHERE assignee_id = s.id
    AND state IN ('assigned', 'in_progress', 'review') AND (state <> 'review' OR NOT EXISTS (
      SELECT 1 FROM workflow_steps WHERE task_id = tasks.id AND review IS NOT NULL))) + (SELECT COUNT(*) FROM workflow_steps r
    JOIN tasks t ON t.id = r.task_id WHERE r.reviewer_id = s.id AND t.state = 'review') AS activeTasks,
  (SELECT json_group_array(group_id ORDER BY group_id) FROM group_members WHERE session_id = s.id) AS groupIds`;
const messageColumns = `id, group_id AS groupIdAtAccept, from_id AS fromSessionId, from_name AS fromName, text, kind,
  reply_to AS replyTo, thread_id AS threadId, task_id AS taskId, created_at AS createdAt, ask_state AS askState`;
const deliveryColumns = `id, to_id AS toSessionId, state, source, detail,
  (SELECT read_at FROM message_reads WHERE session_id = deliveries.to_id AND message_id = deliveries.message_id) AS readAt`;
// Reserve room for the response envelope, including a fully JSON-escaped request ID.
const pageBytes = maxFrameBytes - 4096;
const addMember = `INSERT INTO group_members(session_id, group_id, broadcast_after)
  VALUES (?, ?, (SELECT COALESCE(MAX(seq), 0) FROM messages))`;

function messageFilters({ groupId, query }: Parameters<'listMessages'>) {
  const where: string[] = [];
  const values: (string | number)[] = [];
  if (groupId) {
    where.push('m.group_id = ?');
    values.push(groupId);
  }
  if (query) {
    where.push(`(m.id = ? OR m.reply_to = ? OR m.from_id = ? OR instr(lower(m.from_name), lower(?)) OR instr(lower(m.text), lower(?)))`);
    values.push(query, query, query, query, query);
  }
  return { where, values };
}

// Both listing and acknowledging use this predicate. An offline broadcast has no delivery row.
function visibleMessages(sessionId: string, incoming: boolean, input: Parameters<'listMessages'> = {}) {
  const { where, values } = messageFilters(input);
  where.push(`(m.group_id = ? OR m.group_id IN (SELECT group_id FROM group_members WHERE session_id = ?))`,
    `(m.from_id = ? OR EXISTS (SELECT 1 FROM deliveries d WHERE d.message_id = m.id AND d.to_id = ? AND d.state <> 'expired')
      OR (m.kind = 'broadcast' AND m.seq > (SELECT broadcast_after FROM group_members
        WHERE session_id = ? AND group_id = m.group_id)))`);
  values.push(systemGroupId, sessionId, sessionId, sessionId, sessionId);
  // Planning requests and final reports are addressed to the originating session itself.
  if (incoming) {
    where.push(`(m.from_id <> ? OR EXISTS (SELECT 1 FROM deliveries d
      WHERE d.message_id = m.id AND d.to_id = ? AND d.state <> 'expired'))`);
    values.push(sessionId, sessionId);
  }
  return { where, values };
}

export type StoredSession = Omit<Session, 'online'>;
type SessionRow = Omit<StoredSession, 'groupIds' | 'skills'> & { groupIds: string; skills: string };
export type Discussion = Pick<Parameters<'broadcast'>, 'threadId' | 'taskId' | 'groupId'>;
type GroupChange = 'createGroup' | 'moveGroup' | 'addGroupMembers' | 'removeGroupMembers';

function decodeSession(row: unknown): StoredSession {
  const session = row as SessionRow;
  return { ...session, groupIds: JSON.parse(session.groupIds), skills: JSON.parse(session.skills) };
}
export type StoredDelivery = Delivery & { messageId: string; generation: string };

export type Online = (id: string) => boolean;
export class Store {
  readonly db: DatabaseSync;
  readonly pageBytes = pageBytes;
  private pendingEvents?: NativeEvent[];
  constructor(path: string, private readonly telemetry?: Pick<NativeTelemetry, 'event'>) {
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;`);
    const schema = this.db.prepare('PRAGMA user_version').get()?.user_version;
    if (schema === 0) this.atomic(() => this.db.exec(`
      CREATE TABLE groups (id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE, version INTEGER NOT NULL);
      CREATE TABLE sessions (id TEXT PRIMARY KEY, adapter_kind TEXT NOT NULL, host_id TEXT NOT NULL, native_id TEXT NOT NULL,
        name TEXT NOT NULL, cwd TEXT, group_id TEXT NOT NULL REFERENCES groups(id), membership_version INTEGER NOT NULL,
        UNIQUE(adapter_kind, host_id, native_id));
      CREATE INDEX sessions_group ON sessions(group_id, name);
      CREATE TABLE messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, group_id TEXT NOT NULL,
        from_id TEXT NOT NULL REFERENCES sessions(id), from_name TEXT NOT NULL, text TEXT NOT NULL, kind TEXT NOT NULL,
        reply_to TEXT REFERENCES messages(id), created_at INTEGER NOT NULL, ask_state TEXT);
      CREATE INDEX messages_group_seq ON messages(group_id, seq);
      CREATE INDEX messages_reply ON messages(reply_to);
      CREATE TABLE deliveries (id TEXT PRIMARY KEY, message_id TEXT NOT NULL REFERENCES messages(id),
        to_id TEXT NOT NULL REFERENCES sessions(id), generation TEXT NOT NULL, state TEXT NOT NULL, source TEXT NOT NULL, detail TEXT);
      CREATE INDEX deliveries_message ON deliveries(message_id);
      CREATE INDEX deliveries_target_state ON deliveries(to_id, state);
      CREATE TABLE operations (scope TEXT NOT NULL, id TEXT NOT NULL, fingerprint TEXT NOT NULL, result TEXT NOT NULL,
        PRIMARY KEY(scope, id));
      CREATE TABLE events (cursor INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, timestamp INTEGER NOT NULL, payload TEXT NOT NULL);
      INSERT INTO groups VALUES ('default', 'default', 1);
      PRAGMA user_version = 1;
    `));
    if (schema === 0 || schema === 1) this.atomic(() => this.db.exec(`
      ALTER TABLE sessions ADD COLUMN offline_since INTEGER;
      ALTER TABLE sessions ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;
      WITH last_presence AS (
        SELECT json_extract(payload, '$.sessionId') AS id, MAX(cursor) AS cursor
        FROM events WHERE type = 'session' AND json_extract(payload, '$.state') IN ('online', 'offline') GROUP BY 1
      )
      UPDATE sessions SET offline_since = events.timestamp
      FROM last_presence JOIN events USING (cursor)
      WHERE sessions.id = last_presence.id AND json_extract(events.payload, '$.state') = 'offline';
      CREATE INDEX sessions_offline ON sessions(offline_since) WHERE archived = 0;
      PRAGMA user_version = 2;
    `));
    if (schema === 0 || schema === 1 || schema === 2) this.atomic(() => {
      this.db.exec(`
        CREATE TABLE group_members (
          session_id TEXT NOT NULL REFERENCES sessions(id), group_id TEXT NOT NULL REFERENCES groups(id),
          PRIMARY KEY (session_id, group_id)
        );
        CREATE INDEX group_members_group ON group_members(group_id, session_id);
        INSERT INTO group_members SELECT id, group_id FROM sessions;
        CREATE INDEX messages_sender_group ON messages(from_id, group_id);
        PRAGMA user_version = 3;
      `);
      let name = 'System';
      let suffix = 1;
      const exists = this.db.prepare('SELECT 1 FROM groups WHERE name = ?');
      while (exists.get(name)) name = `System (${++suffix})`;
      this.db.prepare('INSERT INTO groups VALUES (?, ?, 1)').run(systemGroupId, name);
    });
    // Older memberships have no join timestamp. Only recorded participants can read earlier traffic.
    if (schema === 0 || schema === 1 || schema === 2 || schema === 3) this.atomic(() => this.db.exec(`
      ALTER TABLE group_members ADD COLUMN broadcast_after INTEGER NOT NULL DEFAULT 0;
      UPDATE group_members SET broadcast_after = (SELECT COALESCE(MAX(seq), 0) FROM messages);
      CREATE INDEX messages_waiting ON messages(seq) WHERE ask_state = 'waiting';
      PRAGMA user_version = 4;
    `));
    if (typeof schema === 'number' && schema >= 0 && schema <= 4) this.atomic(() => this.db.exec(`
      CREATE TABLE tasks (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, group_id TEXT NOT NULL REFERENCES groups(id),
        creator_id TEXT NOT NULL REFERENCES sessions(id), assignee_id TEXT REFERENCES sessions(id), title TEXT NOT NULL,
        description TEXT NOT NULL, state TEXT NOT NULL, progress INTEGER NOT NULL DEFAULT 0, note TEXT NOT NULL DEFAULT '',
        result TEXT NOT NULL DEFAULT '', version INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE INDEX tasks_group_seq ON tasks(group_id, seq);
      CREATE TABLE message_reads (session_id TEXT NOT NULL REFERENCES sessions(id), message_id TEXT NOT NULL REFERENCES messages(id),
        read_at INTEGER NOT NULL, PRIMARY KEY(session_id, message_id)) WITHOUT ROWID;
      PRAGMA user_version = 5;
    `));
    if (typeof schema === 'number' && schema >= 0 && schema <= 5) this.atomic(() => this.db.exec(`
      ALTER TABLE sessions ADD COLUMN skills TEXT NOT NULL DEFAULT '[]';
      ALTER TABLE sessions ADD COLUMN capacity INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE tasks ADD COLUMN required_skills TEXT NOT NULL DEFAULT '[]';
      CREATE INDEX tasks_active_worker ON tasks(assignee_id) WHERE state IN ('assigned', 'in_progress', 'review');
      ALTER TABLE messages ADD COLUMN thread_id TEXT REFERENCES messages(id);
      ALTER TABLE messages ADD COLUMN task_id TEXT REFERENCES tasks(id);
      CREATE INDEX messages_thread ON messages(thread_id, seq) WHERE thread_id IS NOT NULL;
      CREATE INDEX messages_task ON messages(task_id, seq) WHERE task_id IS NOT NULL;
      PRAGMA user_version = 6;
    `));
    if (typeof schema === 'number' && schema >= 0 && schema <= 6) this.atomic(() => this.db.exec(`
      CREATE TABLE workflows (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
        group_id TEXT NOT NULL REFERENCES groups(id), creator_id TEXT NOT NULL REFERENCES sessions(id),
        goal TEXT NOT NULL, state TEXT NOT NULL, timeout_ms INTEGER NOT NULL, created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL, summary TEXT NOT NULL DEFAULT '', wake_at INTEGER);
      CREATE INDEX workflows_group_seq ON workflows(group_id, seq);
      CREATE INDEX workflows_wake ON workflows(wake_at) WHERE wake_at IS NOT NULL;
      CREATE TABLE workflow_steps (workflow_id TEXT NOT NULL REFERENCES workflows(id), position INTEGER NOT NULL,
        step_key TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL, required_skills TEXT NOT NULL,
        depends_on TEXT NOT NULL, timeout_ms INTEGER NOT NULL, state TEXT, deadline_at INTEGER,
        task_id TEXT UNIQUE REFERENCES tasks(id), note TEXT, PRIMARY KEY(workflow_id, position)) WITHOUT ROWID;
      PRAGMA user_version = 7;
    `));
    if (typeof schema === 'number' && schema >= 0 && schema <= 7) this.atomic(() => this.db.exec(`
      ALTER TABLE workflow_steps ADD COLUMN max_retries INTEGER NOT NULL DEFAULT 0;
      CREATE TABLE workflow_attempts (workflow_id TEXT NOT NULL REFERENCES workflows(id), step_key TEXT NOT NULL,
        attempt INTEGER NOT NULL, task_id TEXT UNIQUE REFERENCES tasks(id), assignee_id TEXT REFERENCES sessions(id),
        state TEXT NOT NULL, note TEXT NOT NULL, PRIMARY KEY(workflow_id, step_key, attempt)) WITHOUT ROWID;
      CREATE TABLE group_memories (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
        group_id TEXT NOT NULL REFERENCES groups(id), author_id TEXT NOT NULL REFERENCES sessions(id),
        kind TEXT NOT NULL, title TEXT NOT NULL, text TEXT NOT NULL, task_id TEXT REFERENCES tasks(id), created_at INTEGER NOT NULL);
      CREATE INDEX memories_group_seq ON group_memories(group_id, seq);
      PRAGMA user_version = 8;
    `));
    if (typeof schema === 'number' && schema >= 0 && schema <= 8) this.atomic(() => this.db.exec(`
      ALTER TABLE workflows ADD COLUMN budget TEXT;
      ALTER TABLE workflows ADD COLUMN usage TEXT NOT NULL DEFAULT '{"modelCalls":0,"inputTokens":0,"outputTokens":0,"costUsd":0,"unreported":0}';
      UPDATE workflows SET usage = json_set(usage, '$.unreported', 1) WHERE state <> 'planning';
      ALTER TABLE workflows ADD COLUMN worker_profiles TEXT NOT NULL DEFAULT '[]';
      ALTER TABLE workflows ADD COLUMN template_id TEXT;
      ALTER TABLE workflow_steps ADD COLUMN review TEXT;
      ALTER TABLE workflow_steps ADD COLUMN reviewer_id TEXT REFERENCES sessions(id);
      ALTER TABLE workflow_steps ADD COLUMN worker_profile TEXT;
      ALTER TABLE workflow_steps ADD COLUMN reviewer_profile TEXT;
      CREATE INDEX workflow_reviewer ON workflow_steps(reviewer_id) WHERE reviewer_id IS NOT NULL;
      ALTER TABLE workflow_attempts ADD COLUMN reviewer_id TEXT REFERENCES sessions(id);
      ALTER TABLE workflow_attempts ADD COLUMN worker_profile TEXT;
      ALTER TABLE workflow_attempts ADD COLUMN reviewer_profile TEXT;
      CREATE TABLE workflow_templates (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
        group_id TEXT NOT NULL REFERENCES groups(id), creator_id TEXT NOT NULL REFERENCES sessions(id),
        name TEXT NOT NULL, steps TEXT NOT NULL, timeout_ms INTEGER NOT NULL, created_at INTEGER NOT NULL);
      CREATE INDEX templates_group_seq ON workflow_templates(group_id, seq);
      CREATE TABLE worker_jobs (session_id TEXT PRIMARY KEY REFERENCES sessions(id), profile TEXT NOT NULL,
        task_id TEXT NOT NULL REFERENCES tasks(id), review INTEGER NOT NULL, prompt TEXT NOT NULL);
      PRAGMA user_version = 9;
    `));
    if (typeof schema === 'number' && schema >= 0 && schema <= 9) this.atomic(() => this.db.exec(`
      ALTER TABLE workflows ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE tasks ADD COLUMN checkpoint TEXT NOT NULL DEFAULT '';
      CREATE TABLE task_artifacts (task_id TEXT PRIMARY KEY REFERENCES tasks(id), base_commit TEXT NOT NULL, patch TEXT NOT NULL) WITHOUT ROWID;
      ALTER TABLE workflow_steps ADD COLUMN artifact_task_id TEXT REFERENCES task_artifacts(task_id);
      ALTER TABLE workflow_steps ADD COLUMN development_profile TEXT;
      PRAGMA user_version = 10;
    `));
    if (typeof schema === 'number' && schema >= 0 && schema <= 10) this.atomic(() => this.db.exec(`
      CREATE TABLE task_handoffs (task_id TEXT NOT NULL REFERENCES tasks(id), source_version INTEGER NOT NULL,
        from_id TEXT NOT NULL REFERENCES sessions(id), to_id TEXT NOT NULL REFERENCES sessions(id),
        requested_by TEXT NOT NULL REFERENCES sessions(id), created_at INTEGER NOT NULL, checkpoint TEXT NOT NULL,
        evidence_summary TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (task_id, source_version)) WITHOUT ROWID;
      PRAGMA user_version = 11;
    `));
    else if (schema !== 11) throw new Error(`Unsupported Intercom database schema ${schema}`);
  }

  atomic<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    let result: T;
    try {
      result = work();
      this.db.exec('COMMIT');
    } catch (error) {
      this.pendingEvents = undefined;
      this.db.exec('ROLLBACK');
      throw error;
    }
    const events = this.pendingEvents;
    if (events) {
      this.pendingEvents = undefined;
      for (const event of events) this.publish(event);
    }
    return result;
  }

  private publish(event: NativeEvent) {
    try { this.telemetry!.event(event); }
    catch { /* A failed collector must never change the outcome of a committed operation. */ }
  }

  event(type: IntercomEvent['type'], payload: Omit<IntercomEvent, 'cursor' | 'type' | 'timestamp'>,
    sessionId = payload.sessionId) {
    const result = this.db.prepare('INSERT INTO events(type, timestamp, payload) VALUES (?, ?, ?)').run(type, Date.now(), JSON.stringify(payload));
    if (!this.telemetry || (type !== 'message' && type !== 'delivery' && type !== 'ask' && type !== 'task')) return;
    // Keep free-form receipt details and source strings out of the transaction buffer.
    const { messageId, deliveryId, taskId, state } = payload;
    if (!state || this.pendingEvents?.length === maxTelemetryQueue) return;
    const event: NativeEvent = { type, cursor: Number(result.lastInsertRowid), state, messageId, deliveryId, taskId, sessionId,
      checkpoint: type === 'task' && payload.detail === 'checkpoint' };
    if (this.db.isTransaction) (this.pendingEvents ??= []).push(event);
    else this.publish(event);
  }

  events({ after, limit = 100 }: Parameters<'readEvents'>): EventsPage {
    const latest = Number(this.db.prepare('SELECT COALESCE(MAX(cursor), 0) AS latest FROM events').get()?.latest);
    if (after === undefined) return { events: [], cursor: latest, reset: true };
    if (after > latest) return { events: [], cursor: latest, reset: true };
    const events = this.db.prepare('SELECT * FROM events WHERE cursor > ? ORDER BY cursor LIMIT ?').all(after, limit)
      .map(row => ({ ...JSON.parse(String(row.payload)), cursor: Number(row.cursor), type: row.type, timestamp: Number(row.timestamp) }) as IntercomEvent);
    return { events, cursor: events.at(-1)?.cursor ?? after, reset: false };
  }

  lookup(identity: NativeIdentity): StoredSession | undefined {
    const row = this.db.prepare(`SELECT ${sessionColumns} FROM sessions s WHERE adapter_kind = ? AND host_id = ? AND native_id = ?`)
      .get(identity.adapterKind, identity.hostInstanceId, identity.nativeSessionId);
    return row && decodeSession(row);
  }

  bind(identity: NativeIdentity, current?: StoredSession): StoredSession {
    const { adapterKind, hostInstanceId, nativeSessionId, cwd, name } = identity;
    const id = current?.id ?? randomUUID();
    const generatedName = `${adapterKind}-${id.slice(-12)}`;
    if (current) {
      const legacyName = `${adapterKind}-${nativeSessionId.slice(0, 8)}`;
      const existingName = current.name === legacyName ? generatedName : current.name;
      this.db.prepare(`UPDATE groups SET version = version + 1 WHERE id IN (
        SELECT group_id FROM group_members WHERE session_id = ? AND EXISTS (SELECT 1 FROM sessions WHERE id = ? AND archived = 1)
        UNION SELECT ? WHERE EXISTS (SELECT 1 FROM sessions WHERE id = ? AND archived = 1)
      )`).run(id, id, systemGroupId, id);
      this.db.prepare('UPDATE sessions SET name = ?, cwd = ?, offline_since = NULL, archived = 0 WHERE id = ?')
        .run(name ?? existingName, cwd ?? current.cwd, id);
      return this.session(current.id)!;
    }
    const groupId = adapterKind === 'service' ? systemGroupId : defaultGroupId;
    this.db.prepare(`INSERT INTO sessions(id, adapter_kind, host_id, native_id, name, cwd, group_id, membership_version)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1)`)
      .run(id, adapterKind, hostInstanceId, nativeSessionId, name ?? generatedName, cwd ?? null, groupId);
    this.db.prepare(addMember).run(id, groupId);
    this.db.prepare('UPDATE groups SET version = version + 1 WHERE id IN (?, ?)').run(groupId, systemGroupId);
    return this.session(id)!;
  }

  // A durable creator, never a joinable peer. Only dispatch grants membership, in the workflow transaction.
  dashboard(groupId?: string): StoredSession {
    if (groupId) {
      if (groupId === systemGroupId) throw new IntercomError('CROSS_GROUP', 'Choose a business group');
      this.groupInfo(groupId);
      this.db.prepare(`INSERT INTO sessions(id, adapter_kind, host_id, native_id, name, group_id, membership_version, archived, capacity)
        VALUES (?, 'omp', '', ?, ?, ?, 1, 1, 0) ON CONFLICT(id) DO NOTHING`).run(dashboardId, dashboardId, dashboardId, groupId);
      this.db.prepare(`${addMember} ON CONFLICT DO NOTHING`).run(dashboardId, groupId);
    }
    const owner = this.session(dashboardId, true);
    if (!owner) throw new IntercomError('WORKFLOW_FORBIDDEN', 'Only Dashboard workflows can be managed here');
    return owner;
  }

  session(id: string, includeArchived = false): StoredSession | undefined {
    const active = includeArchived ? '' : ' AND s.archived = 0';
    const row = this.db.prepare(`SELECT ${sessionColumns} FROM sessions s WHERE s.id = ?${active}`).get(id);
    return row && decodeSession(row);
  }

  markOffline(now: number, sessionId?: string) {
    if (sessionId === undefined) {
      this.db.prepare('UPDATE sessions SET offline_since = ? WHERE offline_since IS NULL').run(now);
    } else {
      this.db.prepare('UPDATE sessions SET offline_since = ? WHERE id = ?').run(now, sessionId);
    }
  }

  archiveOffline(cutoff: number): boolean {
    const expired = this.db.prepare('UPDATE sessions SET archived = 1 WHERE archived = 0 AND offline_since <= ? RETURNING id').all(cutoff);
    if (!expired.length) return false;
    const groups = new Set([systemGroupId]);
    const memberships = this.db.prepare('SELECT group_id FROM group_members WHERE session_id = ?');
    for (const row of expired) {
      const sessionId = String(row.id);
      this.event('session', { sessionId, state: 'archived' });
      for (const membership of memberships.all(sessionId)) groups.add(String(membership.group_id));
    }
    const updateGroup = this.db.prepare('UPDATE groups SET version = version + 1 WHERE id = ?');
    for (const id of groups) updateGroup.run(id);
    return true;
  }

  sessions(groupId?: string): StoredSession[] {
    const rows = groupId === undefined || groupId === systemGroupId
      ? this.db.prepare(`SELECT ${sessionColumns} FROM sessions s WHERE s.archived = 0 ORDER BY s.name, s.id`).all()
      : this.db.prepare(`SELECT ${sessionColumns} FROM group_members gm JOIN sessions s ON s.id = gm.session_id
        WHERE gm.group_id = ? AND s.archived = 0 ORDER BY s.name, s.id`).all(groupId);
    return rows.map(decodeSession);
  }

  groupInfo(id: string): Omit<Group, 'members'> {
    const row = this.db.prepare('SELECT id, name, version FROM groups WHERE id = ?').get(id) as Omit<Group, 'members'> | undefined;
    if (!row) throw new IntercomError('GROUP_NOT_FOUND', 'Group not found');
    return row;
  }

  group(id: string, online: Online): Group {
    return { ...this.groupInfo(id), members: this.sessions(id).map(session => ({ ...session, online: online(session.id) })) };
  }

  groups(online: Online): Group[] {
    return this.db.prepare('SELECT id FROM groups ORDER BY name, id').all().map(row => this.group(String(row.id), online));
  }

  changeGroup(operation: GroupChange, input: Parameters<GroupChange>, online: Online, check: (id: string, removed: string[]) => void): MoveResult {
    const create = 'name' in input;
    const scope = operation === 'createGroup' || operation === 'moveGroup' ? 'group' : operation;
    const result = this.atomic(() => this.once(scope, input.operationId, input, () => {
      let groupId: string;
      if (create) {
        if (this.db.prepare('SELECT 1 FROM groups WHERE name = ?').get(input.name)) {
          throw new IntercomError('DUPLICATE_GROUP_NAME', `Group already exists: ${input.name}`);
        }
        groupId = randomUUID();
        this.db.prepare('INSERT INTO groups VALUES (?, ?, 1)').run(groupId, input.name);
      } else {
        groupId = input.groupId;
        if (groupId === systemGroupId) throw new IntercomError('SYSTEM_GROUP_READ_ONLY', 'System group membership is managed by Intercom');
        this.groupInfo(groupId);
      }
      const groupsChanged = new Set<string>();
      const add = this.db.prepare(addMember);
      const remove = this.db.prepare('DELETE FROM group_members WHERE session_id = ? AND group_id = ?');
      for (const id of input.sessionIds) {
        const session = this.session(id);
        if (!session) throw new IntercomError('SESSION_NOT_FOUND', 'Session not found', { sessionId: id });
        if (session.adapterKind === 'service') throw new IntercomError('SYSTEM_GROUP_READ_ONLY', 'System services cannot join business groups');
        const expected = input.expectedMembershipVersions?.[id];
        if (expected !== undefined && expected !== session.membershipVersion) {
          throw new IntercomError('MEMBERSHIP_VERSION_CONFLICT', 'Session membership changed', { sessionId: id });
        }
        let next: string[];
        if (operation === 'moveGroup') next = [groupId];
        else if (operation === 'removeGroupMembers') {
          next = session.groupIds.filter(member => member !== groupId);
          if (!next.length) next = [defaultGroupId];
        } else next = [...new Set([...session.groupIds, groupId])];

        const removed = session.groupIds.filter(member => !next.includes(member));
        const added = next.filter(member => !session.groupIds.includes(member));
        if (!removed.length && !added.length) continue;
        if (removed.length) check(id, removed);
        for (const member of removed) {
          remove.run(id, member);
          groupsChanged.add(member);
          this.expireQueuedInGroup(id, member);
          leaveTasks(this, member, id);
        }
        for (const member of added) {
          add.run(id, member);
          groupsChanged.add(member);
        }
        const primary = next.includes(session.groupId) ? session.groupId : next[0];
        this.db.prepare('UPDATE sessions SET group_id = ?, membership_version = membership_version + 1 WHERE id = ?').run(primary, id);
        this.event('session', { sessionId: id, groupId, state: 'membership_changed' });
      }
      for (const id of groupsChanged) this.db.prepare('UPDATE groups SET version = version + 1 WHERE id = ?').run(id);
      if (create || groupsChanged.size) this.event('group', { groupId, state: create ? 'created' : 'updated' });
      return { group: this.group(groupId, online), sessions: input.sessionIds.map(id => ({ ...this.session(id)!, online: online(id) })) };
    }));
    // Older idempotent responses predate secondary groups and scheduling profiles.
    const withGroups = (session: Session) => ({ ...session, groupIds: session.groupIds ?? [session.groupId],
      skills: session.skills ?? [], capacity: session.capacity ?? 0, activeTasks: session.activeTasks ?? 0 });
    return { group: { ...result.group, members: result.group.members.map(withGroups) }, sessions: result.sessions.map(withGroups) };
  }

  private expireQueuedInGroup(sessionId: string, groupId: string): void {
    const rows = this.db.prepare(`SELECT d.id, d.message_id AS messageId FROM deliveries d JOIN messages m ON m.id = d.message_id
      WHERE d.state IN ('queued', 'deferred') AND m.group_id = ? AND (d.to_id = ? OR m.from_id = ?)`).all(groupId, sessionId, sessionId);
    for (const row of rows) this.receipt(String(row.id), String(row.messageId), 'expired', 'daemon', 'Group membership changed');
  }

  contactedService(subscriberId: string, serviceId: string): boolean {
    return this.db.prepare(`SELECT 1 FROM messages m JOIN deliveries d ON d.message_id = m.id
      WHERE m.from_id = ? AND m.group_id = ? AND m.kind IN ('send', 'ask') AND d.to_id = ? LIMIT 1`)
      .get(subscriberId, systemGroupId, serviceId) !== undefined;
  }

  once<T>(scope: string, id: string | undefined, input: unknown, work: () => T): T {
    if (!id) return work();
    // Sort object keys without changing array order so field ordering cannot defeat idempotency.
    const fingerprint = JSON.stringify(input, (_key, value: unknown) => value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value);
    const existing = this.db.prepare('SELECT fingerprint, result FROM operations WHERE scope = ? AND id = ?').get(scope, id);
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw new IntercomError('OPERATION_CONFLICT', 'Operation ID already used with different input');
      return JSON.parse(String(existing.result)) as T;
    }
    const result = work();
    this.db.prepare('INSERT INTO operations VALUES (?, ?, ?, ?)').run(scope, id, fingerprint, JSON.stringify(result));
    return result;
  }

  message(id: string): Message | undefined {
    return this.db.prepare(`SELECT ${messageColumns} FROM messages WHERE id = ?`).get(id) as Message | undefined;
  }

  record(id: string): MessageRecord {
    const message = this.message(id);
    if (!message) throw new IntercomError('MESSAGE_NOT_FOUND', 'Message not found');
    const deliveries = this.db.prepare(`SELECT ${deliveryColumns} FROM deliveries WHERE message_id = ?`).all(id) as unknown as Delivery[];
    return { message, deliveries };
  }

  messageDetail(id: string) {
    const record = this.record(id);
    const { message } = record;
    const related = message.replyTo ? this.message(message.replyTo) : message.kind === 'ask'
      ? this.db.prepare(`SELECT ${messageColumns} FROM messages WHERE reply_to = ?`).get(id) as Message | undefined
      : undefined;
    return related ? { ...record, related } : record;
  }

  discussion({ groupId, threadId, taskId }: Discussion, sessionId?: string): Discussion | undefined {
    if (!threadId && !taskId) return;
    let group: string;
    if (threadId) {
      // A later member can follow a new post without gaining access to the earlier thread starter.
      const { where, values } = sessionId ? visibleMessages(sessionId, false) : messageFilters({});
      where.push(`m.kind = 'broadcast'`, '(m.id = ? OR m.thread_id = ?)');
      const row = this.db.prepare(`SELECT m.group_id, m.task_id, COALESCE(m.thread_id, m.id) AS root
        FROM messages m WHERE ${where.join(' AND ')} LIMIT 1`).get(...values, threadId, threadId);
      if (!row) throw new IntercomError('THREAD_NOT_FOUND', 'Choose a visible group broadcast');
      group = String(row.group_id);
      taskId = row.task_id === null ? undefined : String(row.task_id);
      threadId = taskId ? undefined : String(row.root);
    } else {
      const row = this.db.prepare('SELECT group_id FROM tasks WHERE id = ?').get(taskId!);
      if (!row || (sessionId && !this.db.prepare('SELECT 1 FROM group_members WHERE group_id = ? AND session_id = ?')
        .get(row.group_id, sessionId))) throw new IntercomError('TASK_NOT_FOUND', 'Choose a task in your groups');
      group = String(row.group_id);
    }
    if (groupId && group !== groupId) throw new IntercomError('CROSS_GROUP', 'Discussion belongs to another group');
    return { groupId: group, threadId, taskId };
  }

  private messageScope(input: Parameters<'listMessages'>, sessionId?: string, incoming = false) {
    const filters = sessionId ? visibleMessages(sessionId, incoming, input) : messageFilters(input);
    const discussion = this.discussion(input, sessionId);
    if (discussion?.taskId) {
      filters.where.push('m.task_id = ?');
      filters.values.push(discussion.taskId);
    } else if (discussion?.threadId) {
      filters.where.push('(m.id = ? OR m.thread_id = ?)');
      filters.values.push(discussion.threadId, discussion.threadId);
    }
    return filters;
  }

  listMessages(input: Parameters<'listMessages'>) {
    const { before = Number.MAX_SAFE_INTEGER, limit = 50, view } = input;
    const { where, values } = this.messageScope(input);
    if (view === 'asks') where.push(`m.kind = 'ask'`);
    if (view === 'waiting') where.push(`m.ask_state = 'waiting'`);
    if (view === 'attention') where.push(`(
      (m.ask_state IN ('timed_out', 'cancelled') AND NOT EXISTS (SELECT 1 FROM messages r WHERE r.reply_to = m.id))
      OR EXISTS (SELECT 1 FROM deliveries d WHERE d.message_id = m.id AND d.state IN ('rejected', 'delivery_unknown', 'expired'))
    )`);
    where.push('m.seq < ?');
    const rows = this.db.prepare(`SELECT seq, ${messageColumns} FROM messages m WHERE ${where.join(' AND ')} ORDER BY seq DESC LIMIT ?`)
      .all(...values, before, limit + 1) as unknown as (Message & { seq: number })[];
    const hasMore = rows.length > limit;
    if (hasMore) rows.pop();
    const byId = new Map<string, MessageRecord>();
    for (const { seq, ...message } of rows) byId.set(message.id, { message, deliveries: [] });
    if (byId.size) {
      const deliveries = this.db.prepare(`SELECT message_id, ${deliveryColumns} FROM deliveries
        WHERE message_id IN (${rows.map(() => '?').join(',')}) ORDER BY message_id, rowid`);
      for (const { message_id, ...delivery } of deliveries.iterate(...byId.keys())) {
        byId.get(String(message_id))!.deliveries.push(delivery as unknown as Delivery);
      }
    }
    return { records: [...byId.values()], nextBefore: hasMore ? rows.at(-1)!.seq : null };
  }

  markRead(sessionId: string, messageIds: string[]) {
    const { where, values } = visibleMessages(sessionId, true);
    const rows = this.db.prepare(`INSERT OR IGNORE INTO message_reads(session_id, message_id, read_at)
      SELECT ?, m.id, ? FROM messages m WHERE ${where.join(' AND ')} AND m.id IN (${messageIds.map(() => '?').join(',')})
      RETURNING message_id`).all(sessionId, Date.now(), ...values, ...messageIds);
    for (const row of rows) this.event('read', { sessionId, messageId: String(row.message_id) });
    return { marked: rows.length };
  }

  history(sessionId: string, input: Parameters<'history'> & Parameters<'inbox'>, inbox = false): HistoryPage {
    const { after, before, limit = 20, pendingOnly } = input;
    const forward = after !== undefined;
    const { where, values } = this.messageScope(input, sessionId, inbox || !!pendingOnly);
    if (pendingOnly) where.push(`m.ask_state = 'waiting'`);
    if (inbox && input.unreadOnly !== false) where.push('r.read_at IS NULL');
    where.push(forward ? 'm.seq > ?' : 'm.seq < ?');
    const rows = this.db.prepare(`SELECT m.seq, ${messageColumns}, CASE WHEN m.kind <> 'broadcast' THEN
      (SELECT d.to_id FROM deliveries d WHERE d.message_id = m.id) END AS toSessionId${inbox ? ', r.read_at AS readAt' : ''}
      FROM messages m ${inbox ? 'LEFT JOIN message_reads r ON r.message_id = m.id AND r.session_id = ?' : ''}
      WHERE ${where.join(' AND ')} ORDER BY m.seq ${forward ? 'ASC' : 'DESC'} LIMIT ?`)
      .iterate(...(inbox ? [sessionId] : []), ...values, after ?? before ?? Number.MAX_SAFE_INTEGER, limit + 1);
    const messages: HistoryPage['messages'] = [];
    let cursor = after ?? 0;
    let last = 0;
    let hasMore = false;
    let remaining = pageBytes;
    for (const { seq, ...message } of rows) {
      if (messages.length === limit || (remaining -= Buffer.byteLength(JSON.stringify(message)) + 1) < 0) {
        hasMore = true;
        break;
      }
      last = Number(seq);
      cursor = Math.max(cursor, last);
      messages.push(message as unknown as HistoryPage['messages'][number]);
    }
    return { messages, cursor, nextBefore: !forward && hasMore ? last : null, hasMore };
  }

  createMessage(from: StoredSession, groupId: string, text: string, kind: Message['kind'], replyTo: string | null,
    targets: { id: string; generation?: string }[], discussion?: Discussion): MessageRecord {
    const id = randomUUID();
    this.db.prepare(`INSERT INTO messages(id, group_id, from_id, from_name, text, kind, reply_to, created_at, ask_state, thread_id, task_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, groupId, from.id, from.name, text, kind, replyTo, Date.now(), kind === 'ask' ? 'waiting' : null,
        discussion?.threadId ?? null, discussion?.taskId ?? null);
    this.event('message', { messageId: id, groupId, sessionId: from.id, state: kind });
    const insert = this.db.prepare(`INSERT INTO deliveries VALUES (?, ?, ?, ?, ?, 'daemon', NULL)`);
    for (const target of targets) {
      const deliveryId = randomUUID();
      const state = target.generation ? 'queued' : 'deferred';
      insert.run(deliveryId, id, target.id, target.generation ?? '', state);
      this.event('delivery', { messageId: id, deliveryId, sessionId: target.id, state, source: 'daemon' });
    }
    return this.record(id);
  }

  resumeDeferred(sessionId: string, generation: string): MessageRecord | undefined {
    // An attempted delivery belongs to exactly one connection, even if that connection later fails.
    const row = this.db.prepare(`UPDATE deliveries SET state = 'queued', generation = ? WHERE id = (
      SELECT id FROM deliveries WHERE to_id = ? AND state = 'deferred' ORDER BY rowid LIMIT 1
    ) RETURNING id, message_id`).get(generation, sessionId);
    if (!row) return;
    const messageId = String(row.message_id);
    this.event('delivery', { messageId, deliveryId: String(row.id), sessionId, state: 'queued', source: 'daemon' });
    return this.record(messageId);
  }

  delivery(id: string): StoredDelivery | undefined {
    return this.db.prepare(`SELECT ${deliveryColumns}, message_id AS messageId, generation FROM deliveries WHERE id = ?`).get(id) as StoredDelivery | undefined;
  }

  receipt(id: string, messageId: string, state: Delivery['state'], source: string, detail?: string): Delivery {
    this.db.prepare('UPDATE deliveries SET state = ?, source = ?, detail = ? WHERE id = ?').run(state, source, detail ?? null, id);
    const delivery = this.delivery(id)!;
    this.event('delivery', { messageId, deliveryId: id, state, source, detail }, delivery.toSessionId);
    return delivery;
  }

  finishAsk(messageId: string, state: Exclude<Message['askState'], 'waiting' | null>) {
    const updated = this.db.prepare("UPDATE messages SET ask_state = ? WHERE id = ? AND ask_state = 'waiting' RETURNING from_id")
      .get(state, messageId);
    if (updated) this.event('ask', { messageId, state }, String(updated.from_id));
  }

  pending(sessionId: string) {
    const rows = this.db.prepare(`SELECT ${messageColumns} FROM messages m WHERE m.ask_state = 'waiting'
      AND EXISTS (SELECT 1 FROM deliveries d WHERE d.message_id = m.id AND d.to_id = ?) ORDER BY m.seq`).iterate(sessionId);
    const messages: Message[] = [];
    let remaining = pageBytes;
    for (const row of rows) {
      remaining -= Buffer.byteLength(JSON.stringify(row)) + 1;
      if (remaining < 0) throw new IntercomError('RESPONSE_TOO_LARGE',
        'Read pending asks in pages with intercom_history pendingOnly=true or intercom agy history --pending-only');
      messages.push(row as unknown as Message);
    }
    return messages;
  }

  disconnect(generation?: string) {
    const rows = generation === undefined
      ? this.db.prepare("SELECT id, message_id AS messageId FROM deliveries WHERE state IN ('queued', 'adapter_received')").all()
      : this.db.prepare("SELECT id, message_id AS messageId FROM deliveries WHERE state IN ('queued', 'adapter_received') AND generation = ?").all(generation);
    for (const row of rows) this.receipt(String(row.id), String(row.messageId), 'delivery_unknown', 'daemon', 'Connection ended before host acknowledgement');
    if (generation === undefined) for (const row of this.db.prepare("SELECT id FROM messages WHERE ask_state = 'waiting'").all()) {
      this.finishAsk(String(row.id), 'cancelled');
    }
  }
}
