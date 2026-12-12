import { useCallback, useEffect, useRef, useState } from 'react';
import type { AskState, DeliveryState, Input, Message, MessageRecord, Session } from '../../packages/sdk/index.js';
import { Discussion, Timestamp } from './discussion.js';
import { historyPageSize, loadHistory, sdk, useResource } from './live.js';
import { deliveryLabels, kindLabels } from './message-labels.js';
import { SessionIcon } from './session-icon.js';

const askLabels: Record<AskState, string> = {
  waiting: 'Waiting for reply',
  replied: 'Replied',
  timed_out: 'Timed out',
  cancelled: 'Cancelled',
};

const kindSymbols: Record<Message['kind'], string> = {
  send: '→',
  broadcast: '◎',
  ask: '?',
  reply: '↩',
  late_reply: '↩',
};

type Filters = Pick<Input<'listMessages'>, 'query' | 'view'>;
const views = [
  [undefined, 'All'], ['asks', 'Asks'], ['waiting', 'Waiting'], ['attention', 'Needs attention'],
] as const;

function Preview({ text, query }: { text: string; query?: string }) {
  if (!query) return text;
  const index = text.toLowerCase().indexOf(query.toLowerCase());
  if (index < 0) return text;
  const start = Math.max(0, index - 24, text.lastIndexOf('\n', index - 1) + 1);
  const end = index + query.length;
  return <>{start > 0 && '…'}{text.slice(start, index)}<mark>{text.slice(index, end)}</mark>{text.slice(end)}</>;
}

function MessageKind({ message }: { message: Message }) {
  const label = message.taskId ? 'Task post' : message.threadId ? 'Broadcast reply' : kindLabels[message.kind];
  return (
    <span className="kind-pill" data-kind={message.taskId ? 'task' : message.kind}>
      <span aria-hidden="true">{kindSymbols[message.kind]}</span>
      {label}
    </span>
  );
}

function SenderAvatar({ session, name }: { session?: Session; name: string }) {
  if (session) {
    return (
      <span className="terminal-mark" data-cli={session.adapterKind} aria-hidden="true">
        <SessionIcon kind={session.adapterKind} />
      </span>
    );
  }
  const initial = Array.from(name.trim())[0]?.toUpperCase() ?? '?';
  return <span className="message-avatar" aria-hidden="true">{initial}</span>;
}

function MessageStatus({ record }: { record: MessageRecord }) {
  const counts = new Map<DeliveryState, number>();
  for (const delivery of record.deliveries) {
    counts.set(delivery.state, (counts.get(delivery.state) ?? 0) + 1);
  }
  return (
    <span className="statuses">
      {Object.entries(deliveryLabels).map(([key, label]) => {
        const state = key as DeliveryState;
        const count = counts.get(state);
        return count ? <span className={`badge ${state}`} key={state}>{count} {label}</span> : null;
      })}
      {record.deliveries.length === 0 && <span className="badge">No recipients</span>}
      {record.message.askState && (
        <span className={`badge ${record.message.askState}`}>{askLabels[record.message.askState]}</span>
      )}
    </span>
  );
}

interface HistoryProps {
  groupId?: string;
  groupNames: ReadonlyMap<string, string>;
  sessions: ReadonlyMap<string, Session>;
  revision: number;
  discussionRevision: number;
  messageId: string | null;
  onOpen: (messageId: string | null) => void;
}

