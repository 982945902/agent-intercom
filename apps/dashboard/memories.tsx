import { useCallback, useEffect, useState } from 'react';
import type { GroupMemory, Session } from '../../packages/sdk/index.js';
import { Timestamp } from './discussion.js';
import { sdk, useResource } from './live.js';

const pageSize = 20;
const kindLabels: Record<GroupMemory['kind'], string> = {
  decision: 'Decision', finding: 'Finding', result: 'Task result',
};

interface MemoriesProps {
  groupId?: string;
  groupNames: ReadonlyMap<string, string>;
  sessions: ReadonlyMap<string, Session>;
  revision: number;
}

export function Memories({ groupId, groupNames, sessions, revision }: MemoriesProps) {
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState<GroupMemory['kind']>();
  const [count, setCount] = useState(pageSize);
  useEffect(() => {
    if (query === search.trim()) return;
    const timer = setTimeout(() => {
      setQuery(search.trim());
      setCount(pageSize);
    }, 200);
    return () => clearTimeout(timer);
  }, [search, query]);
  const load = useCallback(async () => {
    const memories: GroupMemory[] = [];
    let nextBefore: number | null = null;
    do {
      const page = await sdk.listMemories({ groupId, kind, query: query || undefined,
        before: nextBefore ?? undefined, limit: Math.min(200, count - memories.length) });
      memories.push(...page.memories);
      nextBefore = page.nextBefore;
    } while (nextBefore !== null && memories.length < count);
    return { query, kind, memories, nextBefore };
  }, [groupId, kind, query, count]);
  const resource = useResource(load, revision);
  const page = resource.data?.query === query && resource.data.kind === kind ? resource.data : null;

  return (
    <section className="panel memories-panel" aria-labelledby="memories-heading">
      <header className="panel-heading">
        <div className="panel-title">
          <h2 id="memories-heading" tabIndex={-1}>Group memory</h2>
          <span role="status">
            {page && <span className="panel-count">{page.memories.length}{page.nextBefore != null ? '+' : ''}
              <span className="visually-hidden"> saved entries</span>
            </span>}
          </span>
        </div>
        <label className="field-label" htmlFor="memory-kind">
          <span className="visually-hidden">Filter memories by kind</span>
          <select id="memory-kind" value={kind ?? ''} onChange={event => {
            setKind((event.target.value || undefined) as GroupMemory['kind'] | undefined);
            setCount(pageSize);
          }}>
            <option value="">All kinds</option>
            {Object.entries(kindLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
      </header>
      <search className="history-filters" aria-label="Group memory">
        <label className="field-label" htmlFor="memory-search">
          <span className="visually-hidden">Search memories by title, text or ID</span>
          <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7">
            <circle cx="8" cy="8" r="5.75" /><path d="m12.5 12.5 5 5" strokeLinecap="round" />
          </svg>
          <input type="search" id="memory-search" value={search} maxLength={256} autoComplete="off" autoCorrect="off"
            spellCheck={false} placeholder="Search title, text or ID" onChange={event => setSearch(event.target.value)} />
        </label>
      </search>
      {resource.error && <div className="notice" role="alert">
        <span>{resource.error}</span>
        <button type="button" className="button quiet" onClick={resource.refresh}>Retry</button>
      </div>}
      {!page && resource.loading && <p className="feedback" role="status">Loading memories…</p>}
      {page && (page.memories.length ? (
        <ol className="task-list" aria-label="Saved memories, newest first">
          {page.memories.map(memory => (
            <li key={memory.id}>
              <details className="task-row">
                <summary>
                  <span className="task-summary">
                    <strong>{memory.title}</strong>
                    <span>{!groupId && <span className="group-chip">{groupNames.get(memory.groupId) ?? memory.groupId}</span>}
                      {sessions.get(memory.authorId)?.name ?? memory.authorId} · <Timestamp value={memory.createdAt} />
                    </span>
                  </span>
                  <span className="kind-pill" data-kind={memory.kind}>{kindLabels[memory.kind]}</span>
                </summary>
                <dl className="task-details">
                  <dt>{kindLabels[memory.kind]}</dt><dd>{memory.text}</dd>
                  {memory.taskId && <><dt>Task ID</dt><dd><code>{memory.taskId}</code></dd></>}
                  <dt>Saved by</dt><dd><code>{memory.authorId}</code></dd>
                  <dt>Memory ID</dt><dd><code>{memory.id}</code></dd>
                </dl>
              </details>
            </li>
          ))}
        </ol>
      ) : <p className="feedback">{query || kind ? 'No matching memories' : 'Save a decision, finding or completed task result with intercom_save_memory.'}</p>)}
      {page?.nextBefore != null && <footer className="panel-footer">
        <button className="button quiet" type="button" disabled={resource.loading} onClick={() => setCount(count + pageSize)}>
          Load older memories
        </button>
      </footer>}
    </section>
  );
}
