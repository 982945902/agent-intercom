import { useCallback, useState } from 'react';
import type { Session, Task } from '../../packages/sdk/index.js';
import { Discussion } from './discussion.js';
import { sdk, useResource } from './live.js';

const pageSize = 25;
const stateLabels: Record<Task['state'], string> = {
  open: 'Open',
  assigned: 'Assigned',
  in_progress: 'In progress',
  review: 'In review',
  done: 'Done',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

interface TasksProps {
  groupId?: string;
  groupNames: ReadonlyMap<string, string>;
  sessions: ReadonlyMap<string, Session>;
  revision: number;
  discussionRevision: number;
}

export function Tasks({ groupId, groupNames, sessions, revision, discussionRevision }: TasksProps) {
  const [state, setState] = useState<Task['state']>();
  const [count, setCount] = useState(pageSize);
  const load = useCallback(async () => {
    // Refresh older rows too, since a state change can move a task out of the filter.
    const tasks: Task[] = [];
    let nextBefore: number | null = null;
    do {
      const page = await sdk.listTasks({ groupId, state, before: nextBefore ?? undefined, limit: Math.min(100, count - tasks.length) });
      tasks.push(...page.tasks);
      nextBefore = page.nextBefore;
    } while (nextBefore !== null && tasks.length < count);
    return { state, tasks, nextBefore };
  }, [groupId, state, count]);
  const resource = useResource(load, revision);
  const page = resource.data?.state === state ? resource.data : null;

  return (
    <section className="panel tasks-panel" aria-labelledby="tasks-heading">
      <header className="panel-heading">
        <div className="panel-title">
          <h2 id="tasks-heading" tabIndex={-1}>Tasks</h2>
          <span role="status">
            {page && <span className="panel-count">{page.tasks.length}{page.nextBefore != null ? '+' : ''}
              <span className="visually-hidden"> tasks</span>
            </span>}
          </span>
        </div>
        <label className="field-label" htmlFor="task-state">
          <span className="visually-hidden">Filter tasks by state</span>
          <select id="task-state" value={state ?? ''} onChange={event => {
            setState((event.target.value || undefined) as Task['state'] | undefined);
            setCount(pageSize);
          }}>
            <option value="">All states</option>
            {Object.entries(stateLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
      </header>
      {resource.error && (
        <div className="notice" role="alert">
          <span>{resource.error}</span>
          <button type="button" className="button quiet" onClick={resource.refresh}>Retry tasks</button>
        </div>
      )}
      {!page && resource.loading && <p className="empty-state" role="status">Loading tasks…</p>}
      {page && (page.tasks.length ? (
        <ol className="task-list" aria-label="Tasks, newest first">
          {page.tasks.map(task => (
            <li key={task.id}>
              <TaskRow task={task} sessions={sessions} groupName={groupNames.get(task.groupId) ?? task.groupId}
                showGroup={!groupId} discussionRevision={discussionRevision} />
            </li>
          ))}
        </ol>
      ) : (
        <div className="empty-state">
          <p>{state ? 'No tasks match this state' : groupId ? 'No tasks in this group yet' : 'No tasks yet'}</p>
        </div>
      ))}
      {page?.nextBefore != null && (
        <footer className="panel-footer">
          <button className="button quiet" type="button" disabled={resource.loading} onClick={() => setCount(count + pageSize)}>
            Load older tasks
          </button>
        </footer>
      )}
    </section>
  );
}

interface TaskRowProps extends Pick<TasksProps, 'sessions' | 'discussionRevision'> {
  task: Task;
  groupName: string;
  showGroup: boolean;
}

function TaskRow({ task, groupName, showGroup, sessions, discussionRevision }: TaskRowProps) {
  const [expanded, setExpanded] = useState(false);
  const creator = sessions.get(task.creatorId)?.name ?? task.creatorId;
  const owner = task.assigneeId ? sessions.get(task.assigneeId)?.name ?? task.assigneeId : 'Unassigned';
  return (
    <details className="task-row" onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary>
        <span className="task-summary">
          <strong>{task.title}</strong>
          <span>{showGroup && <span className="group-chip">{groupName}</span>}{owner}</span>
          {task.requiredSkills.length > 0 && <span>Required skills · {task.requiredSkills.join(', ')}</span>}
        </span>
        <span className={`badge ${task.state}`}>{stateLabels[task.state]}</span>
        <span className="task-progress">
          <progress max={100} value={task.progress} aria-label={`Progress for ${task.title}`} />
          {task.progress}%
        </span>
      </summary>
      <dl className="task-details">
        <dt>Task ID</dt><dd><code>{task.id}</code></dd>
        <dt>Created by</dt><dd>{creator}</dd>
        <dt>Assignee</dt><dd>{owner}</dd>
        {task.description && <><dt>Description</dt><dd>{task.description}</dd></>}
        {task.note && <><dt>Note</dt><dd>{task.note}</dd></>}
        {task.checkpoint && <><dt>Checkpoint</dt><dd>{task.checkpoint}</dd></>}
        {task.artifactAvailable && <><dt>Code patch</dt><dd>Available via <code>intercom_task_artifact</code> with this task ID</dd></>}
        {task.result && <><dt>Result</dt><dd>{task.result}</dd></>}
      </dl>
      {expanded && <Discussion kind="task" id={task.id} groupName={groupName} revision={discussionRevision} />}
    </details>
  );
}
