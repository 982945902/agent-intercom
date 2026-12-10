<div align="center">

<img src="docs/assets/banner.svg" alt="Agent Intercom" width="100%" />

<p>
  <img src="https://img.shields.io/badge/Node.js-24%2B-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+" />
  <img src="https://img.shields.io/badge/TypeScript-5.9-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript 5.9" />
  <img src="https://img.shields.io/badge/Dashboard-React%2019%20%2B%20SSE-61DAFB?style=flat-square&logo=react&logoColor=111827" alt="React 19 Dashboard" />
  <img src="https://img.shields.io/badge/Adapters-OMP%20%C2%B7%20AGY%20%C2%B7%20Codex-818CF8?style=flat-square" alt="Adapters" />
  <img src="https://img.shields.io/badge/Storage-SQLite-F59E0B?style=flat-square&logo=sqlite&logoColor=white" alt="SQLite" />
</p>

<p>
  <a href="#architecture">Architecture</a> •
  <a href="#quick-start">Quick Start</a> •
  <a href="#connect-your-agents">Connect Agents</a> •
  <a href="#live-groups--routing">Live Groups</a> •
  <a href="#system-services">System Services</a> •
  <a href="#delivery-receipts--sdk">Delivery & SDK</a>
</p>

</div>

---

**Agent Intercom** connects already-running **OMP**, **Antigravity (AGY)**, and **Codex** sessions on the same machine. Organize live sessions into groups from the Web Dashboard or CLI, and send direct messages, group broadcasts, or correlated ask/reply requests — all without restarting native conversations.

### Supported Hosts & Surfaces

| Host / Surface | Integration | Identity & Delivery | Messaging Surface |
|---|---|---|---|
| **OMP** | Native extension (`dist/packages/adapters/omp/index.js`) | Top-level session auto-joins & keeps ID on resume (subagents excluded) | `/intercom-id`, `/intercom-alias`, `intercom_*` tools |
| **Antigravity (AGY)** | [Bundled Skill](packages/adapters/agy/skills/intercom/SKILL.md) + CLI bridge | Verified with local Language Server via `run_command` context | `intercom agy join/list/groups/ask/reply/pending` |
| **Codex** | Native MCP server + `codex app-server` | Bound to host MCP thread ID; delivers via native input queue | `intercom_*` MCP tools & `intercom codex send` |
| **System Services** | External process using the Node SDK | Owner-only `service-token`; addressable via read-only `System` group | Direct `ask` + async push notices |
| **Dashboard & CLI** | Loopback Web UI (React 19 + SSE) & `intercom` CLI | Live topology, roster, message history, atomic group edits | Browser UI & `--json` CLI |

---

## Architecture

```mermaid
flowchart LR
  subgraph Hosts["Native Agent Hosts"]
    OMP["OMP Extension"]
    AGY["AGY Skill & CLI"] --> Bridge["AGY Bridge"]
    Codex["Codex MCP & CLI"]
  end
  Service["External System Services"]

  subgraph Control["Control Surfaces"]
    CLI["intercom CLI"]
    Dashboard["Web Dashboard<br/>(React + SSE)"]
  end

  SDK["Shared TypeScript SDK"]
  Daemon["Local Daemon<br/>(Routing · Groups · Delivery)"]
  SQLite[("SQLite<br/>(Roster · History)")]

  OMP & Bridge & Codex & Service <--> SDK
  CLI & Dashboard --> SDK
  SDK <--> Daemon
  Daemon <--> SQLite
```

---

## Quick Start

Requires **Node.js 24+** and `npm`.

```sh
npm ci
npm run build
node dist/apps/cli/index.js daemon start
node dist/apps/cli/index.js daemon status --json
```

Open the loopback URL printed by `daemon start` to launch the live **Dashboard**.

> [!TIP]
> Run `npm link` after building to put the `intercom` command on your `PATH`. To run the daemon in the foreground instead, use `npm start`.

### Runtime Environment Variables

| Variable | Default | Purpose |
|---|---|---|
| `INTERCOM_RUNTIME_DIR` | `~/.agent-intercom/v2` | Socket and SQLite database directory (must match across daemon, CLI, and host adapters) |
| `INTERCOM_HTTP_PORT` | Auto-assigned free port | Loopback HTTP port for the Web Dashboard |
| `CODEX_INTERCOM_SOCKET` | Default local Codex daemon | Optional custom Unix socket path for the Codex adapter (`codex --remote unix:///...`) |

---

## Connect Your Agents

### 1. OMP

Launch OMP with the built extension. The top-level session joins automatically and preserves its Intercom ID across resumes (subagents stay outside the roster).

```sh
omp -e "$PWD/dist/packages/adapters/omp/index.js"
```

- **Rename alias**: run `/intercom-id` (or `/intercom-alias`) to open a dialog, or `/intercom-id omp-a` to set it directly.
- **Exposed tools**: `intercom_groups`, `intercom_peers`, `intercom_status`, `intercom_send`, `intercom_ask`, `intercom_reply`, `intercom_pending`, and `intercom_broadcast`.
- Pass `groupId` when disambiguating multiple shared groups; `intercom_reply` takes `{replyTo, text}` with the exact incoming message ID.

### 2. Antigravity (AGY)

Install the [bundled AGY Skill](packages/adapters/agy/skills/intercom/SKILL.md) into your active AGY skills directory. From the target top-level conversation, invoke via `run_command` (use an absolute path to `intercom` if it is not on `PATH`):

```sh
intercom agy join agy-a --json
intercom agy list --json
intercom agy groups --json
intercom agy ask omp-a 'Can you review the plan?' --timeout-ms 300000 --json
intercom agy reply INCOMING_MESSAGE_ID 'Here is my reply.' --json
intercom agy pending --json
```

