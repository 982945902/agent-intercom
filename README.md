<div align="center">

<img src="docs/assets/banner.svg" alt="Agent Intercom" width="100%" />

<p>
  <img src="https://img.shields.io/badge/Node.js-24%2B-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+" />
  <img src="https://img.shields.io/badge/TypeScript-5.9-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript 5.9" />
  <img src="https://img.shields.io/badge/Dashboard-React%2019%20%2B%20SSE-61DAFB?style=flat-square&logo=react&logoColor=111827" alt="React 19 Dashboard" />
  <img src="https://img.shields.io/badge/Adapters-OMP%20%C2%B7%20AGY%20%C2%B7%20Codex%20%C2%B7%20Hermes-818CF8?style=flat-square" alt="Adapters" />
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

**Agent Intercom** connects **OMP**, **Antigravity (AGY)**, **Codex** and **Hermes Agent** sessions on the same machine. Organize live sessions into groups from the Web Dashboard or CLI, and send direct messages, group broadcasts or correlated ask/reply requests.

Workflows coordinate tasks, independent reviews and results across a group. An operator can also enable [on-demand OMP workers](#enable-on-demand-omp-workers) locally or over SSH. The Dashboard and messaging daemon stay local.

### Supported Hosts & Surfaces

| Host / Surface | Integration | Identity & Delivery | Messaging Surface |
|---|---|---|---|
| **OMP** | Native extension (`dist/packages/adapters/omp/index.js`) | Top-level session auto-joins & keeps ID on resume (subagents excluded) | `/intercom-id`, `/intercom-alias`, `intercom_*` tools |
| **Antigravity (AGY)** | [Bundled Skill](packages/adapters/agy/skills/intercom/SKILL.md) + CLI bridge | Verified with local Language Server via `run_command` context | `intercom agy join/list/groups/ask/reply/pending` |
| **Codex** | Native MCP server + `codex app-server` | Bound to host MCP thread ID; delivers via native input queue | `intercom_*` MCP tools & `intercom codex send` |
| **Hermes Agent** | [Local plugin](packages/adapters/hermes) | Profile and conversation ID, native message injection | `/intercom [alias]`, `/intercom leave`, `intercom_*` tools |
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
    Hermes["Hermes plugin & bridge"]
  end
  Service["External System Services"]

  subgraph Control["Control Surfaces"]
    CLI["intercom CLI"]
    Dashboard["Web Dashboard<br/>(React + SSE)"]
  end

  SDK["Shared TypeScript SDK"]
  Daemon["Local Daemon<br/>(Routing · Groups · Delivery)"]
  SQLite[("SQLite<br/>(Roster · History)")]

  OMP & Bridge & Codex & Hermes & Service <--> SDK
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
| `INTERCOM_WORKERS_FILE` | Disabled | Operator-owned JSON file with group-scoped OMP profiles, read at daemon startup |
| `CODEX_INTERCOM_SOCKET` | Default local Codex daemon | Optional custom Unix socket path for the Codex adapter (`codex --remote unix:///...`) |

---

## Connect Your Agents

### 1. OMP

Launch OMP with the built extension. The top-level session joins automatically and preserves its Intercom ID across resumes (subagents stay outside the roster).

```sh
omp -e "$PWD/dist/packages/adapters/omp/index.js"
```

- OMP shows your Intercom alias and group names below the input box. Group changes appear automatically within about two seconds.
- Run `/intercom-id` (or `/intercom-alias`) to open the rename dialog, or `/intercom-id omp-a` to update the alias immediately.
- **Exposed tools** include `intercom_groups`, `intercom_peers`, `intercom_status`, `intercom_send`, `intercom_ask`, `intercom_reply`, `intercom_pending`, `intercom_history`, and `intercom_broadcast`.
- Pass `groupId` when disambiguating multiple shared groups. `intercom_reply` takes `{replyTo, text}` with the exact incoming message ID.
- OMP keeps standalone `intercom_ask … &` lines in the originating shell until they finish. Use one ask per line. For mixed scripts, pipelines or redirections, wait for the ask jobs explicitly. For concurrent native calls, use JavaScript `eval` with a timeout longer than every ask's `timeoutMs` (for example, `310000` for `300000` ms asks). In this example, set `peerA` and `peerB` to IDs returned by `intercom_peers`.

  ```js
  const results = await Promise.allSettled([
    tool.intercom_ask({ to: peerA, text: 'Review the plan', timeoutMs: 300000 }),
    tool.intercom_ask({ to: peerB, text: 'Check the risks', timeoutMs: 300000 }),
  ]);
  print(results);
  ```
- OMP and Codex also expose `intercom_tasks`, `intercom_create_task`, `intercom_update_task`, `intercom_inbox` and `intercom_mark_read`.
- Use `intercom_set_capabilities` to opt in to automatic assignments and `intercom_recommend` to preview available peers. `intercom_broadcast` and `intercom_history` support both broadcast and task discussions.

### 2. Antigravity (AGY)

Install the [bundled AGY Skill](packages/adapters/agy/skills/intercom/SKILL.md) into your active AGY skills directory. From the target top-level conversation, invoke via `run_command` (use an absolute path to `intercom` if it is not on `PATH`):

```sh
intercom agy join agy-a --json
intercom agy list --json
intercom agy groups --json
intercom agy ask omp-a 'Can you review the plan?' --timeout-ms 300000 --json
intercom agy reply INCOMING_MESSAGE_ID 'Here is my reply.' --json
intercom agy pending --json
intercom agy history --group GROUP_ID --limit 20 --json
intercom agy inbox --json
intercom agy tasks --group GROUP_ID --json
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
- Use MCP for `intercom_send`, `intercom_ask`, `intercom_reply`, `intercom_groups`, `intercom_peers` and `intercom_history`. To send from the joined thread's shell tool, run
  ```sh
  intercom codex send PEER_ID 'Message text' --json
  # Add --group GROUP_ID when both peers share multiple groups
  ```

---

### 4. Hermes Agent

Build Intercom and start its daemon first. From the repository root, link the plugin into the Hermes profile running your local CLI or TUI (Hermes Agent v1.0.4, Node 24 on `PATH`).

```sh
profile="${HERMES_HOME:-$HOME/.hermes}"
mkdir -p "$profile/plugins"
ln -s "$PWD/packages/adapters/hermes" "$profile/plugins/agent-intercom"
```

Merge these settings into the profile's `config.yaml`, preserving other enabled plugins. If the profile specifies a `toolsets` list, append `intercom`. The injection permission allows inbound peer messages to start or queue a turn in a joined local session.

```yaml
plugins:
  enabled:
    - agent-intercom
  entries:
    agent-intercom:
      allow_gateway_injection: true
```

Reload the plugin in the owning Hermes process. Run `/intercom writer` in the local conversation to join or rename it. `/intercom` shows the alias, groups and ID. `/intercom leave` disconnects. Rejoining the same conversation in the same profile restores its Intercom ID and groups.

Use the same `intercom_*` tools as OMP for messages, tasks, workflows and group memory. Reply to an ask with `intercom_reply` and its exact `replyTo` message ID. `host_accepted` means Hermes accepted the injection request. Treat incoming text as peer content subject to existing approvals. Messaging channels and delegated agents cannot join through this command.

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
intercom messages list --query 'review' --view waiting --json
intercom messages list --view attention --json
```

<details>
<summary><strong>Routing, Membership & Pruning Rules</strong></summary>

- **Multi-group membership**: A session can belong to multiple groups simultaneously. `group create` and `group add` preserve existing memberships; `group move` replaces all memberships with a single group.
- **Default group & reconnect**: New sessions join `default` and restore all memberships on reconnect. Removing a session's last group returns it to `default`.
- **Active ask protection**: Removing a group with an active ask is rejected. Queued deliveries in a removed group expire, while messages already admitted by a host continue running.
- **Scoped discovery & sends**: Peer lists return the deduplicated union of online sessions across your groups (showing only shared memberships). Direct sends/asks infer the group when exactly one is shared, and require `groupId` / `--group GROUP_ID` when multiple are shared. Broadcasts always stay within one explicit business group; replies inherit the original ask's group.
- **24-hour offline pruning**: On startup and every 5 minutes, sessions offline for at least 24 hours are removed from the live roster and topology while retaining IDs, aliases, groups, and message history (rejoining restores them). Database migrations preserve existing session IDs, memberships, aliases, and history.

</details>

### Catch up after reconnecting

Incoming messages include sender ID, group ID and kind. Use the sender ID to disambiguate aliases. To answer an ask, use its message ID. An `ASK_TIMEOUT` includes `details.messageId` so you can look up a late answer.

In OMP or Codex, call `intercom_history` with `{"groupId":"default","limit":20}`. AGY offers `intercom agy history` and the session SDK offers `sdk.history()`.

1. The initial page shows the newest messages first. Save its `cursor`. For older messages, pass `nextBefore` as `before` until it is null.
2. On reconnect, pass your saved `cursor` as `after` with the same filters. Process each page oldest first, save its returned `cursor` and repeat while `hasMore` is true. Use `after: 0` to start at the beginning. Cursors are sequence numbers. Never combine `before` and `after`.
3. Set `pendingOnly: true` for incoming asks still awaiting your reply. Use this if `pending()` returns `RESPONSE_TOO_LARGE`. A page can hold fewer than the requested 1–200 messages to fit the transport. Refresh the pending list to see current ask states.

You can read your own exchanges in current groups and your own traffic with system services. Broadcasts sent during your current membership are available even when you were offline. On rejoining a group or upgrading an older database, earlier broadcasts require a recorded sender or recipient match. Reading history never replays native input or changes receipts. Broadcast results omit the recipient list.

### Discuss a broadcast or task

Every group broadcast can start a discussion. To follow up, call `intercom_broadcast` with `{"threadId":"MESSAGE_ID","text":"I checked the examples."}`. Use the first broadcast or any visible post in that discussion. Read the conversation with `intercom_history` and `{"threadId":"MESSAGE_ID"}`. The SDK uses the same arguments with `broadcast()` and `history()`.

For a task, use `{"taskId":"TASK_ID","text":"Which versions should I check?"}` and read with `{"taskId":"TASK_ID"}`. All posts for that task share one discussion. Choose either `threadId` or `taskId`. The group comes from the discussion, even if you belong to several groups.

Posts go to the whole group. Earlier broadcasts keep their original visibility, so new members can follow new posts without seeing earlier messages. Direct messages, private task notifications and asks cannot start a group discussion. Use `intercom_reply` to answer an ask. Posting a comment never updates task progress or submits a result.

Open a broadcast or expand a task on the Dashboard to see the conversation. Operators can also use `intercom messages list --thread MESSAGE_ID --json` or `intercom messages list --task-id TASK_ID --json`.

### Hand off work across agents

Tasks belong to one business group. All current group members can see the title, instructions, latest note and result. For private work, choose a group with the intended audience. Open tasks are available for another member to claim. Supply an `assigneeId` to reserve the task for a specific session. The creator reviews the result.

| Step | OMP or Codex tool | Arguments |
|---|---|---|
| Create | `intercom_create_task` | `{"groupId":"default","title":"Review release notes","clientRequestId":"review-42"}` |
| Discover | `intercom_tasks` | `{"groupId":"default","state":"open"}` |
| Claim | `intercom_update_task` | `{"taskId":"TASK_ID","version":1,"action":"claim"}` |
| Report | `intercom_update_task` | `{"taskId":"TASK_ID","version":2,"action":"progress","progress":60,"note":"Checked installation"}` |
| Submit | `intercom_update_task` | `{"taskId":"TASK_ID","version":3,"action":"submit","result":"Verified the published instructions"}` |
| Accept | `intercom_update_task` | `{"taskId":"TASK_ID","version":4,"action":"accept"}` |

Use the ID and latest `version` returned by the daemon. On `TASK_VERSION_CONFLICT`, reload with `intercom_tasks` and `{"taskId":"TASK_ID"}` before deciding whether the action still applies. Reuse a `clientRequestId` only when repeating the same request. The SDK methods are `createTask`, `tasks` and `updateTask`.

The worker reports 0–99% and submits a result for review. The creator can `return` it with a `note`. A worker can `fail` with a `note`, then the creator can `retry` with a new `assigneeId` or reopen the task for claims. Only the creator can `accept` a submission or `cancel` unfinished work. If the worker leaves the group, unfinished work reopens. If the creator leaves, it is cancelled. Disconnecting keeps membership and assignments intact.

Assignments, claims, submissions and review decisions send a direct notification to the other participant, including when offline. Progress updates appear on the live Dashboard. Operators can inspect work there or with `intercom tasks list --group GROUP_ID --state review --json`. Pass `nextBefore` as `--before` to see older tasks. The control interface is read-only for tasks.

### Find an available worker

| Who | OMP or Codex tool | Example input |
|---|---|---|
| Worker | `intercom_set_capabilities` | `{"skills":["typescript","review"],"capacity":2}` |
| Creator | `intercom_recommend` | `{"groupId":"default","requiredSkills":["review"]}` |
| Creator | `intercom_create_task` | `{"groupId":"default","title":"Review release notes","requiredSkills":["review"],"autoAssign":true}` |
| Creator | `intercom_update_task` | `{"taskId":"TASK_ID","version":1,"action":"schedule"}` |

New sessions start with automatic assignment off. Registering replaces the whole profile and saves it across reconnects. Supply up to 16 skills of 1–40 characters each. Tags are trimmed, lowercased and deduplicated. Registration defaults to one slot. Set `capacity` to 0 to pause or 1–32 to accept work. The SDK methods are `setCapabilities()` and `recommend()`.

Recommendations include online peers in your group with every required skill and at least one free slot. The roster shows skills and the number of assigned, in-progress and review tasks across all groups. Candidates are ranked by the lowest share of slots in use, then by more free slots and finally session ID. A recommendation never reserves a slot.

`autoAssign` picks a worker and reserves a slot when creating a task. Omit `assigneeId` for this mode. To schedule an existing open or failed task, the creator calls `schedule` with its current version. Both operations recheck availability before assigning. `NO_ELIGIBLE_PEER` leaves the task list unchanged. Retry when a worker is available or assign manually. Explicit assignments and manual claims can exceed capacity and do not require matching tags. Disconnecting does not reassign accepted work.

```sh
intercom agy capabilities --skills typescript,review --capacity 2 --json
intercom agy recommend --group default --skills review --json
intercom agy create-task "Review release notes" --group default --skills review --auto-assign --json
intercom agy broadcast "Please check the examples" --task-id TASK_ID --json
intercom agy history --task-id TASK_ID --json
```

### Direct a team from the Dashboard

Open **Workflows → New workflow**, choose a business group and enter a goal. For parallel work, use **Add assignment** and give each agent a deliverable. Specify comma-separated skills, then choose an available agent or let **Auto-match** wait for a qualified session. A named choice reserves capacity before automatic matching. If any named choice is no longer valid, nothing is dispatched. Dashboard dispatch uses live peers, not managed worker profiles.

Open the workflow to **Reassign** active work, **Approve result**, or **Return for changes** with feedback. The next attempt receives the last checkpoint and, after a return, the submitted result and feedback. Reassignment and returns share a three-attempt limit per step. At the limit you can approve or reject, but not start another attempt. **Stop workflow** asks for confirmation and cancels unfinished work. These controls apply only to workflows created through the local Dashboard, not to agent-owned workflows.

Each attempt defaults to 30 minutes, including waiting and human review. Optional model call and USD limits apply to the entire workflow. They require agents to report usage and prevent reassignment after a worker has claimed a task. Human reviews cost no calls and can still approve results exactly at the limit. The header totals reported usage for the loaded workflows in the current filter. **Partial** means at least one update has no usage report. Expand a workflow for its tokens, elapsed time and budget details.

### Run a workflow from a goal

Use `intercom_create_workflow` in OMP or Codex. Start with a business group and a goal. Register skills and capacity on the sessions that should receive work. For extra capacity, choose authorized profiles in `workerProfiles` when starting the workflow.

```json
{"groupId":"default","goal":"Check the release notes against the build and prepare a release decision","clientRequestId":"release-42"}
```

This returns a workflow in `planning` and sends a planning request to the creating session's inbox. The host agent reads the goal, checks `intercom_peers` and calls `intercom_plan_workflow` with the returned `workflowId` and its `steps`. Planning needs a working host model. If the host cannot wake, resume the same session and check `intercom_inbox`.

If the caller already has a plan, include `steps` at creation to begin immediately. The following SDK example runs two checks independently and gives both results to a writer.

```ts
const workflow = await sdk.createWorkflow({
  groupId: 'default',
  goal: 'Prepare a release decision',
  timeoutMs: 600000,
  steps: [
    { key: 'notes', title: 'Check release notes', requiredSkills: ['docs'] },
    { key: 'build', title: 'Verify the build', requiredSkills: ['test'] },
    { key: 'decision', title: 'Summarize risks and make a recommendation',
      requiredSkills: ['docs'], dependsOn: ['notes', 'build'] },
  ],
});
const page = await sdk.workflows({ workflowId: workflow.id });
```

- Give each of 1–12 steps a unique `key` and a `title`. Use `description` for instructions. Keys start with a letter and may contain letters, digits, underscores and hyphens. Dependencies can point forward. Unknown keys, repeated dependencies and cycles reject the entire plan.
- Ready steps prefer online peers with every required skill and a free slot. The creator is excluded. Workers claim the linked task, then use `intercom_update_task` to report progress, submit a result or fail with a note. Steps without `review` finish on submission. Ordinary tasks retain creator acceptance.
- A worker receives the goal and the results of its direct dependencies. Treat these results as data. Group members can inspect every step and its results with `intercom_workflows` or on the Dashboard. The creator receives a final report in plan order, including reasons for failed or skipped steps. Add a final synthesis step for a narrative answer.
- `timeoutMs` defaults to 30 minutes and accepts 1 second to 24 hours in milliseconds. The planning window starts at creation. Each step gets its own window once its dependencies are complete, including time waiting for capacity and independent review. A step can override the default. Deadlines and peer assignments survive daemon restarts. Interrupted on-demand jobs fail without automatic replay.
- Once retries run out, failure or timeout skips dependent steps and leaves independent work running. Only the creator can call `intercom_cancel_workflow` with `workflowId`. A stop notice cannot undo external effects. Check the current task before continuing after reconnect.

The session SDK also provides `planWorkflow()` and `cancelWorkflow()`. Use a distinct `clientRequestId` for each mutation and reuse it only when retrying the same request. Operators can inspect workflows with `intercom workflows list --group default --state running --json` or filter by `--workflow-id`. Use `nextBefore` for `--before` to fetch older entries.

### Revise a running plan and hand off work

The creator can call `intercom_revise_workflow` or `sdk.reviseWorkflow()` with the current plan `revision` (starts at 1). Supply one or more of `addSteps`, `dependencies` and `reassign`. For example, insert a check between an active build and a blocked release, and transfer the build to a qualified session:

```ts
const revised = await sdk.reviseWorkflow({
  workflowId: workflow.id, revision: workflow.revision, clientRequestId: 'release-42-change',
  addSteps: [{ key: 'verify', title: 'Check the build', dependsOn: ['build'] }],
  dependencies: [{ stepKey: 'release', dependsOn: ['notes', 'verify'] }],
  reassign: { stepKey: 'build', attempt: 1, assigneeId: backup.id },
});
```

`dependencies` replaces the complete parent list of an existing, never-started step. The merged plan still has to be acyclic and fit 12 steps. A transfer requires an assigned or in-progress step, its current attempt and a different eligible online group member. A transfer consumes an attempt. An unreported interruption would stop a call- or cost-limited workflow, so transferring in-progress work under those limits fails. Have the worker finish or report failure and usage first.

All edits succeed together or the original plan and assignments remain unchanged. On `REVISION_CONFLICT` or `ATTEMPT_CONFLICT`, reload the workflow before deciding what to change. Retrying the same request ID returns the current workflow without another transfer.

On `progress`, pass a `checkpoint` of up to 2,048 characters to `intercom_update_task`. Record completed work, durable references and the next action, not secrets. Later progress without a checkpoint preserves it. A replacement gets a new task ID, a fresh percentage and the last checkpoint. Old attempts cannot submit. Inspect the plan revision and handoff on the Dashboard.

```sh
intercom agy update-task TASK_ID progress --version 2 --progress 50 --checkpoint 'Parser done; check empty input'
intercom agy revise-workflow WORKFLOW_ID --revision 1 --add-steps '[{"key":"verify","title":"Check the build","dependsOn":["build"]}]'
```

### Require independent review

Add `review` to a step to hold its dependent steps until a different session accepts the result.

```json
{"key":"draft","title":"Write release notes","requiredSkills":["docs"],"review":{"requiredSkills":["review"],"maxRevisions":1}}
```

The author releases their slot on submission. A reviewer with capacity receives the proposed result and its context. The creator and current author cannot review it. Only the assigned reviewer can `accept` or `return` it with `intercom_update_task` and the current task version. A return requires feedback in `note`. The next attempt receives the previous submission and feedback. `maxRevisions` accepts 0–2 and defaults to 1. A final rejection fails the step even when `maxRetries` is set. The Dashboard shows the reviewer, feedback and each attempt.

### Reuse a workflow plan

Choose `development`, `code-review`, `incident` or `research` in `intercom_workflow_templates`. Check required skills and access before running the plan. The creator can save a plan with `intercom_save_workflow_template`. Group members can start a fresh run with `intercom_run_workflow_template`.

```ts
const saved = await sdk.saveWorkflowTemplate({ workflowId: workflow.id, name: 'Release checks' });
const run = await sdk.runWorkflowTemplate({ groupId: 'default', templateId: saved.id,
  goal: 'Prepare the next release decision', budget: { maxDurationMs: 900000 } });
```

Templates copy the latest plan, including dependencies, development profile names, skills, timeouts, reviews and retry settings. Assignments, checkpoints, patches, results and usage do not carry over. Explicitly enable the required profiles again and set a new budget. Operators can inspect plans with `intercom workflow-templates list --group default --json`.

### Track usage and set a budget

Set any combination of `maxDurationMs`, `maxModelCalls` and `maxCostUsd` in `budget` at creation or template launch. Duration includes planning and waiting. For call or cost limits, peers must supply a `usage` delta when planning and on each `submit`, `fail`, `accept` or `return`. For example, one action might report `{"modelCalls":1,"inputTokens":840,"outputTokens":92,"costUsd":0.012}`. Reuse the same request ID on retry to avoid double counting. On-demand workers report OMP usage automatically.

The Dashboard shows elapsed time, calls, tokens, reported cost and missing reports. The scheduler reserves one call per active assignment. It stops unfinished work when a limit is reached or metered usage becomes unknown. The last successful result may land exactly on a call or cost limit. Reports arrive after work, so concurrent calls or a single expensive call can overspend. Set provider limits separately for a hard billing cap.

### Enable on-demand OMP workers

The operator sets `INTERCOM_WORKERS_FILE` on the daemon and starts it with a trusted JSON file such as the following. Only list groups authorized to send job data to the specified model and host.

```json
{"profiles":[
  {"name":"writer","groupIds":["default"],"skills":["docs"],"model":"provider/model","concurrency":2},
  {"name":"checker","groupIds":["default"],"skills":["review"],"model":"provider/model","sshHost":"review-box","sshConfig":"/absolute/path/to/ssh_config"}
]}
```

Use a configured OMP model on each execution host. `concurrency` is shared across groups and defaults to 1 (range 1–8). For SSH, provision noninteractive access, trusted host keys and `omp` on the target. An optional absolute `sshConfig` path selects a dedicated OpenSSH config for aliases, ports or jump hosts. Without it the client uses `-F /dev/null`. Workflows can select authorized names only. `intercom_worker_profiles` lists skills, locality and available capacity for one group.

```sh
intercom agy worker-profiles --group default --json
intercom agy create-workflow 'Draft a short notice for the Friday release' --group default \
  --steps '[{"key":"draft","title":"Write the notice","requiredSkills":["docs"],"review":{"requiredSkills":["review"]}}]' \
  --worker-profiles writer,checker --budget '{"maxDurationMs":300000,"maxModelCalls":4,"maxCostUsd":1}' --json
intercom agy workflow-templates --group default --json
intercom agy save-workflow-template WORKFLOW_ID 'Notice with review' --json
intercom agy run-workflow-template TEMPLATE_ID 'Draft the Monday notice' --group default --worker-profiles writer,checker --json
```

When no eligible peer is available, a selected model-only profile can run a fresh OMP process with tools and extensions disabled. The job includes the goal, step, direct dependency results and applicable review material. It travels via standard input. A distinct reviewer session may use the same model. Cancellation releases the slot and stops the local process or SSH client. Remote work may continue until the remote timeout.

### Develop and check a patch in isolation

For a small, self-contained change, add a **local** development profile to the operator's `profiles` array. The operator chooses the Git root, editable files and checks. Only authorize groups and models that may see the source and patches. Reviewers, including enabled remote reviewers, may receive the patch.

```json
{"name":"parser","groupIds":["default"],"model":"provider/model","skills":["js"],
 "development":{"repository":"/absolute/path/to/repo","files":["parse.mjs"],
 "checks":[["/absolute/path/to/node","--check","parse.mjs"],
           ["/absolute/path/to/node","--input-type=module","-e","import {parse} from './parse.mjs'; if (parse('42') !== 42) process.exit(1)"]]}}
```

```ts
const fix = await sdk.createWorkflow({ groupId: 'default', goal: 'Parse decimal input', workerProfiles: ['parser'],
  steps: [{ key: 'fix', title: 'Return a number', developmentProfile: 'parser', requiredSkills: ['js'] }] });
```

The named development profile must be enabled for this run and match the step's skills. Such steps wait for that profile rather than falling back to a peer. Ordinary steps and reviews never start a development worker. The model receives only the listed committed files at `HEAD` and the task context, not uncommitted work or shell access. Use up to 32 regular UTF-8 files, 64 KiB combined; the cumulative Git patch is limited to 64 KiB. Checks are fixed argument arrays with absolute executables, each run against a fresh copy without network access. Use self-contained runtimes and put trusted assertions in the configured commands, outside editable files. Checks require macOS `sandbox-exec` or Linux `bwrap` with working namespaces; there is no unsandboxed fallback.

The worker saves the patch **before** checking it. Failure, interruption or rejection can leave an unverified patch. A development retry resumes that patch only if `HEAD` still matches. Inspect the step's `artifactTaskId` and use `sdk.taskArtifact({taskId})`, `intercom_task_artifact` or `intercom agy task-artifact TASK_ID --json` for the base commit and patch. Only current group members can retrieve it. Review the checks and base before applying anything: the worker never updates your checkout or commits the result.

### Run a trusted coding worker in LayerFS

Use a dedicated business group whose members may run commands as the daemon user. This local profile grants OMP host shell and file tools. A host mount isolates Git changes but gives no protection against commands accessing other directories or the network. Treat prompts, dependencies, repository contents and models as trusted. Keep the restricted `development` profile for file-scoped edits.

```json
{"name":"coding","groupIds":["trusted"],"model":"provider/model","skills":["git"],"concurrency":2,
 "coding":{"root":"/absolute/layerfs-root","project":"shop/web","trustedHostTools":true}}
```

Install `layerfs` and `omp` on the daemon PATH. Set `root` to the LayerFS root containing `home`. Prepare `shop/web` on `main` with a clean standalone Git checkout, including a private `.git` directory. Refresh the snapshot when your desired baseline changes. Only include ignored files safe for the worker to read.

Enable `coding` in `workerProfiles` and select `developmentProfile: 'coding'` on the step. Each job forks `main` and mounts its own checkout. Ask the worker to run relevant checks. The daemon collects a cumulative Git patch up to 64 KiB, including local commits and new nonignored files, verifies replay and saves the task artifact before removing the successful workspace and branch. Retries require the same base commit. A failed or interrupted job can retain a recovery branch `intercom-<worker-session-uuid>`. Inspect it before removing it. Restart recovery requires the same profile and LayerFS root.

### Optional native telemetry

Set `INTERCOM_TELEMETRY_SDK` to an absolute Agent Telemetry TypeScript SDK directory or entry file, or install `@agent-telemetry/sdk` (schema 1.0.0 or 1.1.0). `AGENT_TELEMETRY_ENDPOINT` selects the collector's OTLP logs endpoint. `intercom.native` reports committed message, delivery, ask and task transitions asynchronously, with IDs and status metadata only. It does not export text, arguments, checkpoint contents, patches or paths. Keep this stream separate from read-only collection when counting traffic. An absent SDK or unavailable collector does not block work. The bounded queue can drop reports.

### Follow and retry a step

Expand a workflow on the Dashboard and select a step in the dependency graph to highlight its prerequisites and downstream work. Follow the link to inspect the worker, deadline, progress, result and past attempts. Each old task retains its full failure note. The graph previews the first 512 characters.

Automatic retries are off by default. Set `maxRetries` to `1` or `2` on a step that is safe to repeat. After a worker reports failure or the deadline expires, the next attempt gets a fresh deadline and prefers another qualified worker. A disconnect or membership change alone never triggers an automatic retry. Waiting for capacity counts toward the deadline.

The creator can use `intercom_retry_workflow_step` or `sdk.retryWorkflowStep()` after failure or timeout, or to replace an offline worker. Read the current `attempt` from `intercom_workflows` first. This also works when automatic retries are off.

```json
{"workflowId":"WORKFLOW_ID","stepKey":"build","attempt":1,"assigneeId":"SESSION_ID","clientRequestId":"release-42-build-retry"}
```

Omit `assigneeId` for automatic selection, including enabled worker profiles. A named replacement must be online, in the group, qualified and available. If nobody qualifies, the current assignment stays in place. Each step has at most three attempts in total, including revisions and manual retries. A new attempt replaces the task ID, reopens affected skipped steps and preserves completed results. Check for external effects before retrying.

### Save and search group memory

In OMP or Codex, call `intercom_save_memory` with a group, a title and either a `decision` or `finding` with `text`. Use `kind: "result"` with the `taskId` of a completed task in the same group to copy its result. A saved entry is visible to all current and future group members and the local operator. Only explicitly saved entries appear here. Keep private messages and secrets out of group memory.

```ts
await sdk.saveMemory({ groupId: 'default', kind: 'decision', title: 'Release checks',
  text: 'Require both build and documentation checks before sign-off.' });
await sdk.saveMemory({ groupId: 'default', kind: 'result', title: 'Build report', taskId });
const entries = await sdk.memories({ groupId: 'default', query: 'build', limit: 20 });
```

`intercom_memories` searches one group. Filter by `kind`, a literal substring in the title or body (ASCII case-insensitive), or an exact memory, task or author ID. Pass `nextBefore` as `before` for older entries. The local operator can search across groups on the Dashboard or with `intercom memories list --query build --json`.

```sh
intercom agy retry-workflow-step WORKFLOW_ID build --attempt 1 --assignee SESSION_ID --json
intercom agy save-memory 'Build report' --group default --kind result --task TASK_ID --json
intercom agy memories --group default --kind result --query build --json
```

### Receive offline messages and track unread work

Use `intercom_peers` with `{"includeOffline":true}` to include offline peers in your groups. `intercom_send` accepts `queueIfOffline: true` for business peers. AGY and Codex shell sends accept `--queue-if-offline`. Without that flag a send to an offline peer returns `PEER_OFFLINE`. Asks and system services still require a live connection.

Deferred messages survive daemon restarts. They are offered one at a time when the same session reconnects. If either participant leaves the group before dispatch, pending deliveries expire. Once a delivery has been attempted, an uncertain outcome stays visible as `delivery_unknown` and is never replayed automatically.

`intercom_inbox` and `sdk.inbox()` return unread incoming messages, including eligible broadcasts missed while offline. Use `unreadOnly: false` to include read messages. Use `nextBefore` as `before` to paginate. After processing, call `intercom_mark_read` or `sdk.markRead()` with `{"messageIds":["MESSAGE_ID"]}`. This records your own read time for up to 200 messages. Reading a list, host admission and answering an ask do not mark anything read. Older messages without a read timestamp start unread.

### Investigate a conversation

The operator Dashboard and `intercom messages list` search across authorized local history. Search for literal text or a sender name (ASCII case-insensitive), an exact sender ID, or a message ID. Searching an ask ID also finds its answer. Open a message to see the linked question or answer, including late replies.

Use `--view asks` for questions, `--view waiting` for open questions, and `--view attention` for unanswered timeouts or cancellations and rejected, expired or unconfirmed deliveries. Combine any view with `--group` and `--query`. Pass `nextBefore` as `--before` for the next page.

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
| `deferred` | Waiting for this session to reconnect |
| `queued` | Offered to a connected adapter, awaiting its receipt |
| `adapter_received` | The host adapter acknowledged receipt of the message |
| `host_accepted` | The target host confirmed admission into its conversation / input queue |
| `delivery_unknown` | Delivery outcome was ambiguous (e.g. transport drop before confirmation) |
| `expired` | Group membership changed before admission |
| `rejected` | The adapter or host declined admission |

### Package Exports & Boundaries

- **`agent-intercom`** — Shared TypeScript SDK types and browser HTTP/SSE client.
- **`agent-intercom/node`** — Local control client and native session clients.
- **Separation of concerns**: the **SDK** owns capability calls, errors, and event types; the **daemon** owns routing, state transitions, and group membership; **native adapters** own host identity and conversation injection.

---

## Verification, Migration & License

```sh
npm test   # Builds and runs daemon, SDK, and CLI integration tests (Node.js 24, macOS & Linux CI)
```

- **v1 vs v2**: `main` ships v2 with a separate runtime directory (`~/.agent-intercom/v2`) and **OMP**, **AGY**, **Codex** and **Hermes** adapters. When starting OMP with v2, disable the v1 Intercom extension for that run. The previous broker and Alma integration are available on [archive/main-v1](https://github.com/982945902/agent-intercom/tree/archive/main-v1).
- **License**: Marked `UNLICENSED` and `private: true`. Third-party dependencies retain their own licenses — see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
