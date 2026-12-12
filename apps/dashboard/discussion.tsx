import { useCallback, useEffect, useRef } from 'react';
import type { Message } from '../../packages/sdk/index.js';
import { sdk, useResource } from './live.js';

const pageSize = 20;
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export function Timestamp({ value }: { value: number }) {
  const date = new Date(value);
  return <time dateTime={date.toISOString()}>{dateFormat.format(date)}</time>;
}

interface DiscussionProps {
  kind: 'task' | 'broadcast';
  id: string;
  groupName: string;
  revision: number;
  messageId?: string;
}

interface Conversation {
  posts: Message[];
  nextBefore: number | null;
}

// Posts are immutable. On refresh, read back to the last seen post, even after a burst.
async function readPosts(scope: { taskId: string } | { threadId: string }, current: Conversation | null, older: boolean): Promise<Conversation> {
  let before = older ? current?.nextBefore ?? undefined : undefined;
  const latest = older ? undefined : current?.posts.at(-1);
  const posts: Message[] = [];
  for (;;) {
    const page = await sdk.listMessages({ ...scope, before, limit: pageSize });
    for (const { message } of page.records) {
      if (current && message.id === latest?.id) {
        if (!posts.length) return current;
        return { ...current, posts: current.posts.concat(posts.reverse()) };
      }
      posts.push(message);
    }
    if (!latest || page.nextBefore === null) {
      posts.reverse();
      return { posts: older && current ? posts.concat(current.posts) : posts, nextBefore: page.nextBefore };
    }
    before = page.nextBefore;
  }
}

export function Discussion({ kind, id, groupName, revision, messageId }: DiscussionProps) {
  const conversation = useRef<Conversation | null>(null);
  const older = useRef(false);
  // A live event must refresh the newest posts even if an older page failed to load.
  useEffect(() => { older.current = false; }, [revision]);
  const load = useCallback(async () => {
    const scope = kind === 'task' ? { taskId: id } : { threadId: id };
    const page = await readPosts(scope, conversation.current, older.current);
    conversation.current = page;
    older.current = false;
    return page;
  }, [kind, id]);
  const { data, loading, error, refresh } = useResource(load, revision);
  const Heading = messageId ? 'h4' : 'h3';
  const title = kind === 'task' ? 'Task discussion' : 'Broadcast discussion';
  return (
    <section className="discussion" data-scope={kind}>
      <div className="detail-heading">
        <Heading>{title}</Heading>
        {data && <span className="panel-count">
          {data.posts.length}{data.nextBefore !== null ? '+' : ''} {data.posts.length === 1 ? 'post' : 'posts'}
        </span>}
      </div>
      <p className="message-meta">{groupName} · {kind === 'task' ? 'Task' : 'Thread'} ID <code>{id}</code></p>
      {error && <div className="notice" role="alert">
        <span>{error}</span>
        <button className="button quiet" type="button" onClick={refresh} disabled={loading}>
          Retry discussion<span className="visually-hidden"> for {title} {id}</span>
        </button>
      </div>}
      {!data && loading && <p className="discussion-hint" role="status">Loading discussion…</p>}
      {data?.nextBefore != null && !error && (
        <button className="text-button" type="button" disabled={loading} onClick={() => {
          older.current = true;
          refresh();
        }}>Load older posts<span className="visually-hidden"> for {title} {id}</span></button>
      )}
      {data && (data.posts.length ? (
        <ol className="discussion-posts" role="list" aria-label={`${title}, oldest first`}>
          {data.posts.map(post => (
            <li key={post.id} aria-current={post.id === messageId ? 'true' : undefined}>
              <div className="detail-heading">
                <strong>{post.fromName}</strong>
                <Timestamp value={post.createdAt} />
              </div>
              <p>{post.text}</p>
            </li>
          ))}
        </ol>
      ) : <p className="discussion-hint">No posts yet. Group members can start the discussion by broadcasting with this {kind === 'task' ? 'task' : 'thread'} ID.</p>)}
      {data?.posts.length === 1 && kind === 'broadcast' && <p className="discussion-hint">No replies yet.</p>}
    </section>
  );
}
