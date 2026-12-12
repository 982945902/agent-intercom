import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { dashboardId, type Results, type Session, type Workflow, type WorkflowStep } from '../../packages/sdk/index.js';
import { Timestamp } from './discussion.js';
import { sdk, useResource } from './live.js';
import { StepControls, StopWorkflow, WorkflowComposer } from './workflow-controls.js';
import './workflow-graph.css';

const pageSize = 10;
const stateLabels: Record<Workflow['state'], string> = {
  planning: 'Planning',
  running: 'Running',
  done: 'Done',
  failed: 'Failed',
  cancelled: 'Cancelled',
};
const stepLabels: Record<WorkflowStep['state'], string> = {
  blocked: 'Blocked on dependencies',
  waiting: 'Waiting for a worker',
  assigned: 'Assigned',
  in_progress: 'In progress',
  review: 'In review',
  done: 'Done',
  failed: 'Failed',
  timed_out: 'Timed out',
  skipped: 'Skipped',
  cancelled: 'Cancelled',
};

interface WorkflowsProps {
  groupId?: string;
  groupNames: ReadonlyMap<string, string>;
  sessions: ReadonlyMap<string, Session>;
  revision: number;
}

export function Workflows({ groupId, groupNames, sessions, revision }: WorkflowsProps) {
  const [state, setState] = useState<Workflow['state']>();
  const [count, setCount] = useState(pageSize);
  const [composing, setComposing] = useState(false);
  const [created, setCreated] = useState<string>();
  const [notice, announce] = useState('');
  const launch = useRef<HTMLButtonElement>(null);
  const load = useCallback(async () => {
    // Refresh the whole visible range as workflows enter or leave the selected state.
    const workflows: Workflow[] = [];
    let nextBefore: number | null = null;
    do {
      const page = await sdk.listWorkflows({ groupId, state, before: nextBefore ?? undefined, limit: Math.min(50, count - workflows.length) });
      workflows.push(...page.workflows);
      nextBefore = page.nextBefore;
    } while (nextBefore !== null && workflows.length < count);
    return { state, workflows, nextBefore };
  }, [groupId, state, count]);
  const resource = useResource(load, revision);
  const page = resource.data?.state === state ? resource.data : null;

  return (
    <section className="panel workflows-panel" aria-labelledby="workflows-heading">
      <header className="panel-heading">
        <div className="panel-title">
          <h2 id="workflows-heading" tabIndex={-1}>Workflows</h2>
          <span role="status">
            {page && <span className="panel-count">{page.workflows.length}{page.nextBefore != null ? '+' : ''}
              <span className="visually-hidden"> workflows</span>
            </span>}
          </span>
        </div>
        <button className="button primary" type="button" ref={launch} disabled={composing || !groupNames.size}
          aria-expanded={composing} onClick={() => { announce(''); setComposing(true); }}>New workflow</button>
        <label className="field-label" htmlFor="workflow-state">
          <span className="visually-hidden">Filter workflows by state</span>
          <select id="workflow-state" value={state ?? ''} onChange={event => {
            setState((event.target.value || undefined) as Workflow['state'] | undefined);
            setCount(pageSize);
          }}>
            <option value="">All states</option>
            {Object.entries(stateLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
      </header>
      {composing && <WorkflowComposer groupId={groupId} groupNames={groupNames} sessions={sessions} refresh={resource.refresh}
        onCancel={() => { setComposing(false); requestAnimationFrame(() => launch.current?.focus()); }}
        onCreated={workflow => {
          setState(undefined);
          setComposing(false);
          setCreated(workflow.id);
          announce(`Dispatched ${workflow.steps.length} ${workflow.steps.length === 1 ? 'assignment' : 'assignments'} to ${groupNames.get(workflow.groupId)}.`);
        }} />}
      <div role="status">{notice && <p className="feedback success">{notice}</p>}</div>
      {resource.error && (
        <div className="notice" role="alert">
          <span>{resource.error}</span>
          <button type="button" className="button quiet" onClick={resource.refresh}>Retry workflows</button>
        </div>
      )}
      {!page && resource.loading && <p className="feedback" role="status">Loading workflows…</p>}
      {page && page.workflows.length > 0 && <VisibleUsage workflows={page.workflows} />}
      {page && (page.workflows.length ? (
        <ol className="workflow-list" aria-label="Workflows, newest first">
          {page.workflows.map(workflow => (
            <li key={workflow.id}>
              <WorkflowRow workflow={workflow} sessions={sessions} created={created === workflow.id}
                refresh={resource.refresh} announce={announce}
                groupName={groupId ? undefined : groupNames.get(workflow.groupId) ?? workflow.groupId} />
            </li>
          ))}
        </ol>
      ) : state && <p className="feedback">No workflows match this state</p>)}
      {page?.nextBefore != null && (
        <footer className="panel-footer">
          <button className="button quiet" type="button" disabled={resource.loading} onClick={() => setCount(count + pageSize)}>
            Load older workflows
          </button>
        </footer>
      )}
    </section>
  );
}

type Template = Results['listWorkflowTemplates']['templates'][number];

export function WorkflowTemplates({ groupId, groupNames, sessions, revision }: WorkflowsProps) {
  const [count, setCount] = useState(pageSize);
  const load = useCallback(async () => {
    const templates: Template[] = [];
    let nextBefore: number | null = null;
    do {
      const page = await sdk.listWorkflowTemplates({ groupId, before: nextBefore ?? undefined, limit: Math.min(50, count - templates.length) });
      templates.push(...page.templates);
      nextBefore = page.nextBefore;
    } while (nextBefore !== null && templates.length < count);
    return { templates, nextBefore };
  }, [groupId, count]);
  const { data, error, loading, refresh } = useResource(load, revision);
  return (
    <section className="panel templates-panel" aria-labelledby="templates-heading">
      <header className="panel-heading">
        <div className="panel-title">
          <h2 id="templates-heading" tabIndex={-1}>Workflow templates</h2>
          <span role="status">
            {data && <span className="panel-count">{data.templates.length}{data.nextBefore != null ? '+' : ''}
              <span className="visually-hidden"> templates</span>
            </span>}
          </span>
        </div>
      </header>
      {error && <div className="notice" role="alert">
        <span>{error}</span>
        <button type="button" className="button quiet" onClick={refresh}>Retry templates</button>
      </div>}
      {!data && loading && <p className="feedback">Loading templates…</p>}
      {data && (data.templates.length ? (
        <ul className="task-list" role="list" aria-label="Reusable workflow plans">
          {data.templates.map(template => (
            <li key={template.id}>
              <details className="task-row" data-template={template.id}>
                <summary>
                  <span className="task-summary">
                    <strong>{template.name}</strong>
                    <span>{template.creatorId ? <>
                      {!groupId && <span className="group-chip">{groupNames.get(template.groupId) ?? template.groupId}</span>}
                      Saved by {sessions.get(template.creatorId)?.name ?? template.creatorId} · <Timestamp value={template.createdAt} />
                    </> : 'Built-in'}</span>
                  </span>
                  <span className="kind-pill">{template.steps.length} {template.steps.length === 1 ? 'step' : 'steps'}</span>
                </summary>
                <dl className="task-details">
                  <dt>Template ID</dt><dd><code>{template.id}</code></dd>
                  <dt>Timeout</dt><dd>{duration(template.timeoutMs)}</dd>
                </dl>
                <ol className="workflow-steps" aria-label={`Steps for ${template.name}`}>
                  {template.steps.map(step => (
                    <li key={step.key}>
                      <div className="step-heading"><code>{step.key}</code><strong>{step.title}</strong></div>
                      <div className="step-meta">
                        <Requirements step={step} />
                        {step.maxRetries != null && <span>Automatic retry limit · {step.maxRetries}</span>}
                      </div>
                      {step.description && <p>{step.description}</p>}
                    </li>
                  ))}
                </ol>
              </details>
            </li>
          ))}
        </ul>
      ) : <p className="feedback">No workflow templates available</p>)}
      {data?.nextBefore != null && <footer className="panel-footer">
        <button className="button quiet" type="button" disabled={loading} onClick={() => setCount(count + pageSize)}>
          Load more templates
        </button>
      </footer>}
    </section>
  );
}

function Requirements({ step }: { step: Template['steps'][number] | WorkflowStep }) {
  return <>
    {!!step.dependsOn?.length && <span>Depends on · <code>{step.dependsOn.join(', ')}</code></span>}
    {!!step.requiredSkills?.length && <span>Required skills · {step.requiredSkills.join(', ')}</span>}
    {step.developmentProfile && <span>Development profile · <code>{step.developmentProfile}</code></span>}
    {step.review && <>
      <span>Review required · {'previousAttempts' in step
        ? `${revisionCount(step)} of ${step.review.maxRevisions} revisions used`
        : `Revision limit · ${step.review.maxRevisions ?? 1}`}</span>
      {!!step.review.requiredSkills?.length && <span>Reviewer skills · {step.review.requiredSkills.join(', ')}</span>}
    </>}
  </>;
}

function duration(ms: number) {
  if (ms < 1000) return `${ms} ms`;
  const hours = Math.floor(ms / 3_600_000);
  const minutes = Math.floor(ms / 60_000) % 60;
  const seconds = ms % 60_000 / 1000;
  return `${hours ? `${hours}h ` : ''}${minutes ? `${minutes}m ` : ''}${seconds ? `${seconds}s` : ''}`.trim();
}

const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 8 });
const smallestDisplayedCost = 1e-8;

