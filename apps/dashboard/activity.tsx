import { useEffect, useRef, useState, type CSSProperties } from 'react';
import type { DeliveryState, IntercomEvent, Message, Session } from '../../packages/sdk/index.js';
import { deliveryLabels, kindLabels } from './message-labels.js';
import { cliNames, SessionIcon } from './session-icon.js';

const recentMessages = 3;

interface Route {
  id: string;
  to: string;
  state: DeliveryState;
}

export interface ActivityMessage {
  id: string;
  from: string;
  kind: Message['kind'];
  routes: Route[];
}

export function updateActivity(current: ActivityMessage[], events: IntercomEvent[], groupId: string, since: number) {
  let next = current;
  for (const event of events) {
    const { messageId, sessionId, state, deliveryId } = event;
    if (!messageId || !state) continue;
    if (event.type === 'message' && event.groupId === groupId && event.timestamp >= since && sessionId && Object.hasOwn(kindLabels, state)) {
      next = [{ id: messageId, from: sessionId, kind: state as Message['kind'], routes: [] },
        ...next.slice(0, recentMessages - 1)];
    } else if (event.type === 'delivery' && deliveryId && Object.hasOwn(deliveryLabels, state)) {
      const index = next.findIndex(message => message.id === messageId);
      if (index === -1) continue;
      const message = next[index];
      const routeIndex = message.routes.findIndex(route => route.id === deliveryId);
      if (routeIndex !== -1) {
        const routes = message.routes.with(routeIndex, { ...message.routes[routeIndex], state: state as DeliveryState });
        next = next.with(index, { ...message, routes });
      } else if ((state === 'queued' || state === 'deferred') && sessionId) {
        const routes: Route[] = [...message.routes, { id: deliveryId, to: sessionId, state }];
        next = next.with(index, { ...message, routes });
      }
    }
  }
  return next;
}

interface Point {
  x: number;
  y: number;
}

function layout(sessions: Session[], width: number) {
  const nodes = sessions.toSorted((a, b) => Number(b.online) - Number(a.online) || a.id.localeCompare(b.id));
  const count = nodes.length;
  const columns = Math.max(2, Math.min(7, Math.floor(width / 124)));
  const useOrbit = count <= (width < 480 ? 5 : 8);
  const rows = Math.ceil(count / columns);
  const height = useOrbit ? (count < 3 ? 236 : 320) : Math.max(320, rows * 104 + 28);
  const centerX = width / 2;
  const centerY = height / 2 - 10;
  const radiusX = Math.max(40, Math.min(width / 2 - 74, 320));
  const radiusY = Math.max(40, height / 2 - 58);
  const positions = new Map<string, Point>();
  nodes.forEach((session, index) => {
    if (count === 1) positions.set(session.id, { x: centerX, y: centerY });
    else if (useOrbit) {
      const angle = Math.PI * 2 * index / count - (count === 2 ? Math.PI : Math.PI / 2);
      positions.set(session.id, { x: centerX + radiusX * Math.cos(angle), y: centerY + radiusY * Math.sin(angle) });
    } else {
      const row = Math.floor(index / columns);
      const column = index % columns;
      const rowSize = Math.min(columns, count - row * columns);
      positions.set(session.id, { x: centerX + (column - (rowSize - 1) / 2) * width / columns, y: centerY + (row - (rows - 1) / 2) * 104 });
    }
  });
  return { nodes, positions, height, useOrbit, centerX, centerY, radiusX, radiusY };
}