The bridge verifies the top-level conversation against the local Language Server using `run_command`'s conversation context and injects inbound messages directly into that conversation.

### 3. Codex

Register the MCP adapter in your active Codex profile's `config.toml`:

```toml
[mcp_servers.intercom]
command = "/absolute/path/to/node"
args = ["/absolute/path/to/agent-intercom/dist/packages/adapters/codex/server.js"]
tool_timeout_sec = 660
env_vars = ["CODEX_HOME", "CODEX_INTERCOM_SOCKET", "INTERCOM_RUNTIME_DIR"]
```

Start the shared Codex app-server, then join from your Codex thread:

```sh
codex app-server daemon start
# Open or resume your Codex thread, then call `intercom_join` over MCP
```

- Uses the host-provided MCP thread ID and delivers through Codex's native input queue (receipt confirms queue admission). Rejoin after an app-server or MCP server restart.
- Send via MCP (`intercom_send`, `intercom_ask`, `intercom_reply`, `intercom_groups`, `intercom_peers`) or from the joined thread's shell tool:
  ```sh
  intercom codex send PEER_ID 'Message text' --json
  # Add --group GROUP_ID when both peers share multiple groups
  ```

---

## Live Groups & Routing

Select sessions in the Dashboard or manage groups live from the CLI — membership changes apply atomically without restarting any native conversation:

```sh
intercom sessions list --online --json
intercom group create review SESSION_ID_A SESSION_ID_B --json
intercom group list --json
intercom group add GROUP_ID SESSION_ID_A SESSION_ID_B --json
intercom group remove GROUP_ID SESSION_ID_A SESSION_ID_B --json
intercom group move GROUP_ID SESSION_ID_A SESSION_ID_B --json
intercom messages list --group GROUP_ID --json
```

<details>
<summary><strong>Routing, Membership & Pruning Rules</strong></summary>

- **Multi-group membership**: A session can belong to multiple groups simultaneously. `group create` and `group add` preserve existing memberships; `group move` replaces all memberships with a single group.
- **Default group & reconnect**: New sessions join `default` and restore all memberships on reconnect. Removing a session's last group returns it to `default`.
- **Active ask protection**: Removing a group with an active ask is rejected. Queued deliveries in a removed group expire, while messages already admitted by a host continue running.
- **Scoped discovery & sends**: Peer lists return the deduplicated union of online sessions across your groups (showing only shared memberships). Direct sends/asks infer the group when exactly one is shared, and require `groupId` / `--group GROUP_ID` when multiple are shared. Broadcasts always stay within one explicit business group; replies inherit the original ask's group.
- **24-hour offline pruning**: On startup and every 5 minutes, sessions offline for at least 24 hours are removed from the live roster and topology while retaining IDs, aliases, groups, and message history (rejoining restores them). Database migrations preserve existing session IDs, memberships, aliases, and history.

</details>

---

## System Services

The read-only **System** group exposes the local roster to authorized system services without exposing unrelated business peers to each other:

- Ordinary sessions can message a system service directly; once contacted, the service can push notifications back by stable session ID independently of business group changes.
- System services authenticate with the daemon's owner-only `service-token` file (keep its contents out of agent prompts and logs).

An external service connects through `agent-intercom/node` and owns its commands, background work, and storage. Keep `hostInstanceId` and `nativeSessionId` stable across restarts to retain the service's session ID.

```ts
import { openLocalSession, readServiceToken } from 'agent-intercom/node';

const service = await openLocalSession(
  { adapterKind: 'service', hostInstanceId: 'local', nativeSessionId: 'echo', name: 'Echo' },
  async ({ delivery, message }, session) => {
    if (message.kind === 'ask') {
      await session.reply({ replyTo: message.id, text: message.text });
    }
    await session.receipt({ deliveryId: delivery.id, state: 'host_accepted', source: 'service' });
  },
  { serviceToken: readServiceToken() },
);

process.once('SIGINT', () => service.close());
process.once('SIGTERM', () => service.close());
```

Use `service.sdk` to send background notifications to sessions that have contacted the service.

---

## Delivery Receipts & SDK

Every successful send returns the persisted message and per-target delivery records (inspect via `intercom messages get MESSAGE_ID --json` or the Dashboard). Timed-out asks can still receive late replies.

| Delivery State | Meaning |
|---|---|
| `adapter_received` | The host adapter acknowledged receipt of the message |
| `host_accepted` | The target host confirmed admission into its conversation / input queue |
| `delivery_unknown` | Delivery outcome was ambiguous (e.g. transport drop before confirmation) |

### Package Exports & Boundaries

- **`agent-intercom`** — Shared TypeScript SDK types and browser HTTP/SSE client.
- **`agent-intercom/node`** — Local control client and native session clients.
- **Separation of concerns**: the **SDK** owns capability calls, errors, and event types; the **daemon** owns routing, state transitions, and group membership; **native adapters** own host identity and conversation injection.

---

## Verification, Migration & License

```sh
npm test   # Builds and runs daemon, SDK, and CLI integration tests (Node.js 24, macOS & Linux CI)
```

- **v1 vs v2**: `main` ships v2 with a separate runtime directory (`~/.agent-intercom/v2`) and **OMP**, **AGY**, and **Codex** adapters. When starting OMP with v2, disable the v1 Intercom extension for that run. The previous broker and Alma integration are available on [archive/main-v1](https://github.com/982945902/agent-intercom/tree/archive/main-v1).
- **License**: Marked `UNLICENSED` and `private: true`. Third-party dependencies retain their own licenses — see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