function cost(value: number) {
  return value > 0 && value < smallestDisplayedCost ? `<${dollars.format(smallestDisplayedCost)}` : dollars.format(value);
}

function VisibleUsage({ workflows }: { workflows: Workflow[] }) {
  let usd = 0, calls = 0, missing = 0;
  for (const { usage } of workflows) {
    usd += usage.costUsd;
    calls += usage.modelCalls;
    missing += usage.unreported;
  }
  return <div className="visible-usage">
    <span>Reported for {workflows.length} loaded {workflows.length === 1 ? 'workflow' : 'workflows'}</span>
    <strong>{cost(usd)} USD</strong>
    <span>{calls} model {calls === 1 ? 'call' : 'calls'}</span>
    {missing > 0 && <span className="budget-warning">Partial · {missing} {missing === 1 ? 'update' : 'updates'} missing usage</span>}
  </div>;
}

function BudgetValue({ value, limit, format }: { value: number; limit?: number; format: (n: number) => string }) {
  return <dd>
    <strong>{format(value)}</strong>{limit != null && <> of {format(limit)}
      {value >= limit && <span className="budget-warning"> · {value > limit ? 'Over budget' : 'Limit reached'}</span>}
    </>}
  </dd>;
}

function ElapsedTime({ workflow }: { workflow: Workflow }) {
  const live = workflow.state === 'planning' || workflow.state === 'running';
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [live]);
  const elapsed = Math.max(0, (live ? now : workflow.updatedAt) - workflow.createdAt);
  return <BudgetValue value={elapsed} limit={workflow.budget?.maxDurationMs} format={duration} />;
}

