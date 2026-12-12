import { useId, useRef, useState, type FormEvent } from 'react';
import { dashboardId, defaultGroupId, IntercomError, systemGroupId, type Input, type Session, type Workflow, type WorkflowStep } from '../../packages/sdk/index.js';
import { errorMessage, sdk } from './live.js';

interface Controls {
  sessions: ReadonlyMap<string, Session>;
  refresh: () => void;
  announce: (message: string) => void;
}

// Reuse the request ID if the response was lost. Editing the command starts a new operation.
function useCommand(refresh: Controls['refresh']) {
  const previous = useRef<{ key: string; clientRequestId: string } | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  async function run<T, R>(send: (input: T & { clientRequestId: string }) => Promise<R>, input: T, done: (result: R) => void) {
    if (pending) return;
    const key = JSON.stringify(input);
    const request = previous.current?.key === key ? previous.current : { key, clientRequestId: crypto.randomUUID() };
    previous.current = request;
    setPending(true);
    setError('');
    try {
      const result = await send({ ...input, clientRequestId: request.clientRequestId });
      previous.current = null;
      done(result);
    } catch (reason) {
      if (reason instanceof IntercomError && reason.code !== 'HTTP_ERROR') previous.current = null;
      setError(errorMessage(reason));
    } finally {
      setPending(false);
      refresh();
    }
  }
  return { run, pending, error };
}

function skillList(value: string) {
  return value.split(',').map(skill => skill.trim().toLowerCase()).filter(Boolean);
}

function AgentSelect({ sessions, groupId, skills, exclude, name, disabled }: Pick<Controls, 'sessions'> & {
  groupId: string; skills: string[]; exclude?: string | null; name: string; disabled: boolean;
}) {
  const id = useId();
  const [chosen, setChosen] = useState(exclude ? '' : 'auto');
  const candidates = [...sessions.values()].filter(s => s.id !== exclude && s.online && s.adapterKind !== 'service'
    && s.groupIds.includes(groupId) && s.activeTasks < s.capacity && skills.every(skill => s.skills.includes(skill)));
  const stale = chosen && chosen !== 'auto' && !candidates.some(s => s.id === chosen);
  return (
    <label className="field-label" htmlFor={id}>{exclude ? 'New assignee' : 'Assignee'}
      <select id={id} name={name} value={stale ? '' : chosen} required={!!exclude || !!stale} disabled={disabled}
        onChange={event => setChosen(event.target.value)}>
        {(exclude || stale) && <option value="" disabled>{stale ? 'Unavailable — choose again' : candidates.length ? 'Choose an agent' : 'No available agent'}</option>}
        {!exclude && <option value="auto">{candidates.length ? 'Auto-match' : 'Auto-match · wait for capacity'}</option>}
        {candidates.map(s => <option value={s.id} key={s.id}>{s.name} · {s.adapterKind} · {s.id.slice(0, 8)} · {s.capacity - s.activeTasks} free</option>)}
      </select>
    </label>
  );
}

interface ComposerProps extends Pick<Controls, 'sessions' | 'refresh'> {
  groupId?: string;
  groupNames: ReadonlyMap<string, string>;
  onCreated: (workflow: Workflow) => void;
  onCancel: () => void;
}

function Assignment({ index, groupId, sessions, multiple, remove }: Pick<Controls, 'sessions'> & {
  index: number; groupId: string; multiple: boolean; remove: () => void;
}) {
  const id = useId();
  const [skills, setSkills] = useState('');
  return (
    <fieldset className="assignment">
      <legend>Assignment {index + 1}</legend>
      <div className="dispatch-fields">
        <label className="field-label" htmlFor={`${id}-title`}>Deliverable{!multiple && ' (optional)'}
          <input id={`${id}-title`} name="title" required={multiple} maxLength={200} placeholder={multiple ? 'What should this agent produce?' : 'Complete the goal'} />
        </label>
        <label className="field-label" htmlFor={`${id}-skills`}>Skills (optional)
          <input id={`${id}-skills`} name="skills" value={skills} onChange={event => setSkills(event.target.value)} placeholder="code, testing" />
        </label>
        <AgentSelect sessions={sessions} groupId={groupId} skills={skillList(skills)} name="assignee" disabled={false} />
        {multiple && <button type="button" className="button quiet" onClick={remove} aria-label={`Remove assignment ${index + 1}`}>Remove</button>}
      </div>
    </fieldset>
  );
}