function curveGeometry(from: Point, to: Point) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const length = Math.hypot(dx, dy);
  if (length < 52) return undefined;
  const nx = dx / length;
  const ny = dy / length;
  const startOffset = 23;
  const endOffset = 25;
  const x1 = from.x + nx * startOffset;
  const y1 = from.y + ny * startOffset;
  const x2 = to.x - nx * endOffset;
  const y2 = to.y - ny * endOffset;
  const bend = Math.min(34, length * 0.14);
  const cx = (x1 + x2) / 2 - ny * bend;
  const cy = (y1 + y2) / 2 + nx * bend;
  const d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`;
  const tx = x2 - cx;
  const ty = y2 - cy;
  const angle = Math.atan2(ty, tx) * 180 / Math.PI;
  return { d, endX: x2, endY: y2, angle };
}

function estimateLabelWidth(label: string) {
  let units = 0;
  for (const ch of label) {
    units += /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(ch) ? 11.5 : 6.8;
  }
  return Math.max(46, Math.min(138, Math.round(units + 16)));
}

interface ActivityProps {
  messages: ActivityMessage[];
  sessions: Session[];
  paused: boolean;
  onToggle: () => void;
  onOpen: (id: string) => void;
}

export function GroupActivity({ messages, sessions, paused, onToggle, onOpen }: ActivityProps) {
  const sky = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(720);
  const [hoveredId, setHoveredId] = useState<string | null>(null);

  useEffect(() => {
    const element = sky.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.max(144, entry.contentRect.width)));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const { nodes, positions, height, useOrbit, centerX, centerY, radiusX, radiusY } = layout(sessions, width);
  const names = new Map(sessions.map(session => [session.id, session.name]));
  const edges = new Map<string, Route & { from: string; path: NonNullable<ReturnType<typeof curveGeometry>> }>();
  const packets = messages.flatMap(message => message.routes.flatMap(route => {
    const from = positions.get(message.from);
    const to = positions.get(route.to);
    if (!from || !to) return [];
    const path = curveGeometry(from, to);
    if (!path) return [];
    const edgeId = `${message.from}/${route.to}`;
    if (!edges.has(edgeId)) edges.set(edgeId, { ...route, from: message.from, path });
    return [{ id: route.id, path }];
  }));

  // Subtle ambient constellation links connecting online peers in small groups
  const onlineNodes = nodes.filter(session => session.online);
  const meshLinks: { id: string; a: string; b: string; from: Point; to: Point }[] = [];
  if (useOrbit && onlineNodes.length >= 2 && onlineNodes.length <= 8) {
    if (onlineNodes.length <= 5) {
      for (let i = 0; i < onlineNodes.length; i++) {
        for (let j = i + 1; j < onlineNodes.length; j++) {
          const a = onlineNodes[i];
          const b = onlineNodes[j];
          meshLinks.push({ id: `${a.id}:${b.id}`, a: a.id, b: b.id, from: positions.get(a.id)!, to: positions.get(b.id)! });
        }
      }
    } else {
      for (let i = 0; i < onlineNodes.length; i++) {
        const a = onlineNodes[i];
        const b = onlineNodes[(i + 1) % onlineNodes.length];
        meshLinks.push({ id: `${a.id}:${b.id}`, a: a.id, b: b.id, from: positions.get(a.id)!, to: positions.get(b.id)! });
      }
    }
  }

  const latest = messages.find(message => message.routes.length);
  const receipts = new Map<DeliveryState, number>();
  for (const route of latest?.routes ?? []) receipts.set(route.state, (receipts.get(route.state) ?? 0) + 1);
  const onlineCount = onlineNodes.length;

  return (
    <section className="panel activity" aria-labelledby="activity-heading" data-paused={paused}>
      <header className="panel-heading">
        <div className="panel-title">
          <h2 id="activity-heading">Session topology</h2>
          <span className="panel-count">{onlineCount}/{sessions.length} online</span>
        </div>
        <button type="button" className="button quiet activity-motion-control" onClick={onToggle}>
          {paused ? 'Resume animation' : 'Pause animation'}
        </button>
      </header>
      <div className="activity-sky" ref={sky}>
        {sessions.length ? <svg className="activity-map" viewBox={`0 0 ${width} ${height}`}
          role="img" aria-label={`Message topology for ${sessions.length} ${sessions.length === 1 ? 'session' : 'sessions'}`}>
          <defs>
            <radialGradient id="activity-halo">
              <stop offset="0" stopColor="#a78bfa" stopOpacity=".36" />
              <stop offset="0.55" stopColor="#7c5cff" stopOpacity=".14" />
              <stop offset="1" stopColor="#7c5cff" stopOpacity="0" />
            </radialGradient>
            <linearGradient id="node-surface" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor="#2a2150" />
              <stop offset="1" stopColor="#171230" />
            </linearGradient>
          </defs>

          {useOrbit && nodes.length >= 2 && (
            <g aria-hidden="true">
              <ellipse className="activity-guide-ring" cx={centerX} cy={centerY} rx={radiusX} ry={radiusY} />
              <ellipse className="activity-guide-ring" cx={centerX} cy={centerY} rx={radiusX * 0.52} ry={radiusY * 0.52} />
              <line className="activity-guide-axis" x1={centerX - radiusX * 0.65} y1={centerY} x2={centerX + radiusX * 0.65} y2={centerY} />
              <line className="activity-guide-axis" x1={centerX} y1={centerY - radiusY * 0.65} x2={centerX} y2={centerY + radiusY * 0.65} />
              <circle className="activity-hub" cx={centerX} cy={centerY} r="10" />
              <circle className="activity-hub-core" cx={centerX} cy={centerY} r="2.5" />
            </g>
          )}

          {meshLinks.map(link => {
            const highlighted = hoveredId !== null && (hoveredId === link.a || hoveredId === link.b);
            return <line key={link.id} className="activity-mesh-link" data-highlighted={highlighted}
              x1={link.from.x} y1={link.from.y} x2={link.to.x} y2={link.to.y} aria-hidden="true" />;
          })}

          {[...edges].map(([id, edge]) => {
            const dimmed = hoveredId !== null && hoveredId !== edge.from && hoveredId !== edge.to;
            return <g key={id} className="activity-edge" data-state={edge.state} data-dimmed={dimmed}>
              <title>{`${names.get(edge.from)} → ${names.get(edge.to)} · ${deliveryLabels[edge.state]}`}</title>
              <path className="activity-edge-glow" d={edge.path.d} />
              <path className="activity-edge-line" d={edge.path.d} />
              <path className="activity-edge-line"
                d="M -6 -3.5 L 1 0 L -6 3.5"
                transform={`translate(${edge.path.endX.toFixed(1)} ${edge.path.endY.toFixed(1)}) rotate(${edge.path.angle.toFixed(1)})`} />
            </g>;
          })}

          {packets.map(packet => (
            <g key={packet.id} className="activity-packet" aria-hidden="true" pointerEvents="none"
              style={{ offsetPath: `path("${packet.path.d}")` } as CSSProperties}>
              <path d="M -22 0 H 0" />
              <circle r="3.2" />
            </g>
          ))}

          {nodes.map((session, index) => {
            const { x, y } = positions.get(session.id)!;
            const letters = Array.from(session.name);
            const name = letters.length > 17 ? `${letters.slice(0, 16).join('')}…` : session.name;
            const labelWidth = estimateLabelWidth(name);
            const isHovered = hoveredId === session.id;
            const isConnected = hoveredId !== null && (
              isHovered ||
              meshLinks.some(link => (link.a === hoveredId && link.b === session.id) || (link.b === hoveredId && link.a === session.id)) ||
              [...edges.values()].some(edge => (edge.from === hoveredId && edge.to === session.id) || (edge.to === hoveredId && edge.from === session.id))
            );
            const dimmed = hoveredId !== null && !isConnected;
            return (
              <g className="activity-star" key={session.id}
                data-online={session.online}
                data-cli={session.adapterKind}
                data-highlighted={isHovered}
                data-dimmed={dimmed}
                transform={`translate(${x.toFixed(1)} ${y.toFixed(1)})`}
                onMouseEnter={() => setHoveredId(session.id)}
                onMouseLeave={() => setHoveredId(current => (current === session.id ? null : current))}>
                <title>{`${session.name} · ${cliNames[session.adapterKind]} · ${session.online ? 'Online' : 'Offline'}`}</title>
                {session.online && <circle className="activity-halo" r="39" fill="url(#activity-halo)" />}
                {session.online && <circle className="activity-pulse-ring" r="20"
                  style={{ animationDelay: `${(index % 4) * 0.85}s` }} />}
                <circle className="activity-orbit" r={session.online ? 20 : 18.5} />
                {session.online && <circle className="activity-orbit-inner" r="17" />}
                <SessionIcon kind={session.adapterKind} offset={-9} />
                {session.online && <circle className="activity-online-beacon" cx="14.5" cy="-14.5" r="4.2" />}
                <rect className="activity-label-bg" x={-labelWidth / 2} y="25" width={labelWidth} height="20" rx="10" />
                <text textAnchor="middle" y="38.5">{name}</text>
              </g>
            );
          })}
        </svg> : <p className="activity-empty">No sessions in this group.</p>}
      </div>
      <div className="activity-caption">
        {latest ? (
          <>
            <div className="activity-caption-main">
              <button type="button" className="text-button" onClick={() => onOpen(latest.id)}>{kindLabels[latest.kind]}</button>
              <span className="activity-summary">{names.get(latest.from) ?? latest.from} → {latest.routes.length === 1
                ? (names.get(latest.routes[0].to) ?? latest.routes[0].to) : `${latest.routes.length} sessions`}</span>
            </div>
            <span className="statuses">
              {[...receipts].map(([state, count]) => <span className={`badge ${state}`} key={state}>
                {latest.routes.length > 1 ? `${count} ` : ''}{deliveryLabels[state]}
              </span>)}
            </span>
          </>
        ) : (
          <>
            <span>Waiting for new messages in this group.</span>
            <span className="activity-legend" aria-hidden="true">
              <span className="legend-item"><span className="legend-dot online" />Online</span>
              <span className="legend-item"><span className="legend-dot offline" />Offline</span>
            </span>
          </>
        )}
      </div>
    </section>
  );
}