function WorkflowUsage({ workflow }: { workflow: Workflow }) {
  const { budget, usage } = workflow;
  const partial = usage.unreported > 0;
  return (
    <div className="workflow-usage">
      <h3>Usage and budgets</h3>
      {partial && <p className="budget-warning">
        Partial totals · {usage.unreported} {usage.unreported === 1 ? 'update' : 'updates'} with unreported usage.
        Calls, tokens and cost include reported usage only.
      </p>}
      <dl>
        <div><dt>Elapsed time</dt><ElapsedTime workflow={workflow} /></div>
        <div>
          <dt>{partial ? 'Reported model calls' : 'Model calls'}</dt>
          <BudgetValue value={usage.modelCalls} limit={budget?.maxModelCalls} format={String} />
        </div>
        <div>
          <dt>{partial ? 'Reported cost' : 'Cost'} (USD)</dt>
          <BudgetValue value={usage.costUsd} limit={budget?.maxCostUsd} format={cost} />
        </div>
        <div>
          <dt>{partial ? 'Reported tokens' : 'Tokens'}</dt>
          <dd><strong>{usage.inputTokens + usage.outputTokens}</strong> · {usage.inputTokens} input · {usage.outputTokens} output</dd>
        </div>
      </dl>
    </div>
  );
}

type Attempt = WorkflowStep | WorkflowStep['previousAttempts'][number];

function AttemptOwners({ attempt, sessions }: { attempt: Attempt; sessions: WorkflowsProps['sessions'] }) {
  const { assigneeId, workerProfile, reviewerId, reviewerProfile } = attempt;
  return <>
    <span>Assignee · {assigneeId ? sessions.get(assigneeId)?.name ?? assigneeId : 'Unassigned'}</span>
    {workerProfile && <span>Worker profile · <code>{workerProfile}</code></span>}
    {reviewerId && <span>Reviewer · {sessions.get(reviewerId)?.name ?? reviewerId}</span>}
    {reviewerProfile && <span>Reviewer profile · <code>{reviewerProfile}</code></span>}
  </>;
}