export function WorkflowComposer({ groupId, groupNames, sessions, onCreated, onCancel, refresh }: ComposerProps) {
  const id = useId();
  const [group, setGroup] = useState(groupId ?? defaultGroupId);
  const [rows, setRows] = useState([0]);
  const nextRow = useRef(1);
  const { run, pending, error } = useCommand(refresh);
  function dispatch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const titles = form.getAll('title');
    const skills = form.getAll('skills');
    const agents = form.getAll('assignee');
    const assignments = titles.map((title, index) => ({
      title: String(title).trim() || (titles.length === 1 ? 'Complete the goal' : ''),
      requiredSkills: skillList(String(skills[index])),
      assigneeId: agents[index] === 'auto' ? undefined : String(agents[index]),
    }));
    const maxCostUsd = Number(form.get('cost')) || undefined;
    const maxModelCalls = Number(form.get('calls')) || undefined;
    const budget = maxCostUsd || maxModelCalls ? { maxCostUsd, maxModelCalls } : undefined;
    void run(sdk.dispatchWorkflow, { groupId: group, goal: String(form.get('goal')), assignments, budget,
      timeoutMs: Number(form.get('minutes')) * 60000 }, onCreated);
  }
  return (
    <form className="workflow-composer" onSubmit={dispatch}>
      <fieldset disabled={pending}>
        <legend>New workflow</legend>
        <div className="dispatch-head">
          <label className="field-label" htmlFor={`${id}-group`}>Business group
            <select id={`${id}-group`} value={group} onChange={event => setGroup(event.target.value)} disabled={!!groupId} required>
              {[...groupNames].map(([key, name]) => key !== systemGroupId && <option value={key} key={key}>{name}</option>)}
            </select>
          </label>
          <label className="field-label" htmlFor={`${id}-goal`}>Goal
            <textarea id={`${id}-goal`} name="goal" placeholder="What should the team achieve?" required maxLength={4096} rows={2} />
          </label>
        </div>
        <p>Assignments run in parallel. Auto-match waits for an online agent with every listed skill and a free slot. You review each result.</p>
        {rows.map((row, index) => <Assignment key={row} index={index} groupId={group} sessions={sessions} multiple={rows.length > 1}
          remove={() => setRows(rows.filter(item => item !== row))} />)}
        <button className="button quiet" type="button" disabled={rows.length >= 12} onClick={() => setRows([...rows, nextRow.current++])}>Add assignment</button>
        <div className="dispatch-fields limits">
          <label className="field-label" htmlFor={`${id}-minutes`}>Minutes per attempt
            <input type="number" id={`${id}-minutes`} name="minutes" required min={1} max={1440} defaultValue={30} />
          </label>
          <label className="field-label" htmlFor={`${id}-calls`}>Model call limit (optional)
            <input type="number" id={`${id}-calls`} name="calls" min={1} max={1000000} />
          </label>
          <label className="field-label" htmlFor={`${id}-cost`}>Cost limit in USD (optional)
            <input type="number" id={`${id}-cost`} name="cost" min="0.000000001" max={1000000} step="any" />
          </label>
        </div>
        <p>Waiting and review count toward the deadline. Limits apply across assignments and require agents to report usage.</p>
        {error && <p className="feedback error" role="alert">{error}</p>}
        <div className="workflow-actions">
          <button className="button primary" type="submit">{pending ? 'Dispatching…' : 'Dispatch workflow'}</button>
          <button className="button quiet" type="button" onClick={onCancel}>Cancel</button>
        </div>
      </fieldset>
    </form>
  );
}

