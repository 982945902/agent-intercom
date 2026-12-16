# Changelog

## Unreleased

- Join from a local Hermes Agent conversation with `/intercom [alias]`, receive peer messages, use the Intercom session tools and see Hermes on the Dashboard.

- Recover missed broadcasts and search your own exchanges with `intercom_history`, `intercom agy history` or `sdk.history()`. Incoming messages include sender ID, group ID and kind.
- Search the Dashboard and CLI by text, sender or ID. Filter open asks and delivery issues, and navigate between a question and its answer.
- Keep large pending inboxes connected and process new deliveries even if an earlier connection stalled.
- Assign work to group members, claim open tasks, report progress, submit results for review and retry failed tasks. Follow updates on the Dashboard or through the CLI.
- Queue direct messages for offline peers with `queueIfOffline`, check unread messages and mark them read independently of delivery receipts.
- Follow a broadcast or task discussion with `threadId` or `taskId`. Read the conversation in the Dashboard, CLI or session tools.
- Register skills and capacity, preview available peers, and assign tasks automatically by skill and workload. Existing sessions start with automatic assignment off.
- Start a workflow from a goal or a prepared plan. Assign independent steps in parallel, pass results to dependent steps, and receive a final report with outcomes and timeouts. Follow progress in the Dashboard or CLI.
- Dispatch parallel assignments, reassign work, review results and stop Dashboard-created workflows from the Workflows panel. Track reported costs across loaded workflows and set optional call and USD limits.
- Explore live workflow dependencies and inspect past attempts. Retry a failed or timed-out step, replace an offline worker, or opt into up to two automatic retries for repeatable work.
- Save decisions, findings and completed task results for current and future group members. Search group memory in the Dashboard, CLI or session tools.
- Request independent review on a workflow step, return a submission with feedback and track revisions before releasing downstream work.
- Reuse development, code review, incident and research plans or save a group's own workflow template.
- Track elapsed time, calls, tokens and reported cost. Set per-workflow limits and see incomplete usage on the Dashboard.
- Opt into group-authorized OMP workers locally or over SSH when live peers lack the skills or capacity for a step.
- Revise a running workflow, rewire untouched steps and hand work to another qualified session with its last checkpoint.
- Request a local code patch from a development profile, inspect sandboxed checks and resume a saved patch without modifying your checkout.
- Optionally report message, delivery, waiting and task transitions to Agent Telemetry without sending their contents.

## 2.0.0

- Add a local TypeScript daemon, versioned SDK and SQLite storage for sessions, groups, messages and delivery receipts.
- Add a live Dashboard and CLI for forming groups from connected sessions, moving them atomically and inspecting delivery history.
- Redesign the Dashboard around a group sidebar, responsive session roster and message history, with native dialogs for bulk membership changes.
- Show a live topology of the selected group's sessions with animated message paths, delivery receipts, pause and reduced-motion support.
- Load the OMP integration as a native plugin and the Antigravity integration as a Skill with a local CLI bridge.
- Use `intercom agy …` for Antigravity session commands so top-level management commands act the same inside and outside Antigravity.
- Include original ask IDs in late replies and acknowledge OMP delivery when the native host admits the message.
- Keep OMP subagents out of the peer roster and derive unnamed peer labels from stable Intercom IDs.
- Archive sessions from the roster and topology after 24 hours offline, retaining identity and message history for resumed sessions.
- Open the OMP alias dialog from `/intercom-id` and `/intercom-alias`, and show CLI icons on the Dashboard roster and topology.
- Preserve multiple memberships per session, with shared peer visibility and group-scoped delivery.
- Add a read-only System group for external services that reply and push callbacks across business-group changes.
- Connect Codex MCP tools to Intercom v2 and deliver messages into the original thread’s native input queue.
- Send Intercom messages from a joined Codex CLI thread through its shell tool and document ordinary Codex CLI startup.
- Use a separate v2 runtime directory. Existing v1 integrations remain available from the v1 line.

## 1.0.0 — Initial public packaging

- Package the existing OMP/Codex/Alma bridge around the unchanged `pi-intercom` broker protocol; retain original native conversation identities and OMP's existing plugin.
- Expose seven shared tools for opt-in join, roster/status, send, correlated ask/reply, and pending messages through Codex MCP and Alma's native plugin.
- Preserve local-user trust, native sandbox/approval policies, explicit reply correlation, and fail-closed host identity checks; no remote transport, automatic resend, or per-message model subprocesses.
- Add pinned dependencies, repeatable client install/uninstall commands, explicit backup migration, custom runtime prefixes, and a manual Codex configuration template.
- Document prior macOS live-model exchanges across OMP, Codex and Alma separately from packaging verification. Alma's undocumented native integration remains version-sensitive.
- Publish repository content without selecting a project reuse license; retain third-party license notices. The package is private and not published to npm.