function revisionCount(step: WorkflowStep) {
  return step.previousAttempts.reduce((total, attempt) => total + Number(attempt.state === 'returned'), 0);
}

interface WorkflowRowProps extends Pick<WorkflowsProps, 'sessions'> {
  workflow: Workflow;
  groupName?: string;
  created: boolean;
  refresh: () => void;
  announce: (message: string) => void;
}

function WorkflowRow({ workflow, groupName, sessions, created, refresh, announce }: WorkflowRowProps) {
  const { goal, state, steps } = workflow;
  const graphId = useId();
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<string>();
  const row = useRef<HTMLDetailsElement>(null);
  const managed = workflow.creatorId === dashboardId && state === 'running';
  useEffect(() => {
    if (!created || !row.current) return;
    row.current.open = true;
    row.current.querySelector('summary')?.focus();
  }, [created]);
  const done = steps.reduce((total, step) => total + Number(step.state === 'done'), 0);
  const inReview = steps.reduce((total, step) => total + Number(step.state === 'review'), 0);
  const creator = sessions.get(workflow.creatorId)?.name ?? workflow.creatorId;
  return (
    <details className="workflow-row" ref={row} onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>
        <span className="task-summary">
          <strong>{goal}</strong>
          <span>{groupName && <span className="group-chip">{groupName}</span>}Created by {creator}</span>
          <span>Reported · {cost(workflow.usage.costUsd)}{workflow.usage.unreported > 0 && ' · Partial'}</span>
          {inReview > 0 && <span className={managed ? 'budget-warning' : undefined}>{inReview} {inReview === 1 ? 'step' : 'steps'} {managed ? 'awaiting your review' : 'in review'}</span>}
        </span>
        <span className={`badge ${state}`}>{stateLabels[state]}</span>
        <span className="workflow-progress">
          {steps.length ? <>
            <progress max={steps.length} value={done} aria-label={`Completed steps for ${goal}`} />
            {done}/{steps.length} done
          </> : state === 'planning' ? 'Awaiting plan' : 'No steps'}
        </span>
      </summary>
      <dl className="task-details">
        <dt>Workflow ID</dt><dd><code>{workflow.id}</code></dd>
        {workflow.templateId && <><dt>Template ID</dt><dd><code>{workflow.templateId}</code></dd></>}
        <dt>Plan revision</dt><dd>{workflow.revision}</dd>
        <dt>Worker profiles</dt><dd>{workflow.workerProfiles.length ? workflow.workerProfiles.join(', ') : 'None enabled'}</dd>
        {state === 'planning' && <>
          <dt>Plan pending</dt><dd>Waiting for {creator} to submit steps by <Timestamp value={workflow.createdAt + workflow.timeoutMs} /></dd>
        </>}
        {workflow.summary && <><dt>Summary</dt><dd>{workflow.summary}</dd></>}
      </dl>
      {open && <WorkflowUsage workflow={workflow} />}
      {open && managed && <StopWorkflow workflowId={workflow.id} refresh={refresh} announce={announce} />}
      {open && steps.length > 0 && <WorkflowGraph id={graphId} steps={steps} sessions={sessions} selected={selected} onSelect={setSelected} />}
      {steps.length > 0 && <ol className="workflow-steps" aria-label="Workflow steps">
        {steps.map(step => (
          <li key={step.key} id={`${graphId}-detail-${step.key}`} tabIndex={-1} aria-current={selected === step.key ? 'step' : undefined}>
            <div className="step-heading">
              <code>{step.key}</code>
              <strong>{step.title}</strong>
              <StepStatus step={step} />
              <a className="task-link" href={`#${graphId}-node-${step.key}`} onClick={() => setSelected(step.key)}>
                Show in graph<span className="visually-hidden"> · {step.key}</span>
              </a>
            </div>
            <div className="step-meta">
              <AttemptOwners attempt={step} sessions={sessions} />
              {step.state === 'review' && !step.reviewerId && <span>Waiting for a reviewer</span>}
              <span>Attempt {step.attempt} of 3</span>
              <span>Retries used · {step.previousAttempts.filter(a => a.state !== 'returned' && a.state !== 'reassigned').length}</span>
              <span>Automatic retry limit · {step.maxRetries}</span>
              <Requirements step={step} />
              {step.deadlineAt != null && <span>Deadline · <Timestamp value={step.deadlineAt} /></span>}
              {step.taskId && <span>Task ID · <code>{step.taskId}</code></span>}
            </div>
            {step.description && <p>{step.description}</p>}
            {step.note && <p><strong>Last note</strong> · {step.note}</p>}
            {step.checkpoint && <p><strong>Checkpoint</strong> · {step.checkpoint}</p>}
            {step.artifactTaskId && <p><strong>Code patch</strong> · <code>intercom_task_artifact</code> · Task ID <code>{step.artifactTaskId}</code></p>}
            {step.previousAttempts.length > 0 && (
              <ol className="step-attempts" aria-label={`Previous attempts for ${step.key}`}>
                {step.previousAttempts.map(previous => (
                  <li key={previous.attempt}>
                    <div className="step-meta">
                      <strong>Attempt {previous.attempt}</strong>
                      <span className={`badge ${previous.state}`}>
                        {previous.state === 'offline' ? 'Offline' : previous.state === 'returned' ? 'Returned'
                          : previous.state === 'reassigned' ? 'Reassigned' : stepLabels[previous.state]}
                      </span>
                      <AttemptOwners attempt={previous} sessions={sessions} />
                      {previous.taskId && <span>Task ID · <code>{previous.taskId}</code></span>}
                    </div>
                    {previous.note && <p>{previous.state === 'returned' && <strong>Review feedback · </strong>}{previous.note}</p>}
                  </li>
                ))}
              </ol>
            )}
            {step.result && <p><strong>{step.state === 'review' ? 'Submitted result' : 'Result'}</strong> · {step.result}</p>}
            {managed && <StepControls key={step.taskId ?? step.key} workflow={workflow} step={step} sessions={sessions}
              refresh={refresh} announce={announce} />}
          </li>
        ))}
      </ol>}
    </details>
  );
}