export function History({ groupId, groupNames, sessions, revision, discussionRevision, messageId, onOpen }: HistoryProps) {
  const [count, setCount] = useState(historyPageSize);
  const [search, setSearch] = useState('');
  const [filters, setFilters] = useState<Filters>({});
  const query = search.trim() || undefined;
  const filtered = !!(filters.query || filters.view);
  const apply = useCallback((query: string | undefined, view: Filters['view']) => {
    setFilters({ query, view });
    setCount(historyPageSize);
  }, []);
  useEffect(() => {
    if (query === filters.query) return;
    const timer = setTimeout(() => apply(query, filters.view), 200);
    return () => clearTimeout(timer);
  }, [apply, filters, query]);
  const load = useCallback(async () => ({
    filters, page: await loadHistory({ groupId, ...filters }, count),
  }), [filters, groupId, count]);
  const history = useResource(load, revision);
  const page = history.data?.filters === filters ? history.data.page : null;
  const searchBox = useRef<HTMLInputElement>(null);
  function clearFilters() {
    setSearch('');
    apply(undefined, undefined);
    searchBox.current?.focus();
  }
  const heading = useRef<HTMLHeadingElement>(null);
  const [openedMessage, setOpenedMessage] = useState<string | null>(null);
  const openedRow = useRef<HTMLButtonElement>(null);
  const back = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (messageId) back.current?.focus();
    else if (openedMessage) (openedRow.current ?? heading.current)?.focus();
  }, [messageId, openedMessage]);

  return (
    <section className="panel" aria-labelledby="history-heading">
      <header className="panel-heading">
        <div className="panel-title">
          <h2 id="history-heading" ref={heading} tabIndex={-1}>{messageId ? 'Message details' : 'Message history'}</h2>
          {!messageId && <span role="status">
            {page && <span className="panel-count">{page.records.length}{page.nextBefore != null ? '+' : ''}
              <span className="visually-hidden"> messages</span>
            </span>}
          </span>}
        </div>
        {messageId && <button ref={back} type="button" className="button quiet" onClick={() => onOpen(null)}>
          <span aria-hidden="true">←</span> Back to history
        </button>}
        {!messageId && filtered && <button type="button" className="text-button" onClick={clearFilters}>Clear filters</button>}
      </header>
      {messageId ? (
        <MessageDetail key={messageId} {...{ messageId, groupNames, sessions, revision, discussionRevision, onOpen }} />
      ) : (
        <>
          <search className="history-filters" aria-label="Message history">
            <label className="field-label" htmlFor="message-search">
              <span className="visually-hidden">Search messages by text, sender or ID</span>
              <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7">
                <circle cx="8" cy="8" r="5.75" /><path d="m12.5 12.5 5 5" strokeLinecap="round" />
              </svg>
              <input type="search" id="message-search" name="query" ref={searchBox} value={search}
                placeholder="Search text, sender or ID" autoComplete="off" autoCorrect="off" spellCheck={false}
                maxLength={256} onChange={event => setSearch(event.target.value)} />
            </label>
            <div className="segmented" role="group" aria-label="Filter messages">
              {views.map(([view, label]) => (
                <button key={label} type="button" aria-pressed={filters.view === view}
                  onClick={() => apply(query, view)}>{label}</button>
              ))}
            </div>
            {filters.view === 'attention' && <p>Unanswered timeouts and cancellations, plus rejected, expired or unconfirmed deliveries.</p>}
          </search>
          {history.error && (
            <div className="notice" role="alert">
              <span>{history.error}</span>
              <button className="button quiet" type="button" onClick={history.refresh}>Retry</button>
            </div>
          )}
          {page ? (
            page.records.length ? (
              <ol className="history-list" aria-label="Messages, newest first">
                {page.records.map(record => {
                  const sender = sessions.get(record.message.fromSessionId);
                  const recipient = record.message.kind !== 'broadcast' && record.deliveries[0]?.toSessionId;
                  const scopeName = groupNames.get(record.message.groupIdAtAccept) ?? record.message.groupIdAtAccept;
                  return (
                    <li key={record.message.id}>
                      <button className="message-row" type="button" ref={openedMessage === record.message.id ? openedRow : undefined}
                        onClick={() => { setOpenedMessage(record.message.id); onOpen(record.message.id); }}>
                        <SenderAvatar session={sender} name={record.message.fromName} />
                        <span className="message-row-body">
                          <span className="message-row-heading">
                            <span className="message-sender">{record.message.fromName}</span>
                            {recipient && <span className="message-recipient">→ {sessions.get(recipient)?.name ?? recipient}</span>}
                            <Timestamp value={record.message.createdAt} />
                          </span>
                          <span className="message-meta">
                            <MessageKind message={record.message} />
                            {!groupId && <span className="group-chip">{scopeName}</span>}
                          </span>
                          <span className="message-preview"><Preview text={record.message.text} query={filters.query} /></span>
                          <MessageStatus record={record} />
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ol>
            ) : filtered ? (
              <div className="empty-state">
                <p>{filters.view === 'waiting' && !filters.query ? 'No asks waiting for a reply' : 'No matching messages'}</p>
                <button type="button" className="text-button" onClick={clearFilters}>Show all messages</button>
              </div>
            ) : (
              <div className="empty-state">
                <span className="empty-icon message-icon" aria-hidden="true" />
                <p>No messages yet</p>
                <p>{groupId ? 'Messages sent in this group will appear here.' : 'Messages between joined sessions will appear here.'}</p>
              </div>
            )
          ) : history.loading && <p className="empty-state" role="status">Loading messages…</p>}
          {page?.nextBefore != null && (
            <footer className="panel-footer">
              <button className="button quiet" type="button" disabled={history.loading} onClick={() => setCount(count + historyPageSize)}>
                Load older messages
              </button>
            </footer>
          )}
        </>
      )}
    </section>
  );
}

type MessageDetailProps = Pick<HistoryProps, 'groupNames' | 'sessions' | 'revision' | 'discussionRevision' | 'onOpen'> & { messageId: string };

function MessageDetail({ messageId, groupNames, sessions, revision, discussionRevision, onOpen }: MessageDetailProps) {
  const load = useCallback(() => sdk.getMessage({ messageId }), [messageId]);
  const detail = useResource(load, revision);
  const record = detail.data;
  const sender = record ? sessions.get(record.message.fromSessionId) : undefined;
  const related = record?.related;
  const scopeName = record ? (groupNames.get(record.message.groupIdAtAccept) ?? record.message.groupIdAtAccept) : '';

  return (
    <div className="message-detail">
      {detail.error && (
        <div className="notice" role="alert">
          <span>{detail.error}</span>
          <button className="button quiet" type="button" onClick={detail.refresh}>Retry</button>
        </div>
      )}
      {record ? (
        <>
          <div className="detail-card-head">
            <SenderAvatar session={sender} name={record.message.fromName} />
            <div className="detail-head-text">
              <div className="detail-heading">
                <h3 title={record.message.fromSessionId}>{record.message.fromName}</h3>
                <Timestamp value={record.message.createdAt} />
              </div>
              <div className="message-meta">
                <MessageKind message={record.message} />
                <span className="group-chip">{scopeName}</span>
              </div>
            </div>
          </div>
          <p className="message-meta">Message ID <code>{record.message.id}</code></p>
          <p className="message-body">{record.message.text}</p>
          {record.message.kind === 'broadcast' && (
            <Discussion kind={record.message.taskId ? 'task' : 'broadcast'}
              id={record.message.taskId ?? record.message.threadId ?? messageId}
              groupName={scopeName} messageId={messageId} revision={discussionRevision} />
          )}
          {record.message.askState && (
            <p><span className={`badge ${record.message.askState}`}>{askLabels[record.message.askState]}</span></p>
          )}
          {related && (
            <section className="related-message" aria-label="Linked message">
              <div className="detail-heading">
                <strong>{record.message.replyTo ? 'Original ask' : kindLabels[related.kind]} · {related.fromName}</strong>
                <Timestamp value={related.createdAt} />
              </div>
              <p>{related.text}</p>
              <button type="button" className="text-button" onClick={() => onOpen(related.id)}>
                {record.message.replyTo ? 'View original message' : 'View reply details'} <span aria-hidden="true">→</span>
              </button>
            </section>
          )}
          <h4>Delivery status</h4>
          {record.deliveries.length ? (
            <ul className="deliveries">
              {record.deliveries.map(delivery => {
                const target = sessions.get(delivery.toSessionId);
                return (
                  <li key={delivery.id}>
                    <div className="delivery-heading">
                      <strong title={delivery.toSessionId}>{target?.name ?? delivery.toSessionId}</strong>
                      <span className={`badge ${delivery.state}`}>{deliveryLabels[delivery.state]}</span>
                    </div>
                    <p className="message-meta">{delivery.source}</p>
                    {delivery.readAt != null && <p className="message-meta">Marked read <Timestamp value={delivery.readAt} /></p>}
                    {delivery.detail && <p className="delivery-detail">{delivery.detail}</p>}
                  </li>
                );
              })}
            </ul>
          ) : <p className="message-meta">No recipients</p>}
        </>
      ) : detail.loading && <p className="empty-state" role="status">Loading message…</p>}
    </div>
  );
}