export function StopWorkflow({ workflowId, refresh, announce }: Pick<Controls, 'refresh' | 'announce'> & { workflowId: string }) {
  const [confirm, setConfirm] = useState(false);
  const { run, pending, error } = useCommand(refresh);
  return (
    <div className="workflow-actions workflow-stop">
      {!confirm ? <button type="button" className="button quiet" onClick={() => setConfirm(true)}>Stop workflow</button> : <>
        <span>Cancel all unfinished assignments?</span>
        <button type="button" className="button" disabled={pending} onClick={() => void run(sdk.stopWorkflow, { workflowId }, () => announce('Workflow stopped.'))}>Confirm stop</button>
        <button type="button" className="button quiet" disabled={pending} onClick={() => setConfirm(false)}>Keep running</button>
      </>}
      {error && <p className="feedback error" role="alert">{error}</p>}
    </div>
  );
}

export function StepControls({ workflow, step, sessions, refresh, announce }: Controls & { workflow: Workflow; step: WorkflowStep }) {
  const id = useId();
  const { pending, error, run } = useCommand(refresh);
  const { taskId, taskVersion, attempt } = step;
  const { budget, usage } = workflow;
  const lastAttempt = attempt >= 3;
  const atLimit = (budget?.maxCostUsd != null && usage.costUsd >= budget.maxCostUsd)
    || (budget?.maxModelCalls != null && usage.modelCalls >= budget.maxModelCalls);
  if (step.state === 'review' && step.reviewerId === dashboardId && taskId && taskVersion) {
    const final = lastAttempt || atLimit;
    const decide = (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const approve = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'accept';
      const note = String(new FormData(event.currentTarget).get('note')).trim();
      const command: Omit<Input<'reviewWorkflowStep'>, 'clientRequestId'> = {
        taskId, version: taskVersion, action: approve ? 'accept' : 'return', note: note || undefined,
      };
      void run(sdk.reviewWorkflowStep, command, () => announce(`${step.title} · ${approve ? 'Approved' : final ? 'Rejected' : 'Returned with feedback'}.`));
    };
    return (
      <form className="workflow-decision" onSubmit={decide}>
        <label className="field-label" htmlFor={id}>Feedback (required to {final ? 'reject' : 'return'})
          <textarea id={id} name="note" required maxLength={4096} rows={2} disabled={pending} />
        </label>
        {final && <p className="budget-warning">{lastAttempt ? 'Last attempt.' : 'Budget reached.'} Rejecting will fail this work without another attempt.</p>}
        <div className="workflow-actions">
          <button type="submit" value="accept" formNoValidate className="button primary" disabled={pending}>Approve result</button>
          <button type="submit" value="return" className="button quiet" disabled={pending}>{final ? 'Reject result' : 'Return for changes'}</button>
        </div>
        {error && <p className="feedback error" role="alert">{error}</p>}
      </form>
    );
  }
  if (step.state !== 'assigned' && step.state !== 'in_progress') return null;
  if (lastAttempt) return <p>Last attempt · no further reassignment.</p>;
  if (step.state === 'in_progress' && (budget?.maxModelCalls || budget?.maxCostUsd)) {
    return <p>Reassignment unavailable: interrupting metered work would leave usage unknown.</p>;
  }
  return (
    <form className="workflow-actions" onSubmit={event => {
      event.preventDefault();
      const assigneeId = String(new FormData(event.currentTarget).get('assignee'));
      void run(sdk.reassignWorkflowStep, { workflowId: workflow.id, revision: workflow.revision,
        reassign: { stepKey: step.key, attempt, assigneeId } }, () => announce(`${step.title} · Reassigned.`));
    }}>
      <AgentSelect sessions={sessions} skills={step.requiredSkills} groupId={workflow.groupId} exclude={step.assigneeId} name="assignee" disabled={pending} />
      <button className="button quiet" type="submit" disabled={pending}>Reassign</button>
      <span>Uses attempt {attempt + 1} of 3. The last checkpoint carries over.</span>
      {error && <p className="feedback error" role="alert">{error}</p>}
    </form>
  );
}