function StepStatus({ step, compact }: { step: WorkflowStep; compact?: boolean }) {
  const label = compact && step.state === 'blocked' ? 'Blocked'
    : compact && step.state === 'waiting' ? 'Waiting'
    : step.state === 'done' && step.review ? 'Approved' : stepLabels[step.state];
  return <span className={`badge ${step.state}`}>{label}{step.state === 'in_progress' && ` · ${step.progress}%`}</span>;
}

interface GraphNode {
  step: WorkflowStep;
  parents: GraphNode[];
  children: GraphNode[];
  level: number;
  x: number;
  y: number;
  lane: number;
}

const nodeWidth = 160;
const nodeHeight = 116;
const columnGap = 56;
const rowGap = 16;
const rem = (units: number) => `${units / 16}rem`;

function layoutGraph(steps: WorkflowStep[]) {
  const byKey = new Map<string, GraphNode>();
  for (const step of steps) {
    byKey.set(step.key, { step, parents: [], children: [], level: -1, x: 0, y: 0, lane: 0 });
  }
  for (const node of byKey.values()) {
    for (const key of node.step.dependsOn) {
      const parent = byKey.get(key)!;
      node.parents.push(parent);
      parent.children.push(node);
    }
  }

  // Plans are validated DAGs. Place each join after its deepest parent, regardless of plan order.
  const columns: GraphNode[][] = [];
  function place(node: GraphNode): number {
    if (node.level < 0) {
      node.level = 1 + Math.max(-1, ...node.parents.map(place));
      (columns[node.level] ??= []).push(node);
    }
    return node.level;
  }
  for (const node of byKey.values()) place(node);

  // Edges spanning multiple columns share a lane per source above the intervening cards.
  let top = 0;
  for (const node of byKey.values()) {
    if (node.children.some(child => child.level > node.level + 1)) {
      node.lane = top + 6;
      top += 12;
    }
  }
  const rows = Math.max(...columns.map(column => column.length));
  const parentCenter = (node: GraphNode) => node.parents.reduce((sum, parent) => sum + parent.y, 0) / node.parents.length;
  for (const [level, column] of columns.entries()) {
    if (level) column.sort((a, b) => parentCenter(a) - parentCenter(b));
    const offset = Math.min(1, (rows - column.length) / 2);
    for (const [row, node] of column.entries()) {
      node.x = level * (nodeWidth + columnGap);
      node.y = top + (row + offset) * (nodeHeight + rowGap);
    }
  }
  const width = columns.length * (nodeWidth + columnGap) - columnGap;
  const height = top + rows * (nodeHeight + rowGap) - rowGap;
  return { byKey, nodes: columns.flat(), width, height };
}

function tracePath(start: GraphNode | undefined, direction: 'parents' | 'children') {
  const path = new Set<GraphNode>();
  if (start) path.add(start);
  for (const node of path) for (const next of node[direction]) path.add(next);
  return path;
}

function connector(from: GraphNode, to: GraphNode) {
  const x = from.x + nodeWidth;
  const y = from.y + nodeHeight / 2;
  const end = to.x - 3;
  const target = to.y + nodeHeight / 2;
  const route = to.level === from.level + 1
    ? `C${x + 28} ${y} ${end - 28} ${target} ${end} ${target}`
    : `H${x + 14} Q${x + 22} ${y} ${x + 22} ${y - 8} V${from.lane + 8} Q${x + 22} ${from.lane} ${x + 30} ${from.lane}
       H${end - 30} Q${end - 22} ${from.lane} ${end - 22} ${from.lane + 8} V${target - 8} Q${end - 22} ${target} ${end - 14} ${target} H${end}`;
  return `M${x} ${y} ${route} M${end - 6} ${target - 4} L${end} ${target} l-6 4`;
}

interface WorkflowGraphProps {
  id: string;
  steps: WorkflowStep[];
  sessions: WorkflowsProps['sessions'];
  selected: string | undefined;
  onSelect: (key: string | undefined) => void;
}

function WorkflowGraph({ id, steps, sessions, selected, onSelect }: WorkflowGraphProps) {
  const { nodes, byKey, width, height } = layoutGraph(steps);
  const current = selected ? byKey.get(selected) : undefined;
  const upstream = tracePath(current, 'parents');
  const downstream = tracePath(current, 'children');
  return (
    <figure className="workflow-graph">
      <figcaption>
        <h3 id={`${id}-heading`}>Dependency graph</h3>
        Select a step to trace its prerequisites and downstream steps. Arrows point to dependent steps.
      </figcaption>
      <div className="graph-viewport" role="region" aria-labelledby={`${id}-heading`} tabIndex={0}>
        <div className="graph-canvas" style={{ width: rem(width), height: rem(height) }}>
          <svg aria-hidden="true" viewBox={`0 0 ${width} ${height}`}>
            {nodes.map(to => to.parents.map(from => (
              <path key={from.step.key} data-from={from.step.key} data-to={to.step.key} d={connector(from, to)}
                data-path={(upstream.has(from) && upstream.has(to)) || (downstream.has(from) && downstream.has(to))} />
            )))}
          </svg>
          {nodes.map(node => {
            const { step } = node;
            const revisions = revisionCount(step);
            const profile = step.state === 'review' ? step.reviewerProfile : step.workerProfile;
            const relation = node === current ? 'selected' : upstream.has(node) ? 'upstream' : downstream.has(node) ? 'downstream' : undefined;
            return (
              <button key={step.key} type="button" className="graph-node" id={`${id}-node-${step.key}`}
                data-step={step.key} data-relation={relation} aria-pressed={node === current}
                aria-controls={`${id}-detail-${step.key}`} onClick={() => onSelect(node === current ? undefined : step.key)}
                style={{ left: rem(node.x), top: rem(node.y), width: rem(nodeWidth), height: rem(nodeHeight) }}>
                <code>{step.key}</code>
                <strong>{step.title}</strong>
                <StepStatus step={step} compact />
                <span className="graph-attempt">
                  {revisions ? `Revision ${revisions}` : `Attempt ${step.attempt}`}
                  {profile ? ` · ${profile}` : step.state === 'review' && !step.reviewerId ? ' · Awaiting reviewer' : ''}
                </span>
                <span className="visually-hidden">
                  {relation && ` ${relation}. `}{step.dependsOn.length ? `Depends on ${step.dependsOn.join(', ')}` : 'No dependencies'}
                </span>
              </button>
            );
          })}
        </div>
      </div>
      <div role="status" className="graph-selection">
        {current && <>
          <a className="task-link" href={`#${id}-detail-${selected}`}>View step details</a>
          <span>{upstream.size - 1} upstream · {downstream.size - 1} downstream</span>
          <strong>{selected} · {current.step.title}</strong>
          <AttemptOwners attempt={current.step} sessions={sessions} />
        </>}
      </div>
    </figure>
  );
}
