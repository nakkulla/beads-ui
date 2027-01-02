# beads-ui WebSocket Protocol

This document defines the JSON messages exchanged between the browser client and
the local server over a single WebSocket connection. The canonical message-type
set lives in `app/protocol.js` (`MESSAGE_TYPES`); this doc describes their
payloads.

- Transport: single WebSocket connection (`/ws`)
- Encoding: JSON text frames
- Correlation: every request/response pair shares the same `id`

## Envelope shapes

- RequestEnvelope: `{ id: string, type: MessageType, payload?: any }`
- ReplyEnvelope:
  `{ id: string, ok: boolean, type: MessageType, payload?: any, error?: { code, message, details? } }`

Server-push events (unsolicited) use the ReplyEnvelope shape with `ok: true` and
a generated `id` (e.g. `evt-…`).

## Connection (no auth)

There is no token auth: a socket may send application messages immediately after
connect. The only handshake-time gate is the **Origin allowlist** for browser
sockets (same-origin, or `BDUI_ALLOWED_ORIGINS`; absent `Origin` = non-browser
client, governed by network isolation). See the README's "Access model" section.

`ping` → `{ ok, payload: { ts } }` is available as a liveness check.

## Issue difficulty

The optional queue fields `difficulty_supported` and `difficulty_assignments`
cover the installed version 1 contract. An attempt stores its frozen
`difficulty`. An absent attempt field carries no evidence about past settings.

`assignment_version: 1` on the queue and preset snapshot signals a verified
assignment selector. Both roles accept `runtime`, `model` and `effort` as
independent axes. Absence inherits a value and `auto` asks the selector to
choose. The queue stores the `orchestration_*` keys and their `quick_fix_`
overrides. Quick fix implementation runtime and model accept `auto` only with
the matching version marker in workspace session defaults.

`difficulty.controller` contains the requested axes, status, and, when ready,
the selected model, effort and per-axis evidence. Cards read a local projection.
Preparing a changed target or receiving a launch can contact the selector.
Resume consumes the recorded decision. Tracking identities stay private.

The controller can additionally record `grade_table: {revision,error}`. The
revision identifies the server document used at preparation, including a reset.
A selection's optional `controller_grade_table` identifies the actual selector
input with `version`, `source` (`installed` or `server`), `revision` (null for
installed rows), `rows_digest` and `contract_digest`. `assessment.model.basis`
and `assessment.effort.basis` can carry a grade and its value or a work
classification's value, with `work_priority` when work takes precedence. Older
decisions without this evidence remain valid.

- `difficulty-preview` reads one `root_dir` (connection by default). For bulk
  previews, `all: true` limits reads to registered roots visible in Monitor.
  Both tabs consider open and in-progress issues even outside the queue. Groups
  return rows or an error. Each workspace and issue pair counts once. Final and
  manual grades skip revision and recommendation work. Stored `pending` records
  require a matching revision. Bulk selection includes sendable `unrated` and
  `pending` rows, intersected with the selected issues or the current filter
  when requested. The two status filters remain separate. A previous pending
  response without a stored rating leaves the issue unrated. No preview searches
  old requests or contacts the provider. An explicit `id` loads individual
  details including previous ratings. `policy: true` reads settings and choices
  only. Individual and policy reads keep their registered scope.
- Monitor may request a bulk preview in two stages. `{all:true, stage:"roots"}`
  returns `{roots:string[]}` in registry order, with each visible absolute path
  once. It skips settings, snapshots and revision checks. A registry read error
  fails the request. An empty registry returns `{roots:[]}`. For each path,
  `{all:true, stage:"group", root_dir}` returns `{groups:[group]}` using the
  same snapshot and revision checks as the full preview. The server checks
  registration and visibility before reading and again before replying. Loss of
  access returns `{root_dir, error:"denied"}` without rows. A stale or
  unavailable snapshot returns `error:"read_error"`. Unknown stages, missing
  `all:true`, either `id` or `policy`, a path on `roots`, or a missing or
  relative path on `group` yield `bad_request`. Requests without a stage retain
  their existing behavior, including the single Worker request.
- The dialog uses an older server's `groups` reply to `roots` once, without
  further group reads. Otherwise it reads up to four groups concurrently,
  appending them in arrival order. Each staged read has a 30-second deadline. A
  timeout leaves its result unknown. A disconnect fails the read. The dialog
  never retries automatically and ignores late, closed and superseded replies.
  Reload starts at `roots`. Each group must match its requested path, including
  every row. Invalid or unsupported listings block submission. Failed groups are
  named as exclusions. Selection and explicit confirmation open only after every
  path has settled and only sendable targets from successful groups can be
  submitted.
- Sendable rows preview the exact three `fields`. The server combines the title,
  requested work from the description and verified work and deliverable
  classifications into `summary` (1200 Unicode characters). `verification` and
  `risks` (600 each) prefer verified classifications, then explicit conditions
  in the description, otherwise an unknown marker. Sensitive values are removed
  locally before clipping. Protected, transmission-denied and insufficient or
  unsafe evidence returns `fields: null` with an `exclusion` reason. Unreadable,
  unsupported and unconfirmed rows also have no sendable fields.
- `difficulty-action` accepts `policy` with a version and changed keys, or
  `manual`, `submit`, `lookup`, `stop`, `apply` with the original `request_id`,
  `root_dir`, `id` and `version`. Only `submit` with explicit confirmation can
  contact JEV for a difficulty rating. Bulk submissions include
  `bulk: "worker" | "monitor"` and require a fresh `unrated` or `pending`
  status. Keep the same `bulk` value for subsequent lookups and application.
  Monitor submissions also recheck visibility. Individual submissions omit
  `bulk` and allow rerating. Manual replacements require explicit selection
  twice. The server reconstructs the fields and proposals and rechecks access,
  state, revision, restrictions and settings. A changed version requires another
  preview and confirmation, even if only the outbound text changed.
- Every confirmed comparison has a new request ID, even for identical pending
  evidence. A pending response finishes the request for that issue without
  applying a grade. A new comparison only reloads the preview. Repeated
  submissions and restoration use the original identity for lookup. An unknown
  outcome permits lookup only. Stop and shared authorization or rate-limit
  failures halt unsent targets. A local failure leaves other targets available.

## Manual session review selection

For a bead click, `worker-spec-authoring-session` and
`worker-resolve-in-session` accept `precheck: true` with the workspace, bead and
expected revision. A successful precheck returns `review_target` and
`review_stages`. A reply with stages to answer also includes
`review_fast_models`, the reviewers supporting fast speed. Each missing or
invalid stage has an entry, including the reason for an invalid model. A read
failure returns `review_error`.

Confirm with the same request identity and revision, the returned
`review_target`, and `review_answers` keyed by answered stage. Each answer
contains a model and optional effort and speed. Confirmation can return another
precheck result or a conflict. Only a confirmed fresh or forked conversation
receives the answered stages via `WORKFLOW_SESSION_REVIEW`.

## Issue subscriptions (push protocol)

Read data flows through subscriptions, never one-shot list RPCs.

- `subscribe-list` payload: `{ id: client_id, type, params? }` — starts a
  per-subscription stream; the server replies `ok` then pushes a `snapshot`. The
  `closed-issues` type accepts `params.since` (epoch ms): only issues with
  `closed_at >= since` are streamed. Changing `since` requires an
  `unsubscribe-list` for the client id followed by a fresh `subscribe-list`.
- `unsubscribe-list` payload: `{ id: client_id }`.
- Push events (server → client), keyed by the subscription `id`:
  - `snapshot` payload: `{ type:'snapshot', id, revision, issues:[…] }`
  - `upsert` payload: `{ type:'upsert', id, revision, issue }`
  - `delete` payload: `{ type:'delete', id, revision, issue_id }`

The detail panel uses the same mechanism with a `detail:<id>` client id and an
`issue-detail` spec.

### `blocked-issues` 구독 (UI-dqg9 §2.1)

`blocked-issues`의 소스는 `bd ready --explain`의 `blocked` 목록 하나다 — 즉
**의존성 차단만** 담는다. 저장 상태 `blocked` 조회는 없다: 워크플로우 계약은
사용자 결정 대기를 `metadata.awaiting_user`로 파킹하고 상태를 바꾸지 않으므로,
파킹된 Bead는 자기 상태가 정하는 컬럼(ready / in_progress …)에 그대로 남는다.

- 각 항목은 `blocked_info: { blockers: string[] }`를 얻는다. 먼저 착지해야 하는
  Bead id 목록이며, 그 외 키는 없다.
- 카드의 `⏸ 사용자 리뷰 필요: <값>` chip은 `blocked_info`가 아니라 이슈의
  `metadata.awaiting_user`를 읽는다. 값 어휘는 계약이 소유하고 UI는 검증하지
  않으며, 키가 없거나 metadata를 읽을 수 없으면 chip 없이 렌더한다(fail-quiet).
  chip은 어느 컬럼에서든 같은 자리에 선다.

### `ready-issues` / `blocked-issues` partial decorations (UI-d13v §3.3/§3.5/§3.7)

Items of these two types carry additive display decorations derived from the
workspace snapshot. Every key is OPTIONAL: an absent key means "not known", so a
consumer omits the chip and sorts the row last (fail-quiet).

- `release_info?: { released_by: [{ id, closed_at, foreign, root_dir? }], last_released_at }`
  — the CLOSED blockers this issue was waiting on, `closed_at` descending;
  `last_released_at` is the first entry's `closed_at`. Open blockers stay with
  `blocked_info`. A foreign entry appears only once the owning rig's cache
  reports `closed` with a `closed_at`, and carries `root_dir` only when that
  owner is known. An empty `released_by` carries no key.
- `dependents_info?: { count, ids, root_dirs? }` — OPEN issues waiting on this
  one, collected over this workspace's snapshot plus whatever snapshot each
  other visible workspace already had; `ids` is EVERY one of them, alphabetical
  (UI-8x90 §6.1 — the old cap of 5 is gone). `root_dirs` maps an id to the peer
  workspace whose snapshot produced it, exactly as `release_info` does: a
  same-repo id has no entry, and an empty map carries no key. `count === 0`
  carries no key, so 0 and unknown are indistinguishable.
- `decoration_rev: string` — stable serialization of the two keys above (`''`
  when neither is present). NOT display material: it is the delta fingerprint
  that lets an upsert reach the client when only a decoration moved, since
  neither key touches the issue's own `updated_at`/`closed_at`. Other list types
  carry no such key and compare as `''`, except an item that belongs to a plan
  group (below), whose `plan_group` fingerprint is appended.

### Direct session prerequisite waits (UI-gocc)

`GET /api/worker/queue?root_dir=…` advertises
`direct_prerequisite: { version: 1 }`.
`POST /api/worker/queue/direct-prerequisite` accepts a wait-only request with
`operation` set to `register`, `status`, `cancel` or `claim`. The required
fields and outcomes for each operation follow
`direct_prerequisite.worker.requests` in dotfiles
`docs/contracts/workflow-state.yaml`. Registration reserves a waiting position
without starting a Worker attempt.

The queue response and both subscription channels carry `direct_prerequisites`,
an array of
`{ bead_id, position: { lane, index }, state, prerequisite_reasons: [{ bead_id, code }] }`.
Each entry describes an existing parallel or serial waiting row. A patch
replaces the whole array. Withdrawal or confirmed takeover removes the entry. If
a PR for the same issue overlaps a direct wait, both tabs show only the waiting
row and retain the PR in the patch baseline. The public projection omits session
IDs, rounds, reservation and request IDs, evidence paths and contents, accounts,
Telegram topics and screen or input text.

### Shared specifications and optional plans (UI-q8h7)

`GET /api/worker/queue?root_dir=…` returns `shared_spec_version: 1`. A session
placing a shared issue through `/place` or `/place-bundle` supplies that numeric
version and the registered member's full `shared_spec_revision`. The server
rechecks the owner, source, ordered membership, revision, actual dependency
edges and each issue's admission. These fields grant no authority. Unmarked
issues and historical `full_plan` groups keep their existing protocol.

For a confirmed shared design, `plan_group` carries `shared_spec_version`,
`owner`, `origin`, `source`, `spec_id`, `spec_sha`, `revision`, `plan_path`
(empty without a plan), `index`, `total`, `repositories`, `scope`, `accepted`
and `members` in the original task order. Each member reports its task `anchor`,
workspace, ID, status (including `unknown`), prerequisites, known PR and waiting
reason. Positions remain stable when a list is filtered. A group without a
readable registered `source_workspace` supplies no document link. A registered
source can be opened as plain text with `/api/doc` using its existing workspace
and path parameters plus `shared_owner`, `shared_origin` and `shared_revision`.
Only the current approved documents qualify. An unconfirmed source appears as
`shared_unavailable` in the admission display.

The shared variant of `worker-queue-place-plan` carries `root_dir`, `bead_id`,
`shared_spec_version`, the group's `shared_spec_revision` and `shared_action`.
`preview` returns a server-owned `shared_placement` with `request_id`,
exclusions and an ordered list of workspaces, queue revisions, lanes and
targets. `apply` adds the exact `request_id` and ordered `choices`, each
containing `root_dir`, `queue_revision`, `targets` (ordered IDs) and `lane`. The
response distinguishes `placed`, `pending`, `excluded` and `unknown`. Send
`resume` with the original choices after an interrupted response. The server
reconciles previous writes and attempts before acting on any remaining target. A
changed selection or source needs a new preview.

### `plan_group` on snapshot-projected list items (UI-ruwu §1)

A confirmed full_plan lands as several top-level issues that share
`metadata.plan_path` and each carry `metadata.plan_task_anchor` (`Phase <a>` or
`Phase <a>-<b>`). Every item of a workspace-snapshot list subscription (and the
`issue-detail` item) that belongs to such a group carries:

- `plan_group?: { plan_path, slug, index, total, members: [{ id, anchor, status, blocked_by }] }`
  — `slug` is the `plan_path` file name without its `YYYY-MM-DD-` prefix and
  `.md`; `members` is ordered by the anchor's first Phase; `index` is the
  1-based place of THIS item in `members` and `total` is `members.length`;
  `blocked_by` is that member's open `blocks` blocker ids (empty when unknown).

The group is computed from the SAME `snapshot.all` generation the list is
projected from (no extra `bd` read), over EVERY member of the plan — a closed,
deferred or list-filtered member still counts, so `index`/`total` do not move
while the plan is worked. A `plan_path` yields a group only when at least two
issues share it, every one of them has a well-formed anchor (integers, `b > a`)
and no two Phase ranges overlap; otherwise the whole `plan_path` carries no
group and the key is absent (fail-quiet). The key is also absent on an older
server. `decoration_rev` folds a fingerprint of `plan_group` in, because a
sibling's status or blockers change this item's group without moving its own
timestamps.

## Issue mutations

- `update-status` payload: `{ id, status }`. A move into `deferred`, or out of
  an issue bd currently reads `deferred`, is refused with error code
  `use_defer_dialog` and writes nothing — those transitions go through
  `worker-bead-defer`/`worker-bead-revive` (UI-0d9i). The current status is read
  before the write; when it cannot be read the reply is `bd_error` and nothing
  is written. The read, the write and the readback hold the bead's defer lock
  (the connection workspace's), so they are serialized with a running
  `worker-bead-defer`/`worker-bead-revive` of that bead.
- `update-priority` payload: `{ id, priority: 0|1|2|3|4 }`
- `update-assignee` payload: `{ id, assignee }`
- `edit-text` payload:
  `{ id, field: 'title'|'description'|'acceptance'|'notes'|'design', value }`
- `update-exec-settings` accepts `{ id, key, value }` or `{ id, controller }`.
  `controller` contains the edited subset of `orchestration_runtime`,
  `orchestration_model` and `orchestration_effort`. The server validates the
  resulting settings including inherited values and speed before one issue
  update. An empty string clears a pin. Omitted keys stay unchanged.
- `create-issue` payload: `{ title, type?, priority?, description? }`
- `delete-issue` payload: `{ id }`
- `dep-add` / `dep-remove` payload: `{ a, b, view_id?, root_dir? }` (`a` depends
  on `b`). Absent `root_dir` keeps the connection workspace. When present it
  must resolve exactly to a registered, visible workspace root; otherwise the
  server rejects the request with `bad_request`. Both the bd mutation and its
  `show` readback run in that root.
- `label-add` / `label-remove` payload: `{ id, label }`
- `get-comments` payload: `{ id }`; `add-comment` payload: `{ id, body }`.

## Workspace management

- `list-workspaces` (reply includes `hidden: [abs path]`), `get-workspace`,
  `set-workspace` (`{ path }`), `git-pull-workspace`. `workspace-changed` is a
  server-push event when the default workspace changes.
- `set-workspace-visibility` payload: `{ path, visible }` — toggles whether a
  registered workspace shows in the picker for every client (server-global
  persisted set); reply `{ changed, hidden }`. The path must be absolute and in
  the available-workspace allowlist.

## Periodic refresh

Besides fs-watch-driven pushes, the server re-runs list refreshes every
`poll_interval_seconds` (config, default 30, `0` = off) while at least one
client is connected, so writes from other machines through the central DB
surface without a local fs event.

## Monitor pipeline channel (UI-2gi1)

`subscribe-monitor-pipeline` / `unsubscribe-monitor-pipeline` reuse the existing
server-global monitor channel. The first push is `monitor-pipeline-snapshot`:
`{ type, id, seq: 1, workspaces, workspaces_state }`. Subsequent changes arrive
as `monitor-pipeline-patch`:
`{ type, id, seq, set: Record<string, unknown>, unset: string[] }`. The sequence
is continuous (the first patch has `seq: 2`); unchanged content sends no frame.
A gap, duplicate or regression invalidates the patch baseline and triggers one
new subscription. Both Monitor and Worker retain the last confirmed display and
its local receipt time while waiting. The retained data cannot authorize a write
or accept another patch. A new full snapshot restores controls. Switching the
connected workspace drops its Worker display. A confirmed change of active
account drops both displays and open transcripts. Key splitting and assembly are
defined in [`app/data/keyed-patch.js`](./data/keyed-patch.js).

Both `subscribe-monitor-pipeline` and `subscribe-worker-queue` accept
`format: "summary"`. With this option, the snapshot and keyed patches carry
attempt fields used for card state and operations, plus `attempt_summary` keyed
by bead ID with `{ usage, work_ms, review_badges }`. The server computes these
totals from the same attempt population as the original snapshot. Historical
attempt bodies are read through the bead detail channel. Omitting `format` keeps
the original snapshot and patch format.

Every visible workspace has a `workspaces_state` row:
`{ root_dir, name, issue_prefix: string|null, auto_advance, auto_advance_pause_reason, auto_merge, slots, revision, runner_catalog }`
plus, since UI-eey2 §9.4, the repo-panel control fields:
`{ serial_lane_count, orchestration_runtime, orchestration_model, orchestration_effort, orchestration_speed, quick_fix_orchestration_runtime, quick_fix_orchestration_model, quick_fix_orchestration_effort, quick_fix_orchestration_speed, execution_defaults, session_defaults, session_defaults_warnings, counts, provider_limit_policy }`
and, since UI-e1ta §8, the observation fields
`{ session_defaults_state, workspace_accounts?, applied_exec_preset, applied_quick_fix_preset }`.
`issue_prefix` comes from that workspace's bd config cache; missing, malformed,
or temporarily unreadable config is `null`. `auto_advance_pause_reason` is
`'restart'` while automatic dispatch is paused after a restart and awaits
restoration. Other rows carry `null`. Older servers may omit the field. Clients
show the restart notice only for `'restart'` while `auto_advance` is OFF.

Idle rows without a detailed entry can include
`idle_repo_ops: { repo_ops, repo_ops_opt_out, repo_ops_auto_resolve, conversation_auto_launch }`
from the same decorated queue as `revision`. If present, `read_only` and
`can_write` also travel with these controls. Missing flags mean unknown. Manual
requests and operations keep the detailed entry alive. Monitor matches the root
and revision before using a detailed entry. A newer mutation response for that
root takes precedence until the subscription catches up.

Monitor applies automation changes to declared operations across active roots,
including idle roots, independent of search. Verify and deploy each use
`worker-repo-ops-opt-out-toggle` with
`{ root_dir, kind, opted_out, expected_revision }`. An enabled operation has
`opted_out: false`. Either declaration permits
`worker-queue-set-repo-ops-auto-resolve`. Changes on one root use successive
confirmed queue revisions. On conflict display the returned values. On reply
loss request `get-session-defaults` with that root, `with_queue: true` and
`with_revision: true` once. A partial `queue_settings` read can confirm the
value but cannot replace a full queue or authorize another write. Neither case
replays the change. Other roots remain independent.

A `workspaces[]` entry exists only for a repository that still has something to
show: a non-empty `queue`, `pr_wait`, `done`, `runnable`, `session_active`,
`external_waits` or `repo_operations`, a non-empty `cleanup_failed` record, a
serial-lane occupant, or a running implementation attempt (UI-f2sy §7).
`repo_operations` and `cleanup_failed` keep a repository whose only remaining
content is a failed operation or a stopped cleanup in the list, so the monitor's
`⚠ N` badge and timeline drawer read them from that entry. A repository without
an entry still has its `workspaces_state` row. That row includes
`placement_strategy` beside `revision` so the monitor can edit an idle
repository's strategy.

Each `workspaces[]` row carries a `bead_overlay: Record<bead_id, entry>` — the
issue facts the lane rows draw but the queue snapshot lacks. An entry holds
`route`, `worker_created_from`(`_root_dir`), `priority`, `issue_type` and
`from_id` (the first `discovered-from` dependency), and for the non-done lane
members a `metadata` pin: the execution-pin keys, the chip identity keys
`applied_exec_preset` and `chip_preset_source`, and the judged `complex_reason`
(present only when label `complex` and a contract-enum signal both exist). Every
value is read off the same cached `bd show` record, so it costs no extra
process. The overlay carries no `labels`: both tabs read them from the queue
snapshot's `bead_labels`, and `buildLanes` uses that as the fallback source for
the 복잡·`frontend`·`backend` chips of waiting, serial, running, PR-wait and
done rows.

Each `workspaces[]` row and decorated Worker queue may carry `external_waits[]`,
the public projection of the server's external-wait records:
`{wait_id, root_dir, bead_id, owner_kind, stage, budget, registered_at, next_observation_at, error_count, last_error, jobs, completion, resume}`.
Each job carries `adapter`, `ssh_host` and `job_id` (Slurm) or `pid` (process),
`submitted_at`, `log_path`, `state`, `observed_at`, and
`terminal: null | {exit_code, evidence, recovery_needed, expected_results}`. A
pending Slurm job may also carry the display-only `capacity`:
`{reason, est_start, partition, ahead: {jobs, cpus}, slurm: {cpu_alloc, cpu_total, mem_alloc_mb, mem_total_mb}, host, observed_at}`
(`est_start` and `host` may be `null`; the field is absent once the job leaves
PENDING). It never affects completion or judgment. While a `▶ 바로 실행` is in
flight or its outcome is unknown, the Slurm job also carries
`takeover: {state: 'pending'|'unknown', requested_at, cpus, mem_gb}`; a marker
still present `TAKEOVER_SETTLE_MS` (5 minutes) after `requested_at` is judged
`takeover_unresolved`, whose reason carries a card `worker-resolve-in-session`
op that opens the takeover resolve session (UI-9w5l §3.4). A taken-over job is
replaced in place by `adapter: 'sjob_local'` carrying `ssh_host`, `local_id`,
`pid`, `cpus`, `mem_gb`, `takeover_from: {job_id, at, cancel_failed}` and the
last Slurm `name` and `spawned` (display only). Expected results contain path,
existence, size and mtime; log and artifact contents are never projected. Cards
attach live records (`hold`, `detached`, `completing`) to their consumer Bead.
Missing metadata/records remain action-required wait reasons. Older servers omit
the array.

The corresponding `workspaces_state[]` row carries `external_wait_count` (live
records) and `external_wait_attention_count` (live records whose
already-projected `external_job` reason is `overdue` or `action_required`).

- `serial_lane_count` and the six orchestration values are that workspace's own
  queue state. A legacy queue with no key reads as one serial lane and null
  orchestration pins — the state such a workspace is actually in.
- The three `quick_fix_orchestration_*` values are the route-scoped override
  layer a `route=quick_fix` dispatch reads before the general triple. They are
  always PRESENT on this row, `null` included, because the repo panel's
  execution pane probes the key to tell a new server from one that predates the
  lane. The workspace's own orchestration display row keeps showing the general
  triple.
- `provider_limit_policy: { claude, codex }` is that workspace's stored
  per-runner limit policy
  (`{ mode, accounts, preempt_5h_pct, preempt_weekly_pct, candidate_order }`),
  carried verbatim from the queue so a repo panel opened from the monitor draws
  the stored policy rather than the default, and so the bulk 계정 적용 section
  can read its copy source (UI-8ncz §5).
- `execution_defaults` is the same read-only projection the worker snapshot
  carries (see below), repeated here so a repo panel can resolve chips for a
  workspace it holds no worker subscription to.
- `session_defaults: Record<string, string|boolean>` is that repo's
  `bd kv workflow_session_defaults` layer, normalized by the same rules as
  `get-session-defaults`, with `session_defaults_warnings: string[]` carrying
  the dropped keys / unreadable-kv reasons. The read is ASYNC while this row is
  built SYNCHRONOUSLY, so a cold or expired cache ships `{}` and the fill
  schedules the next push — exactly the `issue_prefix` contract. A successful
  `set-session-defaults` or `apply-impl-preset-global` invalidates the repo it
  wrote and re-pushes.
- `session_defaults_state: 'ready'|'pending'` is that layer's LOOKUP state, not
  its content. `ready` means the empty `session_defaults` above is a confirmed
  absence; `pending` means the cache was cold or expired and the fill will
  re-push. A client that reads settings out of this row must not treat a
  `pending` layer as an absence — that would turn an unread setting into a
  deletion request (UI-e1ta §3, §8). Older servers omit the key; a client that
  sees no key reads the values as-is rather than inventing `pending`.
- `workspace_accounts: { state: 'absent'|'usable'|'unusable', values, warnings }`
  is that repo's `bd kv workspace_exec_accounts` layer, normalized exactly as
  `get-workspace-accounts` does. The key is ABSENT on a repo whose read has not
  landed yet — `absent` is a read result, not the cold state — and the fill
  schedules the next push. `unusable` means the layer could not be read or
  parsed, which is not the same fact as having no repo default.
- `applied_exec_preset: { id, name, revision, applied_at }|null` is the queue's
  own record of the last fully applied GENERAL execution preset, carried
  verbatim like `provider_limit_policy`. The record's identity is its `id`; the
  stored `name` is a copy from apply time and may name a preset that has since
  been renamed or deleted.
- `applied_quick_fix_preset` is the same shape for the `quick_fix` profile. The
  two records are INDEPENDENT: applying one profile never clears the other's
  record, and editing a single value releases only the record of the profile
  that value belongs to. The field is added beside the first rather than
  replacing it, so a client that knows only the general record keeps working; an
  older server omits it, which a client reads as an absent record.
- `pr_counts: { total, waiting, shelved }` partitions the decorated `pr_wait`
  rows by membership in `merge_shelved`. These are the PR figures for the deck
  and lanes. A conflict-resolution session can also have a running tile. An
  external row that disappears is only known to have completed once a matching
  completion record arrives.
- The legacy `counts: { running, pr_wait, queue, runnable, session_active }`
  counts each bead in EXACTLY ONE lane, on the client's exclusive lane priority
  (`running` > `session_active` > `pr_wait` > `queue` ∪ serial lanes >
  `runnable`). Completion is not counted here: the 완료 period is a client
  selection, so the client counts it from `workspaces[].done[]`.
  `session_active` (UI-yrzu §4.2) is the count of
  `workspaces[].session_active[]`; `running` stays the worker attempt count it
  always was.

Consumers fail-quiet on every one of these keys being absent (older server) and
render the corresponding control or chip row not at all rather than inventing a
default.

Runnable rows inside `workspaces[].runnable` additionally carry
`blocked: boolean` and `blocked_by: string[]`. They are display-only projections
of the shared `ready_explain` snapshot. A legacy snapshot without that source
uses `false` / `[]` and does not remove the candidate. Blocked candidates with
no known blocker IDs also carry `blocked_without_ids: true`.

Runnable rows also carry the bd `priority` (finite number) and `issue_type`
(non-empty string) of the same snapshot row — the monitor's priority/type
filters and sort chain read them; a missing value is simply absent.

Candidate placement facts are `route`, `spec_state`, `has_description`,
`awaiting_user`, and `worker_ineligible`. Display observations also carry
`session_preferred_reason` (empty when absent or worker-ineligible),
`spec_after_blocker` (true only with an unsatisfied blocker), and optional
`awaiting_user_reason` (formatted from the complete metadata object). Optional
`release_info` and `dependents_info` use the same snapshot decoration functions
as Ready/Blocked lists, and `plan_group` (above) is attached from the same
snapshot. These fields do not change admission or scheduling.

Runnable rows additionally carry `hygiene_kind` when `metadata.hygiene_kind` is
a non-empty string after trimming; unknown kind names are preserved. This
display-only marker never changes admission or scheduling. The Worker tab's
Ready/Blocked adapter projects the same field directly from each issue. In
Worker, marked candidates appear in the initially collapsed `점검 N` shelf after
the deferred shelf, using the same subdued cards. They are excluded before
ordinary candidate sorting, filtering and hidden-count calculation. The shelf
accepts priority/type/label filters and retains its full label option set; its
own order is latest-updated first. Monitor keeps its existing candidate display
and does not draw this shelf.

The `session-preferred` label is ADVISORY and, unlike `worker-ineligible`, never
removes a row from the runnable verdict — `qualify()` in
`server/worker/runnable-cache.js` reads it only for display. It is valid only
when the paired `session_preferred_reason` metadata is inside the contract enum
(`external_roundtrip`, `user_feedback_loop`), and it loses to
`worker-ineligible` in display: a row carrying both draws the
`worker-ineligible` treatment only (UI-49mc §5).

Runnable rows also carry `workflow` and `exec_pins` (UI-eey2 §9.1). `workflow`
is the `enrichIssueWorkflow` stepper projection derived from the SAME `bd list`
row — no extra bd call — and is `null` when it could not be computed. In every
`WorkflowSummary`, `stages.spec`/`stages.plan` carry
`doc { path, missing_state }` whenever a document path exists (independent of
`fill`); the other stages never do. `exec_pins: Record<string, string>` is the
row's execution metadata pins only (the 17 per-Bead execution pins plus
`claude_account`/`codex_account`); the rest of `metadata` never travels, so the
whole backlog's metadata stays off the wire. The `quick_fix_*` storage names are
not among them: those values live in workspace kv and the queue, never in a
Bead's metadata.

`WorkflowSummary.worker_created_from: string|null` is the validated immutable
native source ID from `metadata.worker_created_from`. Invalid, blank,
whitespace-padded, control-character, and self-referential values become `null`.
Snapshot list items additionally carry `worker_created_from_root_dir?: string`
only when exactly one visible workspace snapshot contains that source ID; an
absent or ambiguous owner leaves the source chip inactive. Worker `bead_overlay`
preserves both fields across all five issue columns so waiting, running,
PR-wait, and done rows do not depend on the candidate row being present.

Runnable rows also carry `complex_reason?: string` (UI-7nhi §2) — the workflow
contract's 복잡 판정 signals joined by `+`, judged by the server from label
`complex` together with metadata `complex_reason` and filtered to the contract
enum. The key is absent whenever either half is missing or no signal survives.
It is display-only: the worker never reads it, and it stays OUT of `exec_pins`,
which means "the pins the worker applies" — a judgement is not a pin.

Runnable rows carry `plan_path: string|null` and, on a scope-cache hit only,
`scope: string[]` (UI-qm12 §4.4). `scope` is read from the SAME artifact set as
a queued bead's `bead_scope` entry (`[spec_id, plan_path?]`) at the pinned base,
so loading a candidate into a lane cannot change its overlap verdict. The field
is ADDITIVE: absent means 판정 불가 — not read yet, unreadable, or no spec — and
never "no declared scope".

`workspaces[].session_active[]` (UI-yrzu §4.1) is that repo's beads an
interactive SESSION holds: rows the shared `bd list --all` snapshot reports as
`status: 'in_progress'` with no active worker attempt and no membership in
`queue` ∪ serial lanes ∪ `pr_wait`. `done` membership does NOT remove a row — a
bead a session reopened is being worked on now. Each row carries
`{ bead_id, title, status: 'in_progress', route, spec_id, plan_path, labels, created_at, updated_at, started_at, workflow, blocked, blocked_by, session_refs, has_external_wait, session_observation? }`.
`has_external_wait` (UI-lxxf) is true when the bead holds a non-empty
`external_wait` metadata key, whether or not a wait record is attached; the
`[마무리]` predicate reads it. `finish_sent_at` (UI-wjrm) is the ISO time of the
last successful `worker-session-finish` send for that bead, kept in server
process memory only (a restart forgets it) and absent when none; an entry is
forgotten once the bead is no longer an `in_progress` row of this bucket. The
`[마무리]` predicate draws it as `마무리 중 · <elapsed>`, disabled for a fixed
resend window and pressable again with the same text after it. Both the worker
and monitor channels carry it from the same memory. `route` is `metadata.route`
or `''` when unpinned, `spec_id` is `''` when absent or in conflict, and
`workflow` / `blocked` / `blocked_by` follow the same rules as the runnable rows
below. `plan_path` (UI-anna §3.1) is `metadata.plan_path` or `null`, carried for
the same reason a runnable row carries it: when the bead resolves an artifact,
its declared scope is read from the SAME artifact set (`[spec_id, plan_path?]`)
as a queued bead's. `scope: string[]` (UI-anna §3.1) is that declared scope,
attached ADDITIVELY in the same shape and with the same reading as a runnable
row's: present only on a scope-cache hit or a description declaration, and
absent means 판정 불가 — not read yet, unreadable, or nothing declared — never
"no scope". The source LADDER is the runnable row's too (UI-zw6j): the artifact
set when `spec_id` resolves one, otherwise the description's `## scope` section,
which ships no artifacts. Its value is the one the same snapshot's
`bead_scope[bead_id].scope` carries, so a bead moving 세션 착수 → 큐 적재 never
changes the overlap verdict. Each row also carries
`session_refs: SessionRefView[]` (UI-4xzk §4.1) — `metadata.session_ref`
projected from the SAME scan, so the bucket still costs no extra `bd` process.
One view is
`{ index, provider: 'claude'|'codex'|'hermes'|'agy', session_id, host, current, locality: 'local'|'remote'|'missing', last_event_at, resume_command }`:
`index` is the position in the contract value (malformed items are dropped
INDIVIDUALLY and the surviving indexes are unchanged), `current` marks the last
valid item, `locality` is `remote` when the host's first label differs from this
server's, `missing` when no transcript file was found, `last_event_at` is that
file's mtime in epoch ms (`null` unless `local`), and `resume_command` is
`claude --resume '<sid>'` / `codex resume '<sid>'` /
`agy --conversation '<sid>'` — `null` for a `hermes` item or when the session id
is not a safe single shell argument. The transcript PATH is never on the wire.
An absent key, an all-malformed value, or a projection failure is `[]`. Worker
admission conditions (`worker-ineligible`, the route enum, the `spec_review`
receipt, phase-child parentage) are NOT applied: a session claims whatever issue
it likes. The bucket rides the same scan, TTL and invalidation as `runnable`, so
a session's `bd update` surfaces within one refresh tick rather than
immediately.

`session_observation` is present only for the current reference when its local
transcript is readable. It carries
`{ provider, session_id, observed_at, model, usage, usage_legs, delegations }`.
`usage` is the current conversation's root usage, `usage_legs` preserves
model/turn splits, unknown residual ranges (`partial:true`) and external child
receipts, and `delegations` carries only observed identity, model, state,
timestamps and per-child usage. Transcript text and paths never travel. Pricing
is absent from this observation and is recomputed from the snapshot's current
`runner_catalog`. Older servers and unreadable, remote or missing references
omit the field; consumers draw no usage or delegation row in that case.

`workspaces[].bead_blocked_by` is the worker snapshot's map with one more
filter: a blocker id whose prefix belongs to ANOTHER visible workspace is looked
up (`bd show` in that rig, process-cached) and dropped once it reports `closed`.
Unknown status keeps the id. The map therefore lists open blockers only, on
either side of a rig boundary; a closed predecessor never renders as `(완료)` or
`(미적재)`.

## Worker queue channel (worker-phase2 §3/§4/§6)

Per-workspace subscription + CAS-guarded mutations + a whole-queue push.

The waiting area is the parallel lane (`queue`) plus fixed-slot serial lanes
(`serial_lanes`, UI-04vo §1): a serial lane runs a lane-scoped exclusive chain —
the next entry waits until the previous lineage merges-and-cleans or is
discarded — while lanes run concurrently with each other and with the parallel
lane under one shared `slots` cap (`slots: 1` is still a global sequential
override). Completion is decided by the SERVER OBSERVING an open PR, not by the
session's self-report — so a bead moves `queue`/`serial_lanes` → `pr_wait` →
`done`. Nothing merges without a human `[머지]` click.

- `subscribe-worker-queue` / `unsubscribe-worker-queue` payload: `{ id }`.
- The first push is a snapshot (`seq: 1`); subsequent changes are
  `worker-queue-patch`:
  `{ type, id, seq, root_dir, set: Record<string, unknown>, unset: string[] }`.
  `seq` is continuous, starting at 2 for the first patch; unchanged content
  sends no frame. A sequence error follows the Monitor recovery rule above. Key
  rules are defined in [`app/data/keyed-patch.js`](./data/keyed-patch.js).
  Mutation reply queues overlay keys without resetting the subscription
  sequence; replies with an older queue `revision` are discarded.
- `worker-queue-snapshot` (push) payload:
  `{ type: 'worker-queue-snapshot', id, seq, root_dir, queue }` — `root_dir` is
  the workspace this snapshot describes (envelope addressing, not part of
  `queue`), so a client that already repointed to another workspace can drop a
  snapshot from a subscription the server has not torn down yet; the rest is the
  full queue (`revision`, `auto_advance`, `auto_advance_pause_reason?`, `slots`,
  `serial_lanes[]`, `serial_lane_count`, `queue[]`, `pr_wait[]`, `done[]`,
  `attempts`, `admission`, `cleanup_failed`, `exec_defaults`,
  `interactive_sessions`). `auto_advance_pause_reason` carries `'restart'` while
  the restart notice applies and is omitted otherwise or by older servers. A
  keyed patch unsets the field when the notice clears. An `admission` record is
  `{ reason, at, stale?, blockers? }`, where `blockers` is
  `Array<{ id, rig: string|null, status }>` carried ONLY by the
  `prerequisite_unmet` reason: the unmet `blocks` prerequisites the scheduler
  proved, same-rig (`rig: null`) and foreign alike (UI-d3i1 §5.1). A malformed
  list is dropped whole, and consumers fail-quiet on the key being absent (older
  server). The admission `at` is when the reason was recorded; the transient
  reasons `bd_snapshot_failed`/`gh_unavailable`/`git_error` are cleared on the
  workspace's next successful bd read (2026-10-01 stall-reconcile D4). An
  attempt refused by an automatic provider resume carries `auto_resume_refused`
  (the reason) and, from the same spec D2,
  `auto_resume_refusal: { at, count, kind, next_at }` — `kind` is
  `transient`|`wait` (retried automatically at `next_at`) or
  `closed`|`permanent` (`next_at: null`, never retried); the key is absent on a
  refusal recorded before it existed — plus the server-decorated, NON-persisted
  keys: `workspace_info: { slots, repo_ops }` — where `repo_ops` additionally
  carries `repo_id`, the canonical repository path the registered attachment
  resolved the declaration against, `null` where no attachment is registered —,
  `runner_catalog`, `execution_defaults`, `pr_observations` (per-`pr_wait` PR
  state + merge-gate verdict, memory cache only), `bead_titles`
  (`Record<bead_id, title>` for the `queue`/`pr_wait`/`done` beads, memory cache
  only), and `declared_base`. `bead_titles` is PARTIAL: only titles already
  cached travel, a miss simply has no entry and arrives in a later snapshot once
  the server's async lookup fills it. Consumers fail-quiet on the whole key
  being absent (older server) and on a missing entry — both fall back to
  displaying the bead id. `bead_labels` is likewise a non-persisted partial
  `Record<bead_id, string[]>` for the same `queue`/`pr_wait`/`done` beads. Its
  arrays are normalized from the same async `bd show` fill as titles and times;
  no entry means label truth is unknown (not an empty array), including when an
  older server omits the whole key. It is UI projection only and never Worker
  scheduler authority.
- An unattended pre-merge verification repair attempt carries
  `verify_repair: true` and uses the existing `conflict_resolution` card. A
  completion intent for a session-delivered PR carries `session_pr: true`.
- `interactive_sessions` is a record keyed by `<bead_id>:<kind>`, where `kind`
  is `resolve`, `inquiry` or `external_resume`. Each live session carries its
  `bead_id`, `kind`, `provider`, nullable `session_id`, `mode`, `source`,
  `fallback_reason`, `attempt_id`, tmux coordinates, `state`, `settled_at`, and
  `launched_at`. The server decorates each record with
  `discord_url: string|null`; a missing URL produces no link. Records exist only
  while the session is alive; ended session history is available through
  `get-bead-timeline` events of kind `interactive_session`. Missing records
  produce no session badges.
- A repository verification or deployment conversation carries one optional
  `shared_resolution` with `kind`, `current` (the only row accepting results),
  `beads`, `operations` and an optional `reason`. Worker, Monitor, detail and
  operation views use these associations for display and focus. Only the current
  opening can authorize placement. Timeline events retain the verified
  `discord_url`, `session_id`, operation `incident` and timestamp after the live
  record disappears.
- Each `interactive_sessions` record also carries four nullable turn fields
  written by the reconcile pass (UI-ri8n): `turn_state`
  (`running`|`question`|`limit`|`idle`, `null` until the first observation of
  the pane's `@agent_running`/`@agent_attention` options), `turn_state_since`
  (epoch ms of the last `turn_state` change), `last_message` (`{ text, at }` —
  the first line of the session's last assistant message, at most 160
  characters; `at` is epoch ms or `null`), and `last_message_read_at` (the
  transcript mtime the last read saw). An older server omits all four; a missing
  field renders nothing.
- A Worker conversation pins `conversation.result_record_version` and
  `conversation.result_record_row` when it opens. Version `1` requires a record
  on the second line of the completed assistant answer. The server compares the
  record with the conversation's session, transcript turn, and row. Missing or
  null versions use the legacy result prefixes. The last message excerpt and
  transcript drawer hide the record line.

- The `worker-resolve-in-session` response includes `source` identifying the
  fork origin: `attempt`, `session_ref`, or `fresh` (`null` when the launch
  response has no source). `mode` and `fallback_reason` retain their existing
  meaning.
- Worker and Monitor carry `attempts[attempt_id].session_return` on additional
  return targets only. `focus` offers selection of the original Worker window.
  `restore` offers the original stopped conversation, including a session lane
  with `cause: 'session_exited'`. Absence leaves the existing conversation,
  hold, recovery, pause and resolution projections in effect. These offers use
  stored evidence only. The click verifies current ownership and liveness. Send
  `worker-resolve-in-session` with `{ root_dir, bead_id, expected_revision }`
  and optionally the displayed `attempt_id`. A changed attempt or revision
  returns `conflict: true`. Selection gives `row: 'conversation'` and
  `session: 'already_running'`. Restoration gives `row: 'restore'`,
  `mode: 'resume'` and `source: 'attempt'` on success. The original attempt
  remains stopped. Its plain `inquiry` record tracks the window with
  `conversation: null` and no input or result processing. Only the separate
  `worker-attempt-resume` operation can restart that job. A reserved resume
  blocks opening a conversation. Running headless attempts have no window.
- `worker-resolve-in-session` handles `[이어하기]` for returns and
  `[세션에서 해결]` for separate resolution sessions (UI-18a5 §3.2): the server
  picks the launcher from the row — a park or recovery wait opens the
  same-session conversation, a session-owned `completing` external wait the
  session resume, a hold/detached external wait whose takeover marker outlived
  `TAKEOVER_SETTLE_MS` the failure conversation with
  `failure_class: '확인 필요'` and `reason: 'takeover_unresolved'` (UI-9w5l
  §3.4), any other failure row the failure conversation, and last a person's own
  pause (UI-6kj0 §3.1: `isUserPausedAttempt` — status `paused`, no `cause`, not
  withdrawn, not the session lane, an implementation attempt, with no failure or
  completing external wait in front of it) the same-session `inquiry`
  conversation with stop reason `paused`; the reply carries `row: 'paused'` and
  `failure_class: '일시정지'`, and a click on a pause already spent is refused
  `not_paused`. A pause alone never launches a conversation automatically.
  Before choosing a row, a live `interactive_sessions` record of the Bead (any
  kind) whose window is alive is focused with that kind's pane marker and the
  reply is `session: 'already_running'`, `row: 'conversation'`. A held Worker
  window may receive one conversation prompt on an explicit click. A draft, open
  question or earlier reply keeps the original input intact. A live legacy
  inquiry receives focus only. When ownership or liveness is uncertain, the
  server returns `window_unavailable` and leaves the window in place. A
  confirmed exit allows the usual row choice. The response adds
  `row: 'stop'|'failure'|'external'|'takeover'|'paused'|'conversation'|'restore'`.
  An `external` reply carries `mode: 'session'` and `owner_tmux`, and its
  `command` is the resume command the client copies on
  `owner_alive`/`owner_unverified`. A Bead whose conversation still holds a
  handoff reservation of any kind is refused `handoff_pending`.
- `interactive_sessions` records of every kind (`resolve`, `inquiry`,
  `external_resume`) launched since UI-18a5 carry `conversation`
  (`{ stop, wait_id, processed_message_at, message_excerpt, result, handoff, takeover_notified_at }`);
  `stop` is the entry block's `대화 사유` and `wait_id` names the external wait
  an 외부 작업 완료 conversation reopened. The optional flag
  `conversation.reentry: true` means the server requires a fresh user answer
  before accepting a result. The value `'unconfirmed'` indicates that the
  original transcript position is unavailable. Once readable, the server records
  the current position and waits for new input. The transcript boundary and
  answer receipt stay private. Legacy records without `conversation` keep the
  old rules. Plain restored conversations also omit result processing.
- `conversation_refusals` is a record keyed by bead id
  (`{ reason, at, kind: 'resolve'|'external_resume' }`): why the last failure or
  외부 작업 완료 conversation handoff was refused before it ran. The card shows
  `이어가기 거절: <reason>` in its `[이어하기]` tooltip; a new conversation for
  the Bead or the row's settlement removes the entry. An older server omits the
  key, which reads as no refusal.
- A `pr_wait` entry the server SYNTHESIZED for an external PR (UI-7agi §2) is
  marked `external: true` and carries `wt_present: boolean`. When the row comes
  from the external-PR registry it additionally carries that registry's own PR
  facts as OPTIONAL fields (UI-kyky §6.1): `foreign?: true` — the url names a
  repository other than this workspace's origin, so nothing here observes,
  merges or cleans it up —, `repo_slug?: string` (`OWNER/REPO`),
  `pr_url?: string` and `pr_number?: number`. Each travels only when the
  registry holds it, so an absent field means "not known", never a default. A
  row synthesized from `queue.merge_queue` alone carries NONE of the four: it
  has no registry row behind it. Consumers must not re-derive `foreign` from
  `repo_slug` — the origin comparison is the server's, and a foreign row's PR
  link is built from these verified values because the poller records
  `pr_repo_foreign` and never observes such a PR. Both the worker snapshot and
  the monitor pipeline read the SAME `withExternalPrWait` result through
  `decorateQueue`. A registry row whose Bead carries the enclosed foreign
  landing pins (`foreign_repo`·`foreign_path`·`foreign_base`) and whose url
  names the pinned repository (UI-k467) is NOT `foreign`: it carries
  `foreign_target?: { slug, repo_name }` instead, and this Worker observes,
  merges and closes it through that target. `foreign` now marks only the
  pin-less case.
- A `pr_observations[bead_id]` entry of a pinned foreign PR (Worker-delivered or
  session-delivered, UI-k467 §3.3) carries
  `foreign?: { slug, repo_name, base, path, handoff, base_sha, verify_declared }`:
  the target the PR was read in (`gh --repo <slug>`), and `handoff` —
  `foreign_deploy_unsupported`, `foreign_conflict_needs_human`,
  `foreign_pr_base_mismatch` or `null` — the `foreign_handoff` cause this
  observation turn judged (its `error` is then `foreign_handoff:<cause>`).
  `verify_declared`/`base_sha` are the fetched `foreign_base` tip's `[verify]`
  declaration the merge gate is judged by. A post-merge `foreign_handoff` is a
  `cleanup_failed` record whose `reason` is
  `foreign_handoff:foreign_deploy_unsupported`. An absent key reads as a
  workspace PR.
- `bead_timelines: Record<bead_id, { events: TimelineEvent[], log_path: string|null, log_expired: boolean, log_unreadable?: boolean, incidents?: IncidentLine[], failure_operation?: TimelineOperation, failure_recovery?: { summary: string, code?: string } }>`
  (record-timeline-retention §9) is the 실패 팝오버·파킹 타일 material of the
  beads whose card actually shows a failure or a park — an attempt in
  `failed`/`orphaned`/`parked`. `events` is that bead's LAST FIVE timeline
  lines, oldest first, each
  `{ event_id, at, bead_id, kind, summary, attempt_id?, detail?, log_path?, code?, incident?, operation? }`;
  `log_path` is the §4 read-resolution order's resolved path, and `log_expired`
  is `true` when that order found the transcript in NONE of its locations while
  the record does name one — the 180-day retention policy deleted it, which the
  tile renders as `만료됨`. `log_unreadable` is present and `true` when that
  order hit a storage fault instead of an absence (a permission or I/O error on
  a candidate); the tile renders that as `읽기 실패`, because a fault is not a
  deletion. Non-persisted, computed per snapshot, and fail-quiet BY OMISSION: a
  bead with no events and no log fact has no entry at all, and an older server
  omits the whole key. It rides the snapshot rather than a request because ADR
  14 makes `buildLanes` the only assembler of a card — a renderer that fetched
  its own rows would be a second assembly path for the same tile. The WHOLE
  timeline is a different question, answered by `get-bead-timeline`. UI-lx9o
  §4.2/§4.3: a timeline event's `summary` is dictionary words; a failure record
  also carries the raw `code` and an `incident` — the repo operation id (a
  deploy, or the post-merge job run a quick_fix landing stopped at), a quick_fix
  landing's per-settlement id (`<attempt_id>:landing:<at>`), or the attempt id
  for a session failure. `operation_failed` also carries `operation`
  (`{ kind: 'deploy'|'verify'|'job', exit_code?, summary?, retry_exhausted?, retry_same_error? }`);
  `summary` is the script's own error output, never a code or a sentence made
  from one, and `retry_same_error` needs both runs' log evidence confirmed.
  Every absent fact is an absent key. For a `failed`/`orphaned` attempt — the
  bead's latest implementation attempt, the one its card shows — the entry also
  carries `incidents`, the failed tile's 경위 picked from the WHOLE timeline:
  records sharing one `incident` fold into one line (`operation_failed` >
  `landing_step` > `attempt_failed` > `operation_recovery` speaks for it), a
  record without one — every line written before this change — stands alone,
  lines are ordered by time (a line without one keeps its place), and the line
  set is the failure incident, the three incidents just before it and the three
  most recent after it. Each line is
  `{ event_id, at, kind, summary, failure? }`; `failure: true` marks the
  incident the attempt's `quickfix_landing.incident` (else its
  `deploy_operation_id`) names, else the latest one holding this attempt's
  `attempt_failed` — when the landing names an incident the timeline lacks, only
  an `attempt_failed` not older than the attempt's `finished_at`. With no such
  record the server makes that line from the attempt's `cause` and `finished_at`
  and places it at that time, so such a bead is never omitted.
  `failure_operation` and `failure_recovery` are the failure incident's
  `operation` and latest `operation_recovery` line; when no line carries
  `operation`, `failure_operation` is read from the stored repo operation record
  the incident (else the landing) names. Each is absent without a record.
  `events` (the last five lines) is unchanged for the parked tile and the 확인
  필요 tile. A failing quick_fix landing write also stores
  `quickfix_landing.failed_step`, the step it actually stopped at, which the
  failed tile's badge reads as its `<단계>` (the resume `cursor` is not one).
- Timeline kind `guard_denied` records a tool command refused before execution,
  with `runner`, `reason`, and `command`. The session continues. Hook failures
  remain `guard_warning` (`guard_hook_error` or `codex_hook_not_loaded`).
- `bead_workflow: Record<bead_id, WorkflowSummary|null>` (UI-eey2 §9.2) is the
  stepper projection for the beads a LANE renders: `queue` ∪
  `serial_lanes[].entries` ∪ RUNNING attempts ∪ `pr_wait`. `done` is excluded —
  a finished bead draws no stepper. Non-persisted and PARTIAL on the same
  contract as `bead_titles`: a bead whose record has not been read yet has no
  entry and arrives in a later snapshot, and a bead whose enrich failed carries
  `null`. Freshness rides two hooks besides the 5-minute TTL — the server's own
  `bd show` readbacks after a metadata write, and the observation of a
  `bd update|close|dep` COMPLETING inside a running session's log.
- `bead_scope: Record<bead_id, { scope: string[], artifacts: string[] }|null>`
  (UI-qm12 §4.3) is the DECLARED scope — the spec front-matter `scope:` read at
  the workspace's pinned base, or, for a bead that resolves no artifact, its
  description's `## scope` section (UI-f1qy §4.3) — of the beads the waiting,
  running, PR 대기, 후보 and 세션 lanes render: `queue` ∪
  `serial_lanes[].entries` ∪ the 실행중 레인 beads ∪ `pr_wait` ∪ the runnable
  projection (UI-f3ma) ∪ `session_active` (UI-anna §3.1). The candidate rows are
  in so one can be judged against the queue BEFORE it is loaded into a lane;
  `pr_wait` and the session-held beads are in because a card standing in either
  lane answers the same "무엇과 부딪히나" question every other card does. A
  runnable or session-held bead's artifact set comes from its own
  `spec_id`/`plan_path` rather than the title cache, which has no record for a
  bead that never entered a lane; it is the same artifact set either way, so
  moving such a bead into a lane never changes its verdict. A bead that resolves
  NO artifact falls back to its description's `## scope` section on either path
  (UI-zw6j) — the runnable row carries the parsed section itself, and a session
  row, which carries no description, is read through the title cache, so a
  not-yet-filled record stays NO ENTRY until its fill fanout lands. Both parse
  the same section of the same description, so the verdict is the same one
  either way. The 실행중 레인 membership follows the client's own predicate
  (`activeAttemptStates`), so a paused or unhandled-failed tile is in the set
  too. `done` is the only lane outside it. Non-persisted and PARTIAL on the same
  contract as `bead_titles`, and fail-quiet at every level: nothing here can
  block or delay a snapshot push. Three values, deliberately distinct:
  - NO ENTRY — the scope has not been read yet, or the bead declares one
    nowhere: no artifact AND no `## scope` section in its description. Draw
    nothing.
  - `{ scope: [], artifacts }` — the one source was read successfully and
    declared no valid scope entry: every artifact (spec, and the plan when the
    bead pins one) at the base, or, with `artifacts: []`, the description's
    `## scope` section. This is 판정 불가 made visible, not "parallel is fine".
  - `null` — the read FAILED (artifact absent at the base, git error, unresolved
    base). Draw nothing.

  `artifacts` lists the paths the scope was read from, spec first, plan second.
  The client derives pairwise overlaps from this map itself, exactly as it
  derives dependency chains from `bead_blocked_by`; the server ships facts only.
  An older server omits the whole key, which consumers read as "skip the overlap
  derivation entirely".

- `bead_dependents: Record<bead_id, { ids: string[], root_dirs?: Record<string, string> }>`
  (UI-8x90 §6.2) is the OPEN follow-ups of the beads in exactly the `bead_scope`
  target set: `queue` ∪ `serial_lanes[].entries` ∪ the 실행중 레인 beads ∪
  `pr_wait` ∪ the runnable projection ∪ `session_active`. The material is the
  workspace list snapshot's `blocks_in` index — this workspace's own plus
  whatever snapshot each other visible workspace already had, peeked and never
  requested — and `root_dirs` names the peer workspace that produced a given id,
  with no entry for a same-repo one. Non-persisted, display only, fail-quiet.
  PARTIAL in a way `bead_blocked_by` is not: an EMPTY array means "none among
  the snapshots this process can see", NOT "none", because a peer with no
  snapshot yet contributes nothing. Consumers must therefore UNION this with the
  후보 행's `dependents_info` rather than letting either source win. The whole
  key is absent when this workspace has no snapshot yet or the lookup context
  would not assemble — that is 모름, and an older server omits it too.

- `done_relations: Record<bead_id, DoneRelation[]>` (UI-c9bj) is a sparse,
  display-only projection for Worker and session completions on both channels.
  Each target has `id`, a unique visible `root_dir`, and applicable flags
  `predecessor`, `dependent` and `discovered` for open issues, or `released_at`
  (epoch ms) for a closed predecessor. The client applies the existing seven-day
  window. Missing snapshots and ambiguous targets contribute no links.

- `bead_plan_groups: Record<bead_id, PlanGroup>` (UI-ruwu §1) is the plan 묶음
  (`PlanGroup` is the `plan_group` shape above) of the beads in exactly the
  `bead_dependents` target set, projected from this workspace's last snapshot —
  peeked, never requested. Only beads that belong to a valid group have an
  entry. Non-persisted, display only, fail-quiet: the whole key is absent when
  the workspace has no snapshot yet or no target belongs to a group, and an
  older server omits it too. Both the worker-queue and monitor-pipeline channels
  carry it, because both assemble their snapshot through `decorateQueue`.

- `bead_origins: Record<bead_id, { kind: 'prerequisite'|'followup', source_id, source_root_dir? }>`
  carries one full ID per sourced Bead, including grouped members. Closed rows
  outside the lanes carry `bead_origin` in lists and monitor `session_done[]`.
  `beadOriginFor` prefers sources with a retained blocks edge to this Bead, then
  creation over discovery, then ascending ID. Only a unique owner can establish
  a prerequisite or supply a target directory. Otherwise show a follow-up, even
  before the verdict arrives. Open only a confirmed matching target after any
  workspace switch succeeds.
- `show_bead_origin` on each workspace queue mirrors its saved `chips.from`
  (default true). A successful save refreshes worker and monitor subscribers.

- `direct_placement: Record<bead_id, { bead_id, root_dir, originals: [{ bead_id, root_dir }] }[]>`
  (UI-ntsg §4) lists the small prerequisites a person was told to queue. One
  entry is filed under the prerequisite's own id in the workspace that owns it
  and under each original in this workspace that waits for it. It lasts while
  the prerequisite is open, has no seat, run, PR or conversation, and still
  blocks the original. Turning `followup_auto_placement` back on does not end
  it. The key is absent when there is none.

- `spec_authoring_auto_open: boolean|null` and
  `spec_authoring_auto_open_effective: boolean` are the workspace's own choice
  to open the spec windows of its prerequisites and follow-ups by itself, and
  what applies now. `null` means it never chose and follows
  `config.toml [worker.direction_inquiry] enabled`. `workspaces_state` rows and
  the `queue_settings` readback carry both.

- Optional `resources` is the read-only `WorkerResources` projection from
  `types/worker-resources.ts` on both subscriptions. Each workspace sees its own
  rows keyed by Bead ID and a common machine summary. CPU is an estimate in
  logical cores, RSS is in bytes, and null means unmeasured. History holds at
  most 13 points from the current minute. Resource updates change only their own
  keyed fields and never advance the queue revision. Process identities, command
  lines, paths and environment variables stay local. A verified waiting run can
  include `wait_kind: "resource_wait"`, `wait_started_ms`, `wait_deadline_ms`,
  `next_check_ms` and `wait_reason` (CPU and server delay, critical memory, or
  continued sampling). Its v1 `reason: "capacity"` remains unchanged. A waiting
  run also carries what the common runner recorded about its wait for a seat:
  `seat_deadline_ms`, `seat_resubmits_used`, `seat_resubmitted_ms` and
  `promoted_ms`. Each is absent when the runner gave no value. A ready automatic
  deployment or pending manual receipt carries the same timing fields in `wait`
  with `reason: "resource_wait"`. A queue turn, verification slot and exit 75
  remain distinct. None of these displays authorizes a launch or retry. Optional
  `verification_runs` lists fresh host executions once per machine sample,
  including unlinked runs. Each entry carries only workspace, sample time, the
  public verification fields and an optional display-only `issue`. `issue.id`
  comes from the run record (`source: "record"`) or from the issue folder the
  process runs in (`source: "folder"`). `null` is a direct run outside an issue
  folder and absence means unknown. It never links usage or slots to an issue.
  Optional `limits` contains validated workspace limits. Counts and usage come
  from this single list, never from the number of observers. Missing
  measurements differ from zero. Workspace-local issue rows may reference this
  array through `run_indexes` and a handed-off `queue_check.run_index`.
  References apply only to the same `at_ms` sample. `queue_check.handed_off`
  marks a released implementation slot. Turn waits, result reuse and returns can
  appear without an active run. Unmatched IDs, request keys, private bindings
  and process identities stay off the wire. Optional `history_summary` is the
  host-wide rolling seven-day aggregation by UTC finish date. It includes
  warning counts, results, missing pressure, waits, reuse misses and the sum of
  repeated execution durations. When `idle` is true only this history is
  available.

- Each repository queue stores `placement_strategy` as `aggressive` (default for
  older queues) or `conservative`. Its value participates in the placement
  revision check. A strategy change leaves the current layout and lane count
  unchanged unless the operator also applies a placement.
- `placement_relations: Record<pair_key, PlacementRelation>` and
  `placement_status: Record<bead_id, PlacementStatus>` (UI-izba §4.5) are the
  Worker queue placement recommendation material. Types and the key function
  live in `server/placement/wire.js` (import-free, browser-safe). A pair key is
  `<a>|<b>` with `a < b` by UTF-16 code unit (`placementPairKey`), and every
  relation is read in that small-id orientation:
  `{ a, b, relation, source, basis?, overlap?, shared_files?, file_fallback?, overlap_guard?, in_lane?, confidence, jev_choice, judged_at, prefer?, prefer_confidence? }`.
  A direct `blocks` edge fixes the order and a cycle fixes a conflict. Other
  pairs retain the original jev choice and confidence. A required `a_first`,
  `b_first` or `conflict` needs 0.8. An accepted `merge_only` means independent
  work that may require adjustment when merging. Only conservative placement
  serializes that choice. `overlap` lists common paths and `shared_files`
  identifies exact file matches. Both strategies serialize uncertain file
  matches. Aggressive placement permits a shared file for `independent` or
  `merge_only` at 0.8. Conservative placement serializes shared files and
  requires `independent` at 0.9 for folder-only overlap. Other unadopted answers
  are `unknown`. A fixed `file` fallback records `judging`, `material_missing`
  or the failure reason in `file_fallback`. `only_files_pending` allows the
  conservative preview to use this fallback while the aggressive preview waits
  for the first snapshot, any required spec read and the pair answer.
  `in_lane: true` marks the `blocks` edges between members of one serial lane,
  shipped so the client can apply the store's lane ordering to a preview. The
  pairs covered are each placeable 후보 against the other placeable 후보, the
  waiting entries (parallel and serial) and the lane-occupying beads (실행중 ∪
  `pr_wait`). `placement_status` has one entry per placeable 후보:
  `{ state, reason?, done?, total?, only_files_pending? }` with `state` one of
  `ready` (every pair that needs jev has an answer, any confidence), `pending`
  (`reason` `judging` or `material_missing`), `unavailable` (`reason`
  `key_missing`, `http_<status>`, `timeout`, `connection_failed` or
  `schema_mismatch`), `fixed_only` (every pair fixed) or `no_counterpart`;
  `done`/`total` count the jev pairs whenever there is at least one.
  Non-persisted, never carries issue text or the jev key. Both keys are absent
  when the server runs no placement judgment (older server, or none installed);
  a placeable 후보 without a `placement_status` entry is 모름 and draws no
  `[추천 배치]`. Worker queue subscriptions, monitor observation and active
  recommendation requests can each schedule judgments for a workspace. They
  share the same cache.

- `session_active[]` (UI-0a2m) is the SAME per-repo bucket the monitor
  aggregation ships (UI-yrzu §4.1, row shape and semantics above): beads an
  interactive session holds `in_progress`, minus this snapshot's `queue` ∪
  serial lanes ∪ `pr_wait` members and active-attempt beads. The worker tab
  renders them as `kind:'session'` tiles at the tail of the running grid; they
  occupy no slot and count into neither `실행` nor `over_cap`. Non-persisted,
  riding the runnable cache's scan/TTL/invalidation: a cold subscribe answers
  `[]` and the filled list arrives on the fanout the scan's completion triggers.
  Consumers fail-quiet on the key's absence (older server).
- `execution_defaults` is the read-only display projection paired with
  `runner_catalog`. Shape:
  `{ supported, schema_version, source_commit, digest, session, orchestration }`.
  `session` decodes the exact pinned dotfiles harness artifact; `orchestration`
  carries launcher-owned `{ runtime, model, model_id, effort, speed }` facts
  resolved through the runtime catalog. Artifact absence, parse failure,
  provenance byte/digest mismatch, or unsupported schema produces
  `supported:false` with nullable facts; it never changes dispatch or queue
  persistence. Consumers also accept this whole field being absent from an older
  server and show `기본값 확인 불가` instead of reconstructing defaults.
- Preserved worktree or branch residue is disposed of during dispatch: resume a
  matching attempt, otherwise adopt the owned worktree, otherwise verify a
  backup in `discard-backups` and dispatch fresh work in the same tick. A
  changed backup identity or unknown observation is reobserved once. Unresolved
  residue and backup failure leave an individual `status: 'failed'`,
  `cause: 'stale_work_unresolved'` attempt. No admission or manual residue
  WebSocket operation is exposed. Legacy residue admissions are dropped on load.
  Successful dispositions emit `stale_work_auto` timeline events with summary
  `잔재 자동 처분 · <resume|continue|backup_fresh> · <cause>`; `detail` contains
  the backup path when applicable. They send no notification.
- A direct `quick_fix` landing with an admitted deploy may return before landing
  completes. Its attempt has `status: 'waiting'` and
  `cause: 'landing_deploy_wait'` and does not occupy an implementation slot.
  `quickfix_landing.deploy_wait` binds `repo`, `bead_id`, `attempt_id`,
  `target_base`, `merged_sha` and the requested `operation_id`. Its `state` is
  `queued`, `running`, `retry_pending` or `succeeded`. `started_at` is the
  verified start time in Unix milliseconds or `null`. The landing `cursor`
  advances from `repo_operations` to `post_merge_jobs` once deployment is proven
  and stays durable through cleanup and close.
  `quickfix_landing.deploy_operation_id` continues to name a terminal failed
  run. The Worker resumes these waits regardless of auto-advance.
- An unfinished implementation attempt may settle with `status: 'waiting'` and
  `cause_detail.recovery: { classification, disposition, reason, policy_schema: 1, no_progress?: { count, key } }`.
  Its original `cause`, summary, and other failure evidence remain intact. A
  recovery wait does not imply prerequisite blockers and does not emit
  `attempt_failed`; its timeline ending is `kind: 'session_ended'` with summary
  `대기 · recovery:<reason> — <original cause>`. Ordinary queue dispatch is
  fenced by `recovery_wait`; the recovery reason selects its continuation.
  `retry.migrated: 'unclassified_wait'` marks a policy-classified legacy wait
  loaded as `failed` with `retry.attempts: 0`; declared session recovery waits
  remain waiting. This migration starts no retry and sends no notification.
  Policy-classified unclassified endings and `session_failed:turn_failed` use
  `status: 'retry_wait'` with a per-Bead 2/5/15-minute retry ladder. A local
  recorded session resumes with its execution settings; without one, a new
  session inherits those settings. Exhaustion leaves `status: 'failed'`, the
  original cause and one failure notification, with the Bead open. Ending the
  retry timer keeps that budget on the attempt; an exhausted record has
  `retry.exhausted: true` and `retry.next_at: null`. Two identical repeats set
  reason `no_progress` and refuse provider automatic resume. These fields
  express waiting intent, not resume authority. The comparison uses cause,
  classification, normalized summary, head OID, verification result, PR URL and
  execution preset; incidental timestamps, attempt/run IDs and log SHAs do not
  reset it. Reconcile can reclassify the latest preserved implementation failure
  as waiting, with `reclassified_from: 'failed'` and `reclassified_at` inside
  recovery. Original cause, summary, retry, finish time and `attempt_failed`
  history remain. Dismissed, completed, discarded, superseded and live lineages,
  prerequisite/base-moved waits and matching environment failures are excluded.
  This pass requires both recovery contracts ready and launches the same inquiry
  for a newly reclassified stalled recovery.
- A provider recovery wait carries `provider_wait.resume` on its display reason.
  It is null without a schedule, or `{number, total}` counting scheduled session
  continuations. Account switches are separate. For a child switch, the queue
  decoration matches the planner's append-only reservation and result notes
  (workflow `implementation-transient-retry.md`) to the same attempt, unit,
  dispatch and two Codex launches. Only account numbers and a recognized outcome
  contribute to the headline. A live verification repair owns only its
  reservation's failed operation and subject. Its failure is context until that
  repair stops, and unrelated waits remain visible.
- An unheld `session_recovery_wait` with reason `provider` resumes the recorded
  session automatically. The latest implementation attempt must be `waiting`,
  outside every provider hold's members and targets, and free of the retroactive
  leaf-limit sweep's withdrawal, dismissal, completed-lane, discard, claim,
  in-flight resume and live/continued sibling exclusions. Session-lane attempts
  qualify only after their window closes and they settle as `waiting`. The
  leaf-limit sweep runs first; a hold created in that pass takes precedence. The
  next time is derived as `finished_at` plus
  `provider_wait_resume_delays_seconds[cause_detail.recovery.no_progress.count ?? 0]`.
  The two-rung timing setting defaults to `[3600, 18000]` seconds (each rung
  60–21600 seconds, displayed in minutes); an absent setting uses those
  defaults. No new schedule is persisted. Reconcile resumes due rows and arms
  one in-memory timer per workspace for the earliest future time, including
  after restart. Recovery policy readiness and `auto_advance` gate both
  resumption and the timer. Refusals preserve the record and spend no rung. The
  existing resume path uses `continuation: 'prior_attempt'`,
  `provider_auto_resume: true` and `auto_resume_kind: 'provider_wait'`
  (preserved across queue save/reload), with ordinary resume account resolution,
  no account override, switch origin, hold receipt consumption or
  `conversation_return`. `resumed_from` preserves the existing same-cause count:
  two identical repeats become `no_progress` and open the existing human
  conversation; a changed progress key resets the count. `provider` remains
  outside the conversation reason set. Each successful resume records
  `provider 대기 자동 재개 · 1/2` (then `2/2`) on the timeline without a Discord
  notification. Its card derives `next_check_at`, says it will resume
  automatically, and stays `normal` even past due; session continuation and
  discard actions stay available. Provider recovery also projects
  `⋯ 다른 작업 → Worker에 작업 재개 요청` using `worker-attempt-resume` with the
  preserved attempt ID; both tabs carry that operation through
  `tileResolveFields` to the shared continuation flow.
- Recovery waits requiring a decision use `worker-resolve-in-session` to select
  the live inquiry pane or fork the recorded session; discard remains available.
- A person may also continue a stop of `authority`, `credential`, `no_progress`,
  `unclassified` or the legacy `verification` and `reconcile` inside the
  original authorization (UI-npf7). An active attempt in the queue summary
  carries `human_resume`: null, or
  `{ stop_id, reason, window: 'open'|'closed', grant, pending? }`.
  `window: 'open'` is a window still waiting or paused with its wait, where
  `reason` may also be `failure` or `environment`. `grant` is true only for
  `authority`. `pending` stands only while a person's resume of this stop is
  reserved: `slot_wait` until a slot and its lane are free, else `delivery`.
  What holds a `delivery` up is in `continuity.reason` for an open window and in
  `resume_refused` for a closed one. The closed waits also project
  `⋯ 다른 작업 → Worker에 작업 재개 요청` with `worker-attempt-resume`, unless a
  conversation is open or ended with its own hand-back. Both tabs draw `▶ 재개`
  on an open window from `human_resume` alone. Their resume dialog sends the
  `stop_id` it was opened on with every retry, and its text as `grant` instead
  of `instructions` when `human_resume.grant` is true. A reserved question, a
  held question, a takeover, a prerequisite and every other reason offer
  nothing: `worker-attempt-resume` refuses them with `prerequisite_unmet` or
  `recovery_requires_inquiry`.
- Automatic inquiries use the parking launch gate and one-pane-per-Bead guard.
  The shared predicate selects `authority`, `verification`, `no_progress`,
  `reconcile`, session-declared `unclassified` (classification
  `session_recovery_wait`), and `prerequisite` with an empty blocks list. The
  attempt's `cause_detail.inquiry` stores the launch outcome; inquiry failure
  permits a click retry. Wait-reason verdicts send no Discord notification
  (UI-9w5l §3.6): `action_required` and `overdue` are read on the card, and the
  judge only retires `wait_notified` keys an earlier wait-reason push left,
  keeping the `external_wait:*` completion and `<bead>:redispatch:*` keys.
  Recovery subjects appear in

  blocked summaries, with `action_required` subjects counted once in
  `조치 필요`.

- A TERMINAL attempt inside `attempts` may additionally carry the non-persisted
  `impl_actor: { kind: 'delegated'|'main'|'mixed', model: string|null, effort: string|null, label: string, parts?: { unit, label }[] }`
  (UI-ys18 §5.1) — the actual implementer the attempt's own preserved
  `exec_receipt` names, derived on the server by the preset-comparison parser
  before the internal-field trimming removes `receipt_check`. It is a SNAPSHOT
  of what RAN: a later pin, preset or global-default change never rewrites it,
  and the wire never carries `receipt_check` itself. A multi-unit receipt whose
  units name DIFFERENT executors yields `kind: 'mixed'` (UI-obl0 §2.2), whose
  `label` is `<actor>/혼합` when every unit is delegated to the same actor and
  only effort differs, otherwise `혼합 <n>종` with n the count of DISTINCT unit
  executor labels; `parts` lists `{ unit, label }` per unit in receipt order and
  is present only on `mixed`. Only an unreadable, corrupt or absent receipt — or
  one with a unit that fails to parse — produces NO field at all, which is the
  same thing an older server sends; consumers fail-quiet on the absence by
  omitting the 완료 행's worker chip rather than falling back to current
  settings.
- A RUNNING attempt inside `attempts` additionally carries the non-persisted
  `last_event_at` (epoch ms) — when the server last saw a session-log line for
  that attempt (UI-53es §1). It is what the monitor row's live heartbeat reads;
  because a log line is not a queue transition, every session-log publish (live
  tail and post-restart re-attach alike) arms a 3-second COALESCED queue fanout,
  so a burst costs one snapshot per window. Live-only: a server restart drops it
  until the next line arrives, and consumers fail-quiet on its absence (no dot
  rather than a stale one).
- A RUNNING attempt also carries two further non-persisted fields (UI-eey2
  §9.3), both live-only and both absent when there is nothing to say:
  - `last_activity: { at, kind, text, tool?, command?, path?, result? }` — the
    attempt's last non-`thinking` transcript line, derived by a per-attempt
    incremental parser (`app/utils/transcript-lines.js`) so a claude `tool_use`
    carries the summary of its paired `tool_result`. `text` is truncated at 160
    characters. A parser fault keeps the last successful value rather than
    clearing it.
  - `legs: Array<{ role, runtime, model, state, ordinal, label }>` — the
    attempt's delegation legs, derived PURELY from the `delegation_sessions[]`
    launches and the `usage_legs[]` receipts it already carries. `state` is
    `live`/`done`/`failed`/`interrupted`. No total unit count exists in the
    durable vocabulary, so `label` names the ordinal only
    (`구현 unit 3 · codex`, `review-consult · codex`).
- An attempt may carry
  `usage_segments: Array<{ provider, role, scope_id?, turn_id, model, usage, observed_from?, observed_through?, partial?, partial_reasons?, cost_covered? }>`.
  These model-scoped root ranges survive terminal persistence and replay;
  `scope_id` identifies the thread, turn, model and proven attempt window.
  Observation bounds are epoch milliseconds; raw response IDs stay server-side.
  `partial:true` marks an incomplete observation. A known model still receives
  its configured price; completeness does not erase model identity. Unknown
  model ranges remain unpriced, and ranges without proven attempt ownership stay
  outside the attempt total. Partial state and its reasons survive provider,
  attempt, bead, workspace and comparison aggregation, including medians.
  `cost_covered:true` is present only on model-scoped token segments whose same
  terminal result group also carries a valid reported `total_cost_usd` segment.
  Their token counts remain in totals and model detail, while pricing excludes
  them from priced, estimated, and unpriced leg counts because that reported
  amount already covers the group once.
- An attempt may carry
  `codex_children: Array<{ thread_id, parent_thread_id, launch_id, agent_path, model, effort, status, started_at, completed_at, last_event_at, usage, usage_segments?, usage_partial?, usage_partial_reasons? }>`
  (UI-mn5u §6.2) — Codex NATIVE subagents observed from the rollout files Codex
  wrote, since `codex exec --json` carries no child event at all. It is a
  UI-owned OBSERVATION record: never workflow metadata, never an execution
  receipt, never a gate input, and it is NOT the external
  `delegation_sessions[]`/`usage_legs[]` receipt vocabulary — those validators
  stay strict and unchanged. `status` is `running`/`done`/`failed`/
  `interrupted`, where `interrupted` means the parent ended with no terminal
  evidence for that child, not that anything was killed. `usage` carries only
  the six Codex keys (`input_tokens`, `cached_input_tokens`,
  `cache_write_input_tokens`, `output_tokens`, `reasoning_output_tokens`,
  `total_tokens`) or null. Newly observed direct records produce the sum of the
  child's verified response segments within the attempt window. Legacy rows
  without such segments retain their last cumulative observation for individual
  display. Child segments carry `scope_id`, `turn_id`, `model`, `usage`,
  `observed_from`, `observed_through`, and optional partial state and reasons.
  Parent and child totals use verified direct contributions once, rather than
  adding cumulative snapshots to response usage. Unproven boundaries, missing
  child usage and unresolved receipt overlap leave the total partial. A running
  attempt gets the field as a live overlay; a settled one carries the normalized
  rows on its record. Consumers fail-quiet on its absence: no field means "not
  observed", never zero.

  Historical preparation is asynchronous and shares work for the exact connected
  attempt/session. Synchronous projections consume the prepared observation and
  never scan transcripts or run extra `bd` reads. Missing or truncated originals
  do not replace saved usage with zero. Parent termination alone does not prove
  child completion or a fully drained usage range.

- `declared_base: string|null` — what this workspace DECLARES as its target base
  (`docs/agents/repo-ops.toml` top-level `base`), read from the declaration
  only. An absent file or absent key travels as `'main'`, matching the
  contract's undeclared fallback; an unreadable file, a parse failure, or a
  `base` value that is empty / not a string / shell-unsafe travels as `null`, so
  a client can say "unknown" instead of claiming `main`. The five-step resolve
  (which fetches) stays on the dispatch path and never runs for this key, so a
  `declared_base` string means "declared", never "verified". Consumers
  fail-quiet on the key being absent (older server).
- `worker-queue-place` payload:
  `{ bead_id, lane?: 'parallel' | 's1'..'s5', index?, expected_revision }` — new
  entry and cross-lane move share this op (UI-04vo §5): the server removes the
  bead from its origin lane before inserting. An absent `lane` (or a legacy
  value) lands in the parallel lane; a serial slot beyond the configured count
  is rejected without a write. A successful placement also kicks the live
  dispatch loop (`tick`), so an auto_advance-ON queue with a free slot starts
  the bead without waiting for another trigger.
- `worker-queue-place-plan` payload:
  `{ root_dir?, plan_path, lane: 's1'..'s5', expected_revision }` (UI-ruwu §3) —
  puts a plan's issues into one SERIAL lane. The workspace is `root_dir`
  (validated like every Worker mutation: `bad_request` when it is not an
  available workspace; never silently the connection's), `lane` must be a
  configured serial lane (`parallel`, a malformed id or a slot beyond the
  configured count is `bad_request`). The server picks the targets from its own
  workspace snapshot: the plan group's members that are `open` and stand in no
  lane, in anchor order. Each target runs the same `checkWorkerQueueAdmission` a
  single placement runs; a refused one is not placed and comes back in
  `skipped: [{ id, reason }]` (reply-only, no refusal is persisted). One
  survivor takes the `worker-queue-place` path, none writes nothing, and two or
  more are added to the lane in ONE revision-checked mutation, then the `blocks`
  order correction applies; a member that became present concurrently refuses
  the whole op. Reply:
  `{ applied, conflict, reason?, placed: [bead_id], skipped, queue }`; `reason`
  is `snapshot_unavailable`, `plan_group_not_found`, `no_eligible`, `rejected`
  or the store's refusal such as `member_present`. A stale `expected_revision`
  is `conflict: true` with no write.
- `worker-placement-preview` requests missing judgments for
  `{ root_dir?, mode: 'append'|'replan' }` and returns the decorated queue. With
  `read_only: true` it only reads the queue.
- Monitor workspaces advertise `placement_batch: 1`. On preview, read
  `worker-placement-batch-status` with `{ version: 1, root_dir }` for server
  time and the first unfinished or most recent completed receipt. No history
  returns `state: 'none'`. Both batch operations require the same registered
  absolute workspace and writable connection. The monitor uses legacy sends only
  when the capability was absent before the click.
- `worker-placement-batch` takes
  `{ version: 1, root_dir, batch_id, issued_at, expected_revision, saved_strategy, placement_strategy, mode }`
  with these additional fields.
  - `append` includes ordered `groups: [{ ids: string[], preview_lane }]`. Every
    ID occurs once. Each nonempty group is atomic. The preview lane orders
    checks that share a destination. The server calculates actual positions,
    checks admission and keeps the approved group order.
  - `replan` includes `chosen, unchecked, display_order, layout, pins` as in
    automatic `worker-queue-replan`. A bead that is declined, still cannot be
    read after its last attempt or cannot be registered is left out as if it had
    been unchecked, and a waiting one keeps its seat. The server recalculates
    the layout for the rest without moving a waiting bead the sent layout left
    in place, then applies that layout atomically. The left out beads end
    `rejected` with their own reasons. When none of the beads to seat or move is
    left, the queue and the strategy stay as they were. A stale selection or a
    recalculated layout that fails its checks rejects the whole unit.
  - A different final strategy requests one change with the first successful
    queue update. A click creates one random `batch_id` shared across roots. The
    original request, deadline and send count are saved per browser origin,
    profile and workspace before sending. A slow workspace history read keeps
    its original selection and shares this server's preview clock. It waits for
    a confirmed history result before sending while other workspaces proceed. A
    dismissed result stays closed across reloads. Up to five independent
    submissions run concurrently. A receipt frees the slot immediately.
    Repeating the identical input returns the existing result even after the
    seats leave the queue. Changed input returns `batch_conflict`.
- `worker-placement-batch-status` with
  `{ version: 1, root_dir, batch_id, issued_at }` reads that receipt without
  triggering work. Both requests return
  `{ version: 1, root_dir, server_time, state, batch_id?, issued_at?, items?, strategy_saved? }`.
  An `accepted` receipt is durable. A `done` receipt records all outcomes. Each
  item carries `{ id, state, position?, reason? }` with state `processing`,
  `placed`, `reused`, `moved`, `unchanged` or `rejected`. Positions include
  warnings and fallback reasons. The private selection and processing journal
  stay out of subscriptions and replies.
- Both operations have a 10 second response deadline. After a lost reply,
  reconnect or reload, read by the original ID first. Only a matching versioned
  `absent` within the acceptance window allows another send of the identical
  request, at most twice beyond the first attempt. A failed read, `unknown`
  history or `expired` request never permits replay. Retry failed reads from 1
  second with exponential backoff capped at 30 seconds. Five consecutive
  failures pause polling until reconnect or explicit status check. Server
  admission reads reserve each attempt durably before execution and permit at
  most two more attempts for transient failures. An attempt waits 30 seconds for
  its reads. A read still open then is reported as `check_timeout` and the next
  attempt of the same turn waits for that same read without starting it again,
  as it keeps a read that already passed. A read from a superseded turn cannot
  commit later. A rejected item carries its own failed reason, and
  `<id> · <reason>` when another member of its append group caused the
  rejection.
- Times are Unix milliseconds. Derive `issued_at` once from `server_time` at
  preview plus monotonic elapsed time to the click. The server accepts new
  receipts for 24 hours from issue, retains completed ones through that window
  and for at least 24 hours after completion, and resumes unfinished work even
  after the window closes. Defer, cancellation and conflicting changes
  invalidate affected units across restarts. A placement and its terminal item
  results share the same queue-file replacement.
- `worker-placement-rejudge` accepts `{ root_dir?, mode?, request_id? }` and
  refreshes judgments for the selected mode. Replan includes waiting pairs. Its
  receipt is `{ cleared, request_id, root_dir, total, reason? }`. The server
  uses the request envelope ID when the payload omits `request_id`. A zero total
  comes with `empty`, `key_missing`, or `no_input`.
- `worker-placement-refresh-progress` goes to the requesting connection with
  `{ request_id, root_dir, total, done, failed, changed }`. Each pair and
  foundation judgment counts once. `done` includes failed judgments and targets
  that became ineligible (`changed`). Progress can arrive before the receipt.
  Each judgment operation leaves the placement queue unchanged.
- `worker-queue-set-placement-strategy` accepts
  `{ root_dir?, expected_revision, placement_strategy }` from a preview. It
  saves the strategy alone after checking the placement revision.
- Worker and Monitor subscriptions advertise `auto_position: true` and
  `queue_actions: 1`. For `worker-queue-place` send `auto_position: true`,
  `bead_id` and the original `expected_revision`. For an atomic
  `worker-queue-place-bundle` use ordered `bead_ids` instead of `bead_id`.
  Include `root_dir` when targeting a specific workspace. Optional `lane` and
  zero-based `index` are explicit constraints. A named serial lane that is not
  active yet is opened with every lane before it, up to `s5`, in the same write
  as the seat. The UI can include a deliberate `placement_strategy` change.
  Never mix these requests with `append_preview`, `binds` or `steps`. The
  automatic response includes `revision`, `applied`, `conflict`, the latest
  `queue` and, on success, `positions` as described under the HTTP API.
- Legacy UI requests for `worker-queue-place` and `worker-queue-place-bundle`
  can include
  `append_preview: { chosen, display_order, placement_strategy?, policy? }`. The
  server checks the proposed steps again using this strategy before committing
  it with the placement. The preview can warn about concurrent work. Only
  explicit confirmation sends `worker-queue-place`, and recalculation cannot
  move or bind another issue. The server still accepts `policy: 'automatic'` for
  a legacy single request. The automatic recommendation API keeps its stricter
  conflict exclusions. Omitting the strategy preserves the saved value. A stale
  proposal returns the latest queue for another preview.
- `worker-queue-replan` accepts
  `{ root_dir?, expected_revision, chosen, unchecked, display_order, pins, layout, placement_strategy? }`.
  With `auto_position: true` the server recomputes the selection on the latest
  snapshot, retaining unjudged waiting rows and explicit pins. Legacy requests
  require the exact preview revision. `chosen` and `unchecked` identify new
  candidates, `pins` maps fixed IDs to lane and zero-based index, and `layout`
  maps each lane to its ordered bead IDs. A changed proposal returns
  `{ applied: false, conflict: true, queue }` for another preview. Success
  returns `{ applied: true, conflict: false, queue }`. With
  `auto_position: true` a bead that fails its single admission read or cannot be
  registered is left out as in a batch `replan`, and the reply names it in
  `skipped: [{ id, reason }]`. The key is absent when nothing was left out. A
  success that skipped a bead carries the `positions` of the rest. When none of
  the beads to seat or move is left, nothing changes and the reply is
  `{ applied: false, conflict: false, skipped, queue }`. A legacy request is
  still refused whole over one failed bead.
- `POST /api/worker/queue/recommend` reads `{ root_dir, bead_ids }`. Responses
  containing a `request` also carry read-only `placement_strategy` and
  `merge_risks: [{a, b, paths}]` at the top level. The list contains each
  overlap permitted to run concurrently with the returned placement once, with
  IDs in small-ID order and an empty path list when unknown. No risks yields
  `[]`. Unresolved warnings remain separate. HTTP placement requests cannot
  change the strategy.
- `worker-queue-reorder` payload:
  `{ bead_id, lane?: 'parallel' | 's1'..'s5', to_index, expected_revision }` —
  reorders within one lane; cross-lane moves go through `worker-queue-place`.
- `worker-queue-toggle` payload: `{ on, expected_revision }` — persists the
  legacy independent `auto_advance` surface and, on turn-ON, kicks the live
  dispatch loop (`tick`).
- `worker-automation-toggle` payload: `{ on, expected_revision }` — persists
  only `auto_advance` (CAS) and, on turn-ON, kicks the live dispatch loop
  (`tick`); it never reads or writes `auto_merge` or the merge queue.
  `worker-merge-auto-toggle` is the only message that changes `auto_merge`.
- The `worker-queue-snapshot` carries `repo_operation_policy` — the projection
  of the PINNED contract copy `generated/contracts/repo-operation-policy.json`
  (an exact byte copy of the dotfiles artifact, with its source commit and
  digest in the sibling provenance file). Shape:
  `{ schema_version, supported: boolean, source_commit, digest, worker_automatic: string[], resolution_ladder: Record<string,unknown>[], after_ladder: string, after_ladder_recovery: object|null, manual_human_fix: string, never_automatic: string[] }`.
  The lists and the ladder are the contract vocabulary VERBATIM: membership is
  decided by the contract alone, never by server or client code. A client
  renders each token through a display dictionary and MUST fall back to the raw
  token, so a contract that gains an entry shows up without a client change.
  `supported` is the consumer decoder guard: it is `false` whenever
  `schema_version` is anything other than `4`, structure is unusable, or byte
  count, SHA-256, recomputed Git blob or source provenance does not match.
  Recovery readiness and automatic handoff require both this policy and the
  work-recovery policy to validate. Under schema 4 the ladder holds exactly one
  AUTOMATIC step (`script_retry`); there is no repair-session step and no
  user-triggered resolution entry. `after_ladder_recovery` is a deep copy of the
  contract's rules for preserving the raw failed operation and classifying
  waiting or an ordinary workflow repair handoff; it is `null` when absent.
  `supported: false` stops that automatic ladder step only.
- The `worker-queue-snapshot` carries `repo_operations` — the operation cards,
  newest `requested_at` first. Each card:
  `{ operation_id, kind: 'verify'|'deploy', repo_id, target_base, target_sha, target_tree, effective_base_sha, script_path, script_blob_sha, script_mode, state: 'queued'|'running'|'succeeded'|'failed'|'retry_pending', requested_at, started_at, finished_at, elapsed_ms, exit_code, signal, log_path, log_digest, output_tail, subjects, failure, failure_kind, verify_stage, retry: { status, first_fingerprint, first_failure, blocked_reason, absorbed }, source: 'automatic'|'manual', dismissed, superseded_by }`.
  `output_tail` and `failure.detail` are SANITIZED (credential-shaped substrings
  redacted) and the tail is bounded — the full log stays behind `log_path`. The
  optional `repo_operations[*].recovery` field carries
  `{ classification, disposition, reason, code_defect, prover, proof_gap, policy_supported, handoff }`.
  `prover` is `deterministic_owned_script_failure` only when the same pinned
  script failure reproduced after the single retry, its summary announces a
  script failure, and summary/detail contain no environment or auth pattern.
  Otherwise it is `null`; reproduced but unproven failures wait for verification
  with `proof_gap: 'env_or_auth_pattern'|'no_script_failure_line'`. A
  `policy_supported: false` wait is rejudged from raw evidence when support
  returns, preserving the handoff and unknown-outcome evidence. Optional
  `outcome_uncertain: true` preserves a missing retry terminal marker even when
  the ledger retains the first failure and policy support is unavailable. This
  prevents that copied first failure from becoming reproduction proof. `handoff`
  is `null` or
  `{ key, state: 'reserved'|'bead_recorded'|'reused', handoff_bead_id, reserved_at, recorded_at, error, placement?: { route: 'quick_fix', receipt, lane: 'parallel', placed_at } }`.
  Missing or malformed recovery evidence renders nothing. Raw operation state,
  failure, logs, exit, retry and partial effects remain unchanged. A handoff key
  hashes repository, operation kind, target SHA, script blob/mode and failure
  fingerprint. An open repair for the same key is reused across operations and
  restarts; only a confirmed closed repair permits a new reservation on another
  operation. A returned repair id is retained before dependency writes, and
  missing responses are reconciled by `repair_key` metadata before creation. The
  new issue is read back and checked against the quick-fix handoff contract. Its
  `검증 bundle` carries a measured-record `baseline_red` line
  (`command=…, base=<target_sha>, exit=<exit_code>`) rather than a re-run
  command, and an operation without an integer exit code is not classified as a
  code defect at all — the recovery classifier waits instead of writing an
  unusable line. After the checker passes, one update pins `route=quick_fix` and
  the `quick_fix_review=worker@<digest>` receipt; a second readback must
  recompute as reviewed before placement. Existing routed and placed issues are
  adopted. Errors retain the same reservation for restart; absent placement
  means the handoff is incomplete. Repair PR creation alone does not complete
  the original cleanup. Bead history records
  `kind: 'operation_recovery', seq: operation_id` with
  `복구 분류 — <disposition>:<reason|repair> · <failure code>` and
  `kind: 'repair_handoff', seq: handoff.key` with
  `수정 인계 — <handoff_bead_id> (<reused|created>) · 배치 parallel`. Each
  subject gets the same replay-safe event identity in its `events.jsonl`; queue
  state stores no history. The shared `wait_reasons` model adds one `recovery`
  row for an unfinished subject with an operation handoff:
  `수정 작업 대기 · <handoff_bead_id> · 원인 <failure code>`, an issue target,
  and release `수정 Bead의 PR·배포 뒤 [정리 재시도]`. Handoff rows remain
  `normal`, with no decision verdict or session actions. Operation waits without
  a handoff use `action_required/decision` and session actions, with the first
  failure summary line, falling back to the recovery sentence or reason token.
  Existing attempt recovery and prerequisite rows take precedence, so one
  subject never gets two recovery rows. `failure_kind` is a DISPLAY token: it is
  `verify_script_failure`, `deploy_script_failure`,
  `interrupted_without_terminal_exit`, or — for every other failure — the raw
  `failure.code`. There is no `other` token and no allowlist behind it, and a
  client MUST render an unknown token verbatim. A failed card carries no resolve
  affordance: the only automatic step is `script_retry`, whose outcome
  `retry.status` reports (`unconsumed`, `consumed`, `absorbed`,
  `not_applicable`) with `retry.blocked_reason` (`schema_unsupported`) when it
  could not run at all, `retry.first_fingerprint` for the failure it absorbed,
  and `retry.absorbed` when it did. `retry.first_failure` is the FIRST attempt's
  failure record (`{ code, fingerprint, detail, interrupted }`, `detail`
  sanitized like every other one) — the only way a card whose retry produced a
  DIFFERENT failure can name the one it started from. `source` is provenance,
  not state: `manual` is a 배포 실행 click, everything else is `automatic`.
  `dismissed` removes a row from the 해결 필요 tally only; the record keeps its
  failure and its evidence. A record that cannot be read as a complete operation
  is DROPPED rather than projected partially.
- `wait_reasons[]` carries `kind`, `subject: { bead_id, root_dir }`, `headline`,
  `release`, optional timestamps, `verdict`, optional
  `verdict_reason: { code, message }`, optional `resolution`, `targets`,
  `actions`, and `notify_plan`. Every `action_required` reason carries at least
  one resolving op (not `worker-discard`, not a re-read such as
  `external_wait_check`) and `resolution: string`, a sentence naming that button
  and whether it stands on the card or only in the detail panel (UI-9w5l §3.1);
  a state no button resolves is never `action_required`. The card draws it as
  the first `해결 — …` line of the 대기 판정 근거 popup and before `release` in
  the detail body; a live conversation's line (Discord link, else the tmux
  window) takes precedence. A missing `resolution` draws no line. Kinds are
  `prerequisite`, `prerequisite_foreign`, `provider_hold`, `retry_wait`,
  `awaiting_user`, `recovery`, and `external_job`. The first six fold into four
  client labels: 선행 대기, 공급자 보류, 재시도 대기, 세션이 멈춤; external work
  keeps its own row. Verdicts remain `normal`, `overdue`, and `action_required`.
  Only provider holds, scheduled retries, and external jobs can be overdue.
  Recovery waits identified by `isSessionStalledRecovery` always use
  `action_required/decision`, with the first `cause_detail.summary` line after
  `blocker:` as the headline (fallback: recovery release sentence or reason
  token). Their only actions are `worker-resolve-in-session` and
  `worker-discard`, matching parked sessions. A person's own pause (UI-6kj0
  §3.2) gets an `awaiting_user` reason only while its `${bead_id}:inquiry`
  conversation awaits the answer; its actions are `worker-resolve-in-session`,
  `worker-conversation-handoff` and `worker-discard`. The card draws no verdict
  chip or body from it: the handoff is the paused tile's `▶ 재개`, disabled
  while the conversation runs a turn. Prerequisite waits are always `normal`,
  whatever the blocker's status or labels (UI-9w5l §3.2). Remaining verdict
  codes are `reset_passed`, `probe_stalled`, `retry_stalled`, `decision`, plus
  external-job codes `check_overdue`, `settle_overdue`, `observe_failing`,
  `service_down`, `monitor_stopped`, `resume_failed`, `wait_key_missing`,
  `wait_record_missing`, and `takeover_unresolved`. The retry grace is five
  minutes; recovery never emits `settle_overdue`.
- `completion_status[bead_id].hold.reason` preserves verification failures:
  `verify_cmd_spawn_error` and `verify_cmd_timeout` display 검증 명령 실패 —
  환경 확인; ordinary verification failures display 검증 실패 — 수정 push 대기.
  A failed or cancelled pre-merge verify keeps the single `[머지]`, which sends
  `worker-merge-direct` and merges without re-running it (UI-ttvg). After that
  merge the first post-merge verify starts one `retry_of` successor to a failed
  or cancelled pre-merge record for the same identity instead of adopting it.
- A held deployment can retain its running state after the child exits. The
  direct landing card reads `quickfix_deploy.execution_hold` and `hold_reason`
  before displaying a timer. Only a matching live early inquiry sets
  `diagnosing: true`. An inquiry does not authorize a retry or release. A failed
  comparison with a verified live instance may spend the existing retry on
  readback only. The adapter refuses a changed checkpoint.
- For an unresolved deployment, `worker-resolve-in-session` takes
  `{ operation_id, repo_id, attempt_id, target_sha, expected_revision }`. A
  matching hold opens the same diagnostic context as an automatic inquiry. A
  live inquiry uses `focus_only` and `focus_started` to select the original
  window. Neither action releases the hold or retries the deployment.
- `worker-repo-operation-confirm-deployment` requires
  `{ repo_id, operation_id, attempt_id, target_sha, confirmed: true }` for a
  deployment the operator has checked. The server verifies that the held attempt
  ended and takes the shared deploy lock without waiting. Only
  `deployment_unconfirmed` can move to `failed`; a hold whose `hold_reason`
  starts with `cancelled:` (a person cancelled the running deploy) moves to
  `cancelled` instead, and the prompt says so. The operation retains its
  evidence and retry history. No deployment is launched by the confirmation. A
  refusal returns `{ ok: false, reason, queue }`.
- Repository settings send the same deployment confirmation with `root_dir`,
  `expected_revision`, the stored `state`, `execution_hold`, `hold_reason` and
  `service_checked: true`. This form also accepts a held automatic deployment
  with a fixed timeout. Under both locks the Worker checks the selected revision
  and invocation and first evaluates genuine success evidence. The service check
  never supplies success evidence. Settings also include `root_dir`,
  `target_sha` and `expected_revision` on
  `worker-repo-operation-cancel-running`. A duplicate stop request sends no new
  signal.
- Settings use `worker-repo-operation-dismiss` with `{ root_dir, removal }` and
  **no top-level operation_id**. The original failed-card acknowledgment stays
  separate. `removal` contains `action`, `repo_id`, `operation_id`,
  `expected_revision`, the stored `state`, and nullable `attempt_id`,
  `target_sha`, `execution_hold`, `hold_reason`. A receipt without an execution
  uses its own operation ID for observation. A missing attempt cannot authorize
  a write.
  - `stop_condition` requires `confirmed: true` and acknowledges only the
    current unexpired automatic condition wait, preserving its failure.
  - `recheck` inspects one invocation once. It never launches, retries or
    signals. A response containing `bead_ids` offers an individual waiting
    cancellation after proof of non-launch. `cancel_wait` echoes the exact list
    with `confirmed: true` and repeats the evidence checks under lock. These
    exceptions never appear in `cancel_bead_ids` or bulk removal.
  - `{ action: "snapshot" }` needs no other removal fields. It reads the current
    decorated queue after a conflict, lost reply or HTTP cancellation. Replies
    contain `{ ok, applied, reason?, bead_ids?, queue }`. A read or preview has
    `applied: false`. An uncertain write is never resubmitted.
  - Active cards include `attempt_id` where known. `affected_bead_ids` and `prs`
    include prior attempts and shared PR bindings. An empty impact list means no
    linked issues. Absence conveys unknown impact. Waiting cancellation
    continues to use `POST /api/worker/repo-operations/cancel` with
    `{ root_dir, operation_id, expected_revision }`. A batch advances only with
    an acknowledged newer revision and stops at the first refusal, conflict,
    unknown result or repository change.
- `worker-repo-operation-verify-run` accepts
  `{ repo_id, request_id, root_dir? }` with the same repository and write checks
  as deployment. A request key is required. Replaying it returns the same
  operation ID. A new key verifies the freshly resolved base tip in an isolated
  checkout. Its manual record in `repo_operations` cannot supply a PR receipt or
  cover an automatic failure. Both manual actions leave the workspace's
  automatic opt-out unchanged. Terminal manual failures use
  `worker-resolve-in-session` with the execution `operation_id` and
  `expected_revision`. A deployment receipt identifies that execution by
  `execution_id`. Verification never authorizes deployment handoff.
- `worker-repo-operation-deploy-run` accepts
  `{ repo_id, placement?, request_id?, root_dir? }`. The caller must have write
  access and name the registered repository from
  `workspace_info.repo_ops.repo_id`. Settings send `front` by default or
  `normal` in ordinary insertion order. Each confirmation has a fresh
  `request_id` (1–128 ASCII letters, digits, underscores or hyphens). Reuse it
  with the same placement after a lost reply. A duplicate returns the original
  receipt even after completion. A changed placement returns
  `deploy_request_conflict`. Omitting placement means `normal`. An explicit
  placement requires `request_id`. Legacy calls with just `repo_id` get a new
  key per call. There is no client target or revision guard.
  - `{ ok: true, operation_id, queue }` acknowledges durable admission. The
    stable receipt is in `queue.manual_deploy_requests[]` with the request key,
    repository, placement, insertion order, time and state. While waiting,
    `execution_id` and `target_sha` are null. Once bound, the same receipt names
    the run in `repo_operations`, its target, state and any failure or hold
    reason. Reconnects and snapshots use the same IDs.
  - `{ ok: false, reason, queue }` rejects invalid input, an unavailable target,
    a missing declaration, conflicting reuse or a failed write
    (`deploy_request_save_failed`). Without a reply admission is unknown.
  - Front insertions run newest first after the active operation ends. Unstarted
    automatic work, retries and ordinary clicks wait behind them. Both choices
    use a fresh registered base resolution under the deployment lock. Divergent
    history, a failed read or lost authority stops that request. A new
    confirmation may rerun an identical target. Outstanding automatic deliveries
    require a verified successful run covering their target and every subject on
    the same repository and base.
- `worker-queue-set-repo-ops-auto-resolve` accepts
  `{ root_dir, expected_revision, enabled: boolean }`. Only the selected queue's
  `repo_ops_auto_resolve` changes (default false). Automatic verify/deploy
  failure conversations also require the effective global
  `conversation_auto_launch` flag. Manual conversation actions remain available.
  The reply includes `{ applied, conflict, queue }`. On conflict use the
  returned queue. On a lost reply read `get-session-defaults` with
  `with_revision` and `with_queue` instead of resending the write.
- `worker-queue-set-spec-authoring-auto-open` accepts
  `{ root_dir, expected_revision, enabled: boolean }` and sets
  `spec_authoring_auto_open` of that queue, on the same conflict and lost-reply
  terms as `worker-queue-set-repo-ops-auto-resolve`. No operation takes the
  value back to "never chosen". When the switch comes on, the server opens the
  spec windows of the workspace's own prerequisites it had kept closed, once
  each. The global `conversation_auto_launch` flag does not apply, except to the
  repair of an original's own tool failure, which follows that flag alone.
- Failed deploy cards with `failure.code === 'condition_wait'` carry a redacted
  `failure.summary`. Only `condition_wait: true` with a finite `next_retry_at`
  indicates a scheduled automatic check.
- `worker-queue-set-slots` payload: `{ slots, expected_revision }` — the
  concurrency cap (lower bound 1).

- `worker-queue-set-serial-lane-count` payload: `{ count, expected_revision }` —
  resizes the fixed serial-lane set (1..5, UI-04vo §1). Truncated lanes return
  their waiting entries to the parallel tail; active lineages are untouched. The
  retired `worker-queue-set-pr-wait-hold` toggle is no longer a route — serial
  lanes carry the hold-until-merge meaning now.
- `worker-queue-snapshot` additionally carries `serial_lanes` /
  `serial_lane_count` (durable), plus the non-persisted `bead_blocked_by`
  (direct `blocks` blocker ids, partial cache — OPEN blockers only: a same-rig
  dependency whose `status` is `closed` is dropped at the source, matching what
  `bd ready` already ignores; a foreign dependency carries no status on the edge
  and stays listed here, and the monitor aggregation drops it once the owning
  rig reports it `closed`). Its id set — shared with `bead_titles`, `bead_times`
  and `bead_labels` — is `queue` ∪ `pr_wait` ∪ `done` ∪ the serial lanes ∪ the
  실행중 레인 beads (UI-anna §3.2), the last so a bead a SESSION started, which
  stands in no lane array, still carries its blockers. Also `lane_states` — per
  serial lane `{ occupied_by, order, corrections, cycle }` derived fresh on
  every snapshot from durable occupancy and blocks edges.
- `worker-queue-remove` payload: `{ bead_id, expected_revision }` or
  `{ bead_ids, expected_revision }` (WebSocket only). Send exactly one form. The
  batch takes a nonempty list of nonblank strings. It removes only confirmed
  parallel and serial waiting entries in one revision. Active attempts, pending
  retries, held attempts, PR waits and ongoing discards stay in place. A
  non-conflict batch reply adds `removed` and `skipped` (unique ID arrays) and
  `remaining` (parallel plus serial entry count). All skipped means
  `applied: false` without a write. A conflict requires a new selection. Invalid
  lists return `bad_request`.
- On an opted-in Worker window, both implementation lanes expose
  `attempt.continuity` with `phase`, `slot`, optional `question` and `reason`.
  The phases are `work`, `conversation`, `waiting`, `pausing`, `paused`,
  `resuming`, `closing` and `closed`. Only a confirmed stop releases the slot. A
  pause in progress replies with `pending: true` and `paused: false`. Explicit
  resume returns to the original question if still open. Withdrawal keeps the
  worktree and ends automatic return. A stopped window also carries `wait`, the
  recorded wait token that `reason` can lose to a passing refusal or a pause,
  and `stop_id`, an opaque id that a pause, a restart and the session's own idle
  compaction keep and the next stop replaces. A window prompted by hand while it
  waits, a newer process in it, or a new turn the server cannot explain is the
  next stop too, and ends a resume reserved for the earlier one. `reserved` is
  true while a person's resume is still owed to it. The session identity, draft,
  decisions, permission text and operation requests remain private. A direct
  user session retains its existing controls.
- A `blocks` prerequisite linked after a window stopped on a reason that
  `human_resume` covers is the issue that fixes the stop (UI-npf7). While one is
  open, `wait` is `prerequisite` and the serial lane is free, as for any
  prerequisite wait; `original_wait` keeps the reason of the stop and `fix_ids`
  the linked issues. When every one of them reads `closed` and `auto_advance` is
  on, the same window continues once, without a permission. `fixed: true` says
  they are all closed while `auto_advance` is off, and `human_resume` then
  offers the original reason again. An unlinked issue leaves the list, and an
  empty list returns the stop to `original_wait`. Prerequisites linked before
  the stop never count, nor do any for a closed window.
- A running hub attempt reports `hub_unconfirmed: true` after five minutes
  without a current window observation or request status, including time when
  the original process cannot be checked. The Worker and Monitor cards show 세션
  연결 확인 필요. The Worker sends one notification per interval and keeps the
  slot. A current observation clears this flag independently of the Codex
  `session_unconfirmed` flag. Finished attempts never raise the alert.
- A live pane with the attempt marker can survive the execution that created it.
  Once both the original bootstrap and its process group are gone, the Worker
  records the exit independently of the restored pane. A bootstrap started
  before this boot cannot own a reused group number. All automatic
  implementation runners and lanes check the same delivery evidence on exit. An
  unreadable issue or delivery is checked again before settlement.
- A settled attempt can have `hub_phase: 'closed'` and a `restored_window` check
  pending. The old window holds no slot. The Worker checks both current and
  archived attempts. Only the local `worker-restored` extension can close a
  rebooted window for a completed attempt, a due retry, a reserved failure
  resume, or a prerequisite return at the head of its lane. Human resume
  requests only check whether the window is gone. An unreadable observation or
  an outstanding close (`unconfirmed`) keeps the original reservation. The
  Worker checks a recorded request by its original ID after a restart. Reopening
  requires both a fresh listing without the attempt or conversation and
  confirmation that the restored process has exited. The existing checks still
  apply to a same-boot loss.
- When action is needed, `restored_window: 'blocked'` can carry a public
  `restored_window_reason` code. Worker and Monitor use the same description and
  next action as the notification. Lookup failures get a five-minute grace
  period. The private request, comparison target and diagnostic data stay
  outside queue snapshots. Clearing the hold removes both fields.
- A window that was waiting or paused when it went away is settled once its
  bootstrap and group are gone and the pane is gone or restored. A receipt of
  the runner's own end settles it before that, unless a child is left in the
  group; a receipt of the bootstrap's error alone does not. The attempt becomes
  the closed wait of the reason the window recorded, with the same `stop_id`
  unless the window was prompted after its last observation
  (`resume_refused: 'stop_changed'` when a resume was reserved): a stop that
  waited for its fix returns to `original_wait` and only a person continues it.
  A pause becomes a pause with a closed window. A resume a person had reserved
  moves to the closed wait with its text.
- The same proof ends the other windows that close from outside. A finished
  window whose close is still reserved (`closing`) becomes `closed`. A PR or
  deployment wait keeps its place and `continuity`, and only `hub_phase` becomes
  `closed`. For `work`, `conversation`, `pausing` and `resuming` the server asks
  the hub's `worker status` who closed the window, and only once the pane is
  gone or the runner left a receipt. A restored marker proves no user close. It
  asks the same for a wait that a failed resume fell back to, and before it goes
  on by itself after a stop it had asked for (a provider refusal or an account
  change). `closed_by: 'user'` ends the attempt as a pause with a closed window
  (`status: 'paused'`, no `cause`): the slot returns, `wait` and `stop_id` stay,
  a resume being prepared is dropped with its permission, and nothing but a
  person's resume continues it. A delivery the issue already proves, or a result
  line the window was being ended for, still settles as that.
  `closed_by: 'unconfirmed'` or a failed lookup keeps
  `hub_phase: 'recovery_wait'` without a retry. Without the field, as from an
  older hub, the ordinary recovery and retry apply and a pause asked of a wait
  becomes a pause. A resume that only waited for its slot still moves to the
  closed wait. A restart between the two records of a close or a pause finishes
  both. The worktree, branch and transcript are kept in every case. A turn or
  question that a person starts in a finished window is left alone while its
  close stays reserved; only a pause and a withdrawal interrupt a turn.
- `discord_delivery` has a `state` of `pending`, `sent`, `failed` or `unknown`
  and an optional confirmed thread `url`. The GET response from
  `/api/worker/notice-owner/cutover` preserves the legacy fields and adds
  `continuity` with the workspace identity, ledger epoch and separate
  `history_seq` and `hub_seq` boundaries. States are `prepared`, `active` and
  `frozen`. The local hub checks the current resolution opening with
  `GET /api/worker/session-question`, submits a reply to
  `POST /api/worker/session-reply` and reads the original receipt from
  `GET /api/worker/session-reply/status` with `root_dir`, `event_id` and
  `reply_id`. An unconfirmed reply has no boolean `accepted` value. Local
  `POST /api/worker/notice-owner/rollback` freezes the original boundary. Local
  `POST /api/worker/notice-owner/prepare` can reactivate that same boundary once
  both services have confirmed the frozen coordinates. A live session can expose
  `continuity.disposition` as `hold`, `awaiting_answer` or `takeover`.
  `worker-conversation-handoff` cannot approve a held or reopened question.
  Before accepting an answer the Worker compares the hub's current reservation
  (`reply_current`, `action_key`, `reply_id`, `reply_user_id`, and the SHA-256
  of the exact UTF-8 answer text in `reply_text_sha256`) against the original
  message, thread, session, generation, attempt and question. Shared resolutions
  must also match the opening's `operation`, `failure_id` and `call_id`. A
  legacy steerable window uses the public owner connection. A dedicated window
  accepts a late Codex choice only when the hub recovers the original
  `closed_unanswered` call. A paused choice stays private until explicit resume.
  Loss of the submission acknowledgement permits only a status lookup using the
  same operation ID.
- The hub also submits the answer a person gave in Telegram to the open question
  of a paused window. `POST /api/worker/session-reply` then takes `root_dir`,
  `channel: 'telegram'`, the hub's `receipt`, `text`, `event_id`, `action_key`,
  `key`, `bead_id`, `attempt_id`, `window_id`, `session_id`, `generation` and
  `question_state: 'open'`, without the Discord ids. The reply is
  `{ event_id, channel, receipt }` with a boolean `accepted` only once it is
  decided; a refusal repeats `channel` and `receipt` too. The reservation must
  name this receipt (`reply_channel`, `reply_receipt`) with the same
  `reply_text_sha256` and `reply_current`, and the window must be `paused` or
  `pausing` on that question, turn and choice with no earlier answer. The answer
  is stored as a decision and delivered once after the resume with
  `evidence_ref: 'telegram:<receipt>'`, once `worker delivery-status` lists this
  reservation as `accepted`. While that is `unknown` or cannot be read, the
  decision is kept and not sent. It is never sent as the late answer of a
  `closed_unanswered` question. A question that interrupted a stop is answered
  in `conversation`, and the stop with its `wait` and `stop_id` stands again
  once the question is gone. `GET /api/worker/session-reply/status` with
  `root_dir`, `event_id`, `channel=telegram` and `receipt` reads the same reply
  again and answers 404 for a receipt it never stored. An accepted answer stays
  `accepted: true` after the resume, unless the hub ended the reservation before
  it was sent.
- `GET /api/worker/notice-owner/cutover` advertises `worker_thread_text` version
  1 for the intersection of the hub and Worker's agents and kinds. A failed
  probe omits this extension. The hub checks the active continuity boundary
  before using it. See the hub's `docs/contracts/session-hub-v1.md` for the wire
  format.
- The same cutover independently advertises `worker_dialog_decision` version 1
  per agent and kind (`permission`, `plan`, `trust`). A signed
  `operation: 'dialog'` inspection checks the current event and opening,
  returning the phase, control revision, busy flag and wait. A paused window
  cannot queue a button press.
- A Discord `session-reply` with `decision` names a click, kind, fingerprint and
  choice. The Worker verifies the hub's first reply, user, post and proof
  against the current attempt. It checks a required reason by digest and keeps
  only the receipt and comparison data. Query the admission with `root_dir`,
  `event_id`, `channel=discord` and `click_id`. The hub asks only after losing
  the reply, so a click or a message it still holds that was never admitted is
  refused by that lookup for good. Only the hub applies the choice through the
  matching `answer` reservation. An unknown outcome holds the seat until
  confirmed. A confirmed refusal frees it for another answer, including when the
  hub already holds a replacement receipt for that event and window. Neither
  text nor a stored instruction can exercise a button.
- In a human session without continuity, the Worker adds the attempt marker only
  after creating the control record. The runner's kernel start identifies its
  process. The opening generation comes from the manifest when available.
- For manual folder trust before session binding, `lookup` returns
  `phase: 'starting'`, null session and generation, and `startup_fingerprint`.
  Only an instruction can wait on that opening. The hub and Worker must verify
  its binding to one session before the first send.
- For Discord thread text, `session-window/inspect` takes `operation: 'lookup'`
  without an attempt. The Worker returns the latest conversation, its control
  revision and any wait. A `hold` reservation protects the issue across restarts
  while observation, answers and explicit resume continue. Only unattempted
  instructions may follow a verified limit recovery. A final refusal before
  input retires the original hold even if the hub already rebound it. A turn
  stopped at a limit can release a delivered instruction only after evidence
  that the runner consumed it.
- A Discord `session-reply` with `receipt` and `answer_kind` admits the first
  verified option or free answer. Read its status with just `root_dir`,
  `event_id`, `channel` and `receipt`. The hub owns input through a separate
  `send` reservation. The Worker checks both journals before granting it. Use
  `status` with the original binding after a lost response. The short
  reservation finishes before the hold. An `unknown` result keeps the issue
  reserved until a definitive result for that message arrives.
- The private Worker record retains digests and receipt identities. Bodies and
  user IDs stay out of queue snapshots. Human input in a restored window
  prevents automatic closure. The existing publication checks must verify a new
  result before it can retire a retry. Messages with the same publication
  baseline on one attempt share that result. An unconfirmed landing preserves
  the original failure and retry budget. A confirmed direct landing waits to
  remove the folder until that window closes. Closing a window grants no new
  run.
- The hub uses `POST /api/worker/session-window/inspect` to check the current
  attempt, session, pane and control record without changing them. The same
  direct host and registered workspace checks apply to all four routes.
  `POST /api/worker/session-window/reserve` verifies the complete request
  against the hub journal and grants one reservation per attempt. An approved
  close can wait for a Worker operation already sent. While held, the Worker
  defers window operations, replacement launches and settlement. Only the
  matching Telegram `answer` receipt can store a paused decision.
  `POST /api/worker/session-window/status` reads the original reservation
  without waiting, including whether Worker writes have stopped (`quiescent`).
  `POST /api/worker/session-window/finish` verifies and records the hub result
  once. Recovery checks the same request after restart and acknowledges the
  stored result. Expiry alone never releases a reservation. A confirmed user
  close preserves the work and grants no new resume or retry.
- `GET /api/worker/history-feed/cause?root_dir=&source_event_id=` reads the
  failure behind an `attempt_failed` or `operation_failed` event. It returns
  `{ version: 1, source_event_id, cause }` with the same masked first line as
  the action notice (at most 200 characters), or `null` for a missing line. The
  lookup changes nothing and the history carries no cause text. It takes the
  same direct caller check as `notice-owner/actions` below. Unknown events and
  other kinds answer 404 `unknown_event`.
- A notice waits up to ten minutes for a question from the window investigating
  that failure. The stopped attempt's own window counts when the caller reports
  an open window or its active control record shows a question. While waiting
  the notice has a durable key and no `notice_request` yet. A question gives the
  request state `bridge`. A silent window closing or reaching the deadline gives
  it state `pending`, as does having no such window. The latter requests carry
  no window, session or question identifiers. The bridge owns the notice in
  either case. A halt that ends during the wait needs no action. A later notice
  replaces an earlier post only once its request reaches history. An unrelated
  run leaves the earlier post open while its halt still stands.
- `GET /api/worker/notice-owner/actions?root_dir=&key=` says what a notice
  without a window asks for and which actions its card would take right now
  (UI-n22x). `key` is the `refs.notice_key` of its `notice_request`. The query
  changes nothing. The reply is
  `{ version: 1, key, state, title, cause, note, next, actions }`. `title` names
  the step that stopped and `cause` the one line it left. `note` tells how a
  retry right before this notice ended and why an action is missing. `next` says
  what happens or what to do when `actions` is empty. Each line is a public one,
  masked like the channel post, of at most 200 characters or `null`. `actions`
  holds up to two of `{ id, label, description }` with `id` `retry` or
  `session`; a run no issue asked for has none. `state` is `open`, or `closed`
  with no actions and an `outcome`, which is the `reason` below. The caller
  check is that of `session-reply`: a direct connection from the same host, else
  403 `unverified_worker`. An unknown key answers 404 `unknown_notice`, and a
  queue that cannot be read 503.
- `POST /api/worker/session-reply` also takes the action a person chose on such
  a notice in its issue thread (UI-n22x). `key` is the number of the notice,
  `window_id` the hub's `worker:…`, `session_id` and `generation` are `null`,
  `question_state` is `open`, `action` is `retry` or `session`, and `text` is
  the name of that button. Everything but the window is compared as for a
  question. An answer without `action`, or whose `text` names another button,
  starts nothing, so what a person typed never runs. The reply is
  `{ event_id, reply_id }` with a boolean `accepted` only once it is decided:
  `true` when the run started or the window is open, `false` when it certainly
  did not start, with a public `reason` of at most 200 characters. When the halt
  had ended before the click could do anything, `outcome` says how, in the words
  of `notice_closed`. A retry that waits for an earlier run or for its own place
  has no `accepted` yet. The receipt is saved before anything starts, so the
  same answer sent again starts nothing, and a decided answer outlives the
  forced request it was read off. The halt and the action are judged again right
  before the start, also after a wait or a restart, and a halt that changed
  meanwhile is left as it is. `GET /api/worker/session-reply/status` only reads.
  After a restart it decides by the run or the finished request that carries the
  id of the click, by a conversation opened for this very halt since the click,
  or by a receipt never marked as started. Anything else stays undecided.
- A retry from an issue thread is the forced request of the card's own button,
  with a `click` as its actor and its origin among its `notes`. The REST address
  of the forced requests still turns a click away with `click_over_rest`. Such a
  retry never takes the place of an earlier request that waits. A window opens
  detached and without the review question of a click on the screen, whatever
  the switches for windows nobody asked for say.
- A check before the merge that a person ran again ends the hold of its commit
  when it really passes, whether it was asked for in an issue thread or on the
  screen. Nothing is granted with it. With `auto_merge` on the PR takes the
  ordinary enrollment and every condition of the merge is judged from the start;
  otherwise it waits for [머지]. The commit's exclusion from merging and what
  was used of the automatic checks stay as they are. A result a person called
  passed or skipped keeps its own rules.
- The history writes one `notice_closed` when the halt of such a notice ends,
  wherever it was handled: `state: 'resolved'`, the issue, `refs.notice_key` and
  a `reason`. `retried` is a new run of what stopped, told when it starts and
  not when it ends. `session` means a person opened a conversation for this
  failure or its window asked a question, even after the ten-minute wait. An
  automatic opening alone leaves the notice open. Older openings without origin
  information still count when they open. `replaced` is another stop of the same
  issue, and `settled` its end or a stop that is gone. The event is never
  written without its number, because a reader that finds none would end every
  open notice of the issue. Only notices that asked for action get this event.
  An open notice is kept for as long as it is open.
- `worker-attempt-pause` payload: `{ attempt_id, require_durable? }` — pauses
  (⏸) a running attempt while preserving its resumable state. On a closed wait
  whose reserved resume has not started, a plain pause ends the reservation with
  its text and answers `paused: true`. Reply
  `{ attempt_id, paused, phase, reason }` exposes the durable control phase
  (`done` when the pause has settled). `require_durable: true` is the
  instructions-restart entry (UI-qce9 §4): the server checks §2 eligibility
  BEFORE signaling (a missing process controller refuses with
  `process_controller_missing`, an ineligible record with
  `prior_session_unavailable`), then answers only after the durable control AND
  the parent's whole settlement chain finished. A non-boolean value is
  `bad_request`.
- `worker-attempt-recheck-pr` payload `{ attempt_id, root_dir? }`. Checks
  whether a running automatic Claude attempt has finished the latest human turn
  and published the PR recorded on its resolved Bead. The reply
  `{ attempt_id, status, reason }` reports `accepted` once the stop is recorded,
  `already_handled` for a prior request or settlement, `unconfirmed` for missing
  idle or PR evidence, `out_of_scope` for ineligible attempts or other owners,
  and `lookup_failed` for retryable lookup errors. Settlement occurs after the
  owned runner exits.
- `worker-attempt-withdraw` payload: `{ attempt_id }` — ✕ Worker에서 내리기
  (2026-10-01 stall-reconcile D7). One durable request: a live runner is ended
  (the ⏸ durable control, which needs only the recorded process identity, so an
  attempt without a session id can be withdrawn too), the attempt's retry
  lineage, auto-resume receipt and external-job observation stop (the latter
  through the same [관찰 중단], which unsets the bead's `external_wait` key),
  the attempt settles `paused` with `withdrawn: { at, from_status, from_cause }`
  and cause `withdrawn`, and the bead leaves the waiting lanes with its
  serial-lane hold, Worker claim and stamps released. The worktree, branch and
  session record are kept. Reply
  `{ attempt_id, withdrawn, already_settled, reason, force? }`: an attempt
  already over answers `withdrawn: true, already_settled: true`. What the
  withdrawal itself does not take (`parked`, `recovery_wait`, `already_resumed`,
  `not_withdrawable`, `identity_unknown`, …) goes on as the forced request
  `attempt.end`, whose result is in [`force`](#기존-버튼의-강제-결과). The
  snapshot projects
  `withdrawn_beads[bead_id] = { attempt_id, at, from_status, from_cause, worktree_path, worktree_present, branch, has_session }`
  for every bead whose latest implementation attempt was withdrawn (absent key ⇒
  none).
- `session-worker-handoff` accepts `{ bead_id, root_dir }` for a closed local
  Claude session on a direct session tile. Only a click starts or continues the
  handoff. The server checks ownership, the session registry and hub, records
  the transfer, preserves local work, reopens the Bead and places it through
  normal admission. The reply is `{ bead_id, applied, reason }`. An unfinished
  transfer has `handoff_pending: true` on its `session_active` row even after
  reopening. A linked seat carries `handoff: bead_id` until removal or the first
  attempt. The handoff and finish share one busy guard. A failed session-lane
  attempt with cause `session_exited` uses `worker-attempt-resume` with
  `exec_override: { exec: 'worker' }`. This sets `exec_origin: 'handoff'` on the
  resumed lineage only. The server refuses other targets and `worker-ineligible`
  with `exec_override_refused`. The ordinary resume button keeps its prior
  behavior.
- Worker and Monitor use the same per-workspace `direct_session` projection. Its
  `continue` and `finish` arrays list the available providers from `claude`,
  `codex`, and `agy`. Empty arrays mean unsupported. An absent or null
  projection means support has not been verified. A known older hub can still
  list Claude under `finish` for local transcripts.
- `worker-session-continue` takes `{ bead_id, root_dir, request_id, session }`.
  The screen supplies the current `session: { provider, session_id }` and a
  unique `request_id` matching `^[A-Za-z0-9_.:-]{1,256}$`. The server checks the
  last valid reference, the registered workspace, the current `in_progress`
  Bead, external waits, pending handoff and Worker ownership. The hub verifies
  the account, working directory, session and process. A missing default
  transcript is inconclusive. A remote reference is refused. Only the server
  supplies the observed window. No text is accepted. The reply is
  `{ bead_id, request_id, outcome, reason, window, selected, pending_request }`.
  `window` is `none`, `existing`, `opening` or `restored`. Only `selected: true`
  confirms a selection. No Bead, queue, ownership or working directory changes.
- `worker-session-finish` accepts the same fields. The legacy
  `{ bead_id, root_dir }` form uses a server-generated request ID and the
  current reference. The server calls `direct finish` only for the matching
  finish instruction digest. Only a confirmed legacy hub can use Claude `send`.
  No action falls back to a second transmission. The reply is
  `{ bead_id, request_id, outcome, reason, window, sent, delivery, pending_request }`.
  Confirmed delivery to an existing window gives `typed`, delivery after
  restoration gives `resumed`, and a confirmed queue entry gives `queued`. Only
  these give `sent: true` and refresh the ten-minute `finish_sent_at` indicator
  in server memory. Otherwise `sent: false` and `delivery: null` can accompany a
  restored window. `already_attempted` indicates a recent delivery even after a
  server restart. Delivery never closes a Bead.
- Both requests reject read-only clients. They share issue and session
  reservations with `session-worker-handoff`. The four outcomes are `completed`,
  `in_progress`, `refused`, and `unknown`. `reason` is null on success, a hub
  code or a server refusal such as `session_changed`, `session_mismatch`,
  `not_session_tile`, `not_local`, `handoff_pending`, `in_flight`,
  `hub_unsupported` or `hub_unverified`. A missing or unconfirmed direct result
  triggers one read-only `status` lookup with the same ID. For
  `session_starting` or `reconcile_request` the server checks the earlier
  `pending_request` instead. This field is null otherwise. A matching earlier
  result can settle the displayed outcome. `request_id` always identifies the
  click. An unknown result never authorizes a resend.
- `worker-queue-start-now` accepts
  `{ bead_id, root_dir?, feedback_id?, expected_revision? }`. The reply
  `{ ok, reason?, conflict?, force?, queue }` comes after the ordinary start
  ended. A Bead that waits in no lane answers `not_waiting`. One the ordinary
  start cannot start goes on as the forced request `queue_entry.start`
  ([`force`](#기존-버튼의-강제-결과)), unless the Bead changed since
  `expected_revision` (`conflict: true`, `selection_changed`) or the click
  carries none. The reasons are a prerequisite (`prerequisite_unmet`,
  `not_ready:blocked`), a provider hold (`provider_gate`, `usage_limit`,
  `outage`) and `process_unconfirmed`, listed once as `FORCED_START_REASONS` in
  `server/worker/launch-feedback.js`. Any other wait (a slot, the lane order,
  CPU, a window about to close, an unlisted reason) stays the accepted request
  waiting its turn: `ok: true` without `force`, and `launch_feedback` says what
  it waits for. Both launch operations accept a client correlation token of 32
  lowercase hexadecimal digits. It has no authority over a start or retry. An
  absent token gets a server-generated identity. The worker queue and each
  monitor workspace may include `launch_feedback[bead_id]` on snapshots and
  patches, independent of the queue revision. The same optional field travels on
  `GET /api/worker/queue?root_dir=…`. Each entry carries `feedback_id`,
  `operation` (`start` or `retry`) and `stage` (`checking`, `worktree`,
  `install`, `rechecking`, `session`, `waiting`, `failed` or `launched`).
  Optional `source_attempt_id` identifies the retry tile, `attempt_id` the
  handoff. Only public reason codes and runner names travel with a wait.
  `next_check_at` is an optional confirmed recheck time in epoch ms. In the
  `install` stage an optional `install` tells what the host recorded about this
  one installation: `state` (`waiting` or `running`) and, for a wait whose cause
  is known, `reason` (`repo_limit`, `capacity`, `reserved`, `cpu_delay`,
  `critical_memory` or `sampling`). It is absent when nothing current is known
  and in every other stage. These observations live only on the current
  scheduler. A missing entry never proves that the operation ran.
- `worker-attempt-retry-now` payload: `{ bead_id, root_dir?, feedback_id? }` —
  [지금 재시도] (D9): pulls that bead's retry rung to now and runs the due
  retries; the rung is still spent by the attempt that launches, and no other
  bead moves (this is not the queue-wide retry-now ADR UI-a5l2 retired). Reply
  `{ bead_id, retried, reason, force?, next_check_at?, deferred_reason? }`. When
  the same retry is still pending, the reply carries its current deadline and
  any known deferral code. On a retry tile the server supplies `retry.next_at`
  and optional `retry.deferred_reason` from the live schedule matching the
  original attempt and retry count. An absent schedule gives `null` and no
  deferral. After a late delivery, `retry.delivery_state` is `check` or
  `adopted` and `retry.delivery_reason` is a public reason code or `null`. The
  check button only rechecks delivery. Neither state permits fallback to a
  forced resume. Other beads without a rung retain the forced request
  `attempt.resume` ([`force`](#기존-버튼의-강제-결과)).
- `worker-attempt-resume` payload:
  `{ attempt_id, expected_revision, continuation?, decision_token?, instructions?, stop_id?, grant?, exec_override? }`
  — `exec_override` accepts the closed-session `exec` override above alone, or
  `runner`, `model`, `effort`, `claude_account` and `codex_account`; each
  account key is validated against its own catalog and is only accepted for its
  own runner (codex-orchestration-parity §5.2). — ▶ on a paused/failed/orphaned
  attempt; cap-exempt (human-originated). `instructions` is an optional 1..4000
  character user instruction; blank after trimming is treated as absent.
  `continuation` is `auto` | `prior_session` | `fresh_current` |
  `prior_attempt`. `prior_attempt` (UI-qce9 §5) means "the recorded attempt's
  session AND its recorded execution settings": it needs NO `decision_token` (it
  is a fixed policy, not a provider choice), refuses `exec_override` with
  `bad_request`, never falls back to a fresh session when the transcript is
  gone, and refuses with `prior_session_unavailable` when the recorded
  runner/account cannot run here. It has no UI entry point since UI-6icf; the
  dialog's two branches both send the ordinary `auto` path. A person's own pause
  (UI-6kj0 §3.3) is refused `conversation_live` while that Bead's `inquiry`
  record is unsettled or the inquiry launcher holds its reservation; otherwise
  the resume takes that same reservation until the child attempt exists, so a
  concurrent conversation launch is refused `inquiry_in_flight`. Only the
  conversation handoff's own settlement resume passes through.
- `worker-attempt-resume` on a stop that `human_resume` offers (UI-npf7) skips
  the recovery evidence alone. Owner, worktree, issue, prerequisites, admission,
  slot and serial lane are checked as in an automatic continuation, for an open
  window and a closed wait alike, and `auto_advance` is not read. Other resume
  clicks stay cap-exempt. `stop_id` is the `human_resume.stop_id` the click was
  made on; the server compares it when it reserves the resume and again before
  it delivers. `grant` (1..4000 characters as written, not blanks alone,
  `stop_id` required) is the permission a person wrote for that one `authority`
  stop. It is stored verbatim in the attempt's private hub directory with its
  id, stop, `source` and time; the queue, history and notifications carry the id
  at most, and the run log and session transcripts show the record without its
  text. `instructions` stays an instruction and is never a permission. A
  malformed field or a `grant` without `stop_id` is `bad_request`.
- One stop is delivered once however often it is pressed. While its resume is
  reserved the reply is `resumed: true` with `pending`, never a refusal:
  `slot_wait` when no slot or lane is free, `delivery` when the hub has not
  confirmed it, will be asked again, or something that can still lift holds it
  up. New text replaces text not yet sent; once it may have been sent the reply
  adds `reason: 'resume_reserved'` to say the new text was not. A press while
  the hub will be asked again keeps the tries used and the time of the next one;
  one made after the tries ran out (`resume_refused`) starts over.
  `resumed: false` with a `reason` means this click reserved nothing. A
  `stop_changed` or `grant_not_accepted` click leaves an earlier reservation as
  it was. Pausing, withdrawing, discarding, closing or deferring ends a
  reservation with its text.
- A closed wait continues only its original conversation in a new attempt, which
  inherits the original attempt number, and takes the same reservation as
  `worker-resolve-in-session`; that click is refused `resume_reserved` while a
  resume is reserved. A reserved closed wait survives a restart and is started
  once: a start that fails is not repeated and leaves its `resume_refused`.
  Refusals include `stop_changed`, `grant_not_accepted`,
  `original_conversation_missing`, `already_resumed`, `conversation_live`,
  `owner_mismatch`, `prerequisite_unmet`, `reservation_failed` and the existing
  launch refusals.
- A refused resume that carries `stop_id` is answered with its reason and never
  goes on through the force handler: the stop it was made on may no longer be
  there. A plain one without `stop_id` does. `worker-force` `attempt.resume` on
  a stop that `human_resume` offers calls this same resume with the current
  stop: it passes the slot count and a taken lane of a closed wait, keeps every
  other check, and never starts a new conversation instead. Its first step
  `stop:attempt <attempt_id>` records that stop, so the same request run again
  after a restart never continues another one: it answers `already_resumed` when
  that stop went on and fails with `stop_changed` when it was replaced. A
  conversation already open on the stop is brought forward.
- A resume reserved with `slot_wait`, for an open window or a closed wait, takes
  the next free slot before the queue does, in the order people asked. One whose
  lane is taken, or held up as `delivery`, leaves the slot to the queue. The
  automatic continuation has no such priority.
- `pr_observations[bead_id].resolution_status` is optional. It carries
  `{ state, live, history, next_at, allowed, reason }` for a PR repair or
  conflict resolver. `state` is `running`, `paused`, `waiting`, `retry_wait` or
  `unknown`. Only `live` marks a running process. `history` counts previous
  pauses with confirmed handoffs. `next_at` is epoch milliseconds or null when
  the server reports a release condition in `reason`. Only a `retry_wait` with
  `allowed: true` offers to resume the existing request. The repair reservation
  and its original failure log remain on the server. A missing status grants no
  retry authority.
- `worker-merge-direct` payload
  `{ root_dir, bead_id, pr_number, pr_url, target_base, head_sha, expected_revision }`.
  Worker and Monitor send this only when the workspace advertises
  `merge_direct: true`. Missing support or `unknown_type` requires a connection
  check. Never fall back to legacy enrollment. The authenticated click pins one
  PR and commit, bypasses internal holds and the result of the pre-merge
  verification, and keeps the existing queue position and retry history. The
  reply carries `{ applied, conflict, queue, bead_id, reason?, force? }`. Mixed
  fields or a bad pin yield `bad_request`. A click after a cancellation or a
  replacement of its row answers `conflict: true`, and so does one the person
  cancelled or shelved while GitHub was read or a verification was waited for:
  the write that grants the authority compares the clicked revision again. A
  restart in between leaves nothing to compare with and asks for a new click.
  The rest is the forced request `pr_wait.merge`
  ([`force`](#기존-버튼의-강제-결과)): it stands behind a verification of this
  PR that runs now, ends what holds the row, checks the pinned commit before and
  after GitHub lookup and after every wait, and fails with `target_changed` when
  the commit moved. The manual authority carries `direct` until removed.
  `direct_merges[bead_id]` records the request ID, PR identity and state
  (`calling`, `merged`, `base_behind`, `conflict`, `refused`). A pending call
  requires observation before any further action. Only a confirmed merge SHA
  starts cleanup. A rejection belongs to its head. The observation exposes
  `implementation_review` independently of `shared_review`.
- `worker-merge-queue-add` payload
  `{ bead_id, expected_revision, continuation?, decision_token? }` keeps the
  legacy eligibility and verification path including the checks against the
  observed head SHA, BEHIND update-branch, DIRTY resolution dispatch — so the
  snapshot badges remain ADVISORY. Reply:
  `{ bead_id, applied, conflict, queued, queue, reason? }`; queuing a bead that
  is already queued is a no-op (`applied:false`) except for an allowed conflict
  retry. In that case the same click rechecks the current owner, queue revision
  and PR, then advances the existing retry or returns the repaired PR to
  verification. It retains the current seat, authority and budget (`queued: 0`).
  A live owner or an uncertain handoff refuses the request with
  `resolution_owner_busy`. The optional `reason` explains a refusal the client
  surfaces as a toast: `lane_occupied` (the row still sits in an execution
  lane), `pr_identity_unreadable`, `no_attachment`, `shelved` (the row is
  shelved, see `worker-merge-shelve`). A durable cross-runner
  `continuation_action` reuses this message to bind `prior_session` or
  `fresh_current` to the server-issued token before the driver resumes.
- With `queue_actions: 1`, bulk add and bulk cancel require `targets`, the
  nonempty array of Bead IDs selected at click time. Later arrivals are outside
  the selection. Eligibility and automatic verification still apply.
- Legacy `worker-merge-queue-add-all` payload: `{ expected_revision }` — the
  lane header's `[일괄 머지]`: the SERVER picks every currently mergeable
  `pr_wait` row (the same disjuncts the row's `merge_enabled` uses, external
  rows included) and queues them in lane order in one CAS write. Reply
  `{ applied, conflict, queued, queue }` where `queued` is how many rows were
  actually added.
- `worker-merge-queue-remove` payload: `{ bead_id, expected_revision }`, or
  `{ all: true, expected_revision }` — `[취소]` on a WAITING item, and with
  `all` the header's `[일괄 머지 중단]`, which drops every waiting item in ONE
  server-side write (per-row removal would let the active item finish in between
  and promote a waiter whose own removal then refuses). The ACTIVE item is never
  removed; asking for it by id refuses with `reason:'merge_active'`, since its
  merge is already running against GitHub. Reply
  `{ bead_id, applied, conflict, reason, queue }`.
- `worker-merge-shelve` payload: `{ bead_id, on, expected_revision, pr_url? }` —
  a PR-wait row's `[보관]` (`on: true`) and `[보관 해제]` (`on: false`)
  (UI-sd12). `pr_url` belongs to `on: false` and names the PR of the clicked
  card (UI-yvny, below). A session-delivered external row is shelvable too
  (UI-8d8y); its record is dropped once bd reads the bead `closed`. Shelving
  writes `merge_shelved[bead_id] = { at }`, drops the bead's `merge_queue` entry
  whatever its authority, and settles that entry's unsettled review sessions in
  ONE CAS write, exactly as `[취소]` does. While shelved the row is out of
  automatic enrolment, `[일괄 머지]`, the repairable red intake,
  completion-intent resume and legacy adoption, and `worker-merge-queue-add`
  refuses it with `reason:'shelved'`. Unshelving drops the record, and records a
  release when it decides a merge (below). Reply
  `{ bead_id, applied, conflict, reason?, queue }`; `reason` is `merge_active`
  (the driver holds the item — the `[취소]` rule), `not_pr_wait` (no PR-wait
  row), `foreign` (a pin-less row whose PR is in another repository — a pinned
  foreign PR target is shelvable, UI-k467) or `external` (a durable external row
  promoted after its merge was observed). Setting the value the row already has
  replies `applied:false` with no reason. The snapshot carries the map as
  `merge_shelved`. `[보관 해제]` (`on: false`) also refuses with `deferred` (bd
  reads the bead `deferred` — `worker-bead-revive` lifts its shelf instead),
  `defer_active` (a `worker-bead-defer`/`worker-bead-revive` or an
  `update-status` of that bead is running), `merge_active` (an observed-merge
  cleanup of that bead holds the same lock) or `bead_status_unreadable`
  (`bd show` failed). The status is always one fresh `bd show` under the bead's
  lock, never the scan cache; the shelf record is what keeps a deferred bead's
  PR out of the merge queue (UI-0d9i).
- The merge decision of the user (UI-yvny). An issue whose metadata carries
  `merge_decision` (any value; the contract defines `user`) leaves the merge of
  its PR to the user. The poller shelves that PR before it records the
  observation, as `merge_shelved[bead_id] = { at, source: 'merge_decision' }`; a
  record without `source` is a person's own `[보관]`. The gate holds the PR as
  `merge_decision_pending` (tier `pr_hold`, badge `병합 결정 대기`) whether or
  not the shelf could be written, and a draft PR as `pr_draft` (`초안 PR`). Both
  keep it out of enrolment, `[일괄 머지]`, verification and conflict resolution,
  and neither leaves an exclusion.
  - A card waits for the decision exactly while its
    `pr_observations[bead_id].merge_decision` = `{ reason, last_failure }` is
    present. `reason` is the issue's `merge_decision_reason` (one line) and
    `last_failure` the reason code the last `[머지]` ended with without a merge;
    each is `null` when there is none. `pr.is_draft` says whether the PR is a
    draft as well. The key is absent on a PR a person shelved, on one whose
    merge a person asked for, and on one released below.
  - `[머지]` (`worker-merge-direct`, `worker-force` `pr_wait` `merge`) passes
    this hold for the PR and commit it names and takes the shelf away. The next
    observation shelves the PR again when that request ended without a merge.
    `worker-merge-queue-add` does not pass it.
  - `[보관 해제]` leaves the PR to automatic merge. It is recorded as
    `merge_released[bead_id] = { pr_url, at }`, holds for that PR whatever is
    pushed to it, and goes with the row like the shelf record, or when a person
    shelves the PR again. It needs `pr_url`: one that is missing, or is not the
    current PR right before the write, refuses with `target_changed` and changes
    nothing. This applies while the issue carries the key or the shelf has the
    source `merge_decision`; any other `[보관 해제]` ignores `pr_url`.
  - Removing the key lifts only a shelf with that source, on the next
    observation that reads the bead as neither deferred nor being deferred. A
    shelf `worker-bead-revive` lifts is no decision: a PR still marked is
    shelved again by the next observation.
- `[보류로 전환]`/`[되살리기]` (UI-0d9i) — the workflow contract's `deferred`
  transitions. All four take an optional `root_dir` like every other
  multi-repository op (the Monitor tab sends the row's repository) and carry no
  `expected_revision`; one bead's defer and revive are serialized with each
  other and with its `[보관 해제]`.
  - `worker-bead-defer-preview` payload `{ bead_id }`. Reply
    `{ bead_id, ok: true, status, pr_url, dependents: [{ id, title, status }] }`
    — the open same-repository `blocks` dependents
    (`bd dep list <id> --direction up --type blocks --json`) — or
    `{ bead_id, ok: false, reason, message?, status? }` with `reason`
    `invalid_defer_origin` (the origin is neither `open` nor `resolved` with a
    `pr_url`), `already_deferred`, `bd_read_failed`, or a queue refusal below.
  - `worker-bead-defer` payload
    `{ bead_id, reason?: string, source?: 'detail'|'shelved', remove_edges?: string[] }`.
    A supplied nonblank `reason` goes to `bd defer <id> --reason`; otherwise the
    server uses `이슈 상세에서 사용자가 보류로 지정` for `source: 'detail'` and
    `보관 행에서 사용자가 보류로 전환` for the default `shelved` source. The
    detail panel and both tabs use the same preview and write ops: with no
    dependents they write immediately, otherwise one dialog confirms the
    preselected edge removals without a reason field. The origin and queue are
    re-checked immediately before the write. An `open` origin refuses a live
    attempt (`attempt_active`), then withdraws its waiting placement before
    writing (`queue_withdraw_failed` refuses the status write). For a `resolved`
    origin the shelf record must still be there (`not_shelved`), and no
    merge-queue item, running merge (`merge_active`), observed merge, completion
    intent past gating or cleanup record (`merge_observed`) may stand. Then
    `bd defer` and a `bd show` readback; then per chosen dependent
    `bd dep remove <dependent> <id>`,
    `bd update <id> --append-notes 'deferred-unblocked: <dependent>'` and a
    `bd dep list <dependent> --json` readback, and one closing `bd show`
    confirms the notes lines. Reply
    `{ bead_id, applied, outcome, reason, message?, status?, write_applied?, retry_safe?, edges, failed_edges: [{ id, step, message? }], queue }`.
    `outcome` is `applied`; `partial` (the bead is deferred but the listed edges
    failed — `step` `remove`/`not_dependent`: the edge keeps blocking;
    `note`/`note_readback`: the edge was cut but its notes line is missing or
    unconfirmed; `readback`: the removal could not be confirmed); `refused`
    (nothing written, `reason` as above); `failed` (the `bd defer` write failed
    — the status was not written, `reason: 'bd_write_failed'` or
    `bd_read_failed`; an open origin's earlier queue withdrawal remains); or
    `unknown` (the write succeeded but the readback failed or disagreed —
    `reason` `readback_failed`/`readback_mismatch`, `retry_safe: false`, shown
    as `적용 여부 확인 불가` and never retried). The PR-wait row, its cleanup
    state and its shelf record stay; the wire projection (`decorateQueue`) hides
    a PR-wait row whose bead the last scan or readback read `deferred` (an
    unknown status hides nothing), and an observed outside merge of that PR runs
    no cleanup while the bead is deferred: the observed-merge cleanup holds the
    same per-bead lock from its status re-read through the cleanup, so a defer
    and a cleanup never interleave. A deferred bead's PR keeps its foreign
    target, so its PR observation continues.
  - `worker-bead-revive-preview` payload `{ bead_id }`. Reply
    `{ bead_id, ok: true, target: 'resolved'|'open', pr_state, pr_url, restorable: [{ id, title, status }], shelved }`
    — `resolved` while the PR `pr_url` names is OPEN or MERGED, `open` when it
    is CLOSED or there is no `pr_url`; a pinned foreign PR is read from its
    pinned target. `restorable` lists the open dependents of the bead's
    `deferred-unblocked:` notes lines. Refusals: `not_deferred`,
    `bd_read_failed`, `pr_lookup_failed` (no target).
  - `worker-bead-revive` payload `{ bead_id, restore_edges: string[] }`. The
    target is judged again (`pr_lookup_failed` writes nothing), written with
    `bd update <id> --status resolved` or `bd undefer <id>` and read back; then
    the chosen dependents' statuses are read again
    (`bd list --id <ids> --all --limit 0 --json`) and a `closed` one is skipped
    (listed in `skipped_edges`, not a failure — when that read fails no edge is
    restored and each is a `status_read` failure); then per remaining chosen
    dependent `bd dep add <dependent> <id> --type blocks` with a
    `bd dep list <dependent> --json` readback; then the shelf record is lifted.
    Reply as `worker-bead-defer` plus `target`, `pr_state`, `skipped_edges` and
    `shelf_cleared` (`true`, `false` when the lift failed — the revival still
    succeeded and `[보관 해제]` remains — or `null` when there was no record).
    Nothing is re-queued.
- The `worker-queue-snapshot` carries the queue as `merge_queue`
  (`[{ bead_id, resolution_rounds, resolution?, continuation_action? }]`,
  durable order). The optional `resolution` projection is the exact durable wait
  record (`attempt_id`, `subject_bead_id`, `deadline_at`, `state`, `yielded_at`,
  `settled_at`); older snapshots may omit it. A non-persisted
  `merge_queue_state` = `{ active, failures, waiting }` says which item the
  driver is on, why each skipped one failed, and — as
  `{ bead_id, reason } | null` — which single nonterminal item is deferred
  (`worker_sessions_busy` while an automatic conflict resolver waits for an
  execution slot). `waiting` is re-derived after a restart, and an unknown
  reason renders nothing.
- `worker-revise-fix` accepts the same optional
  `{ continuation, decision_token }` pair as attempt resume.
- Attempt-derived replies may carry `continuation_mismatch` with prior/current
  execution tuples, `prior_available`, and a decision token. The client never
  computes a tuple or reuses a stale token after a CAS conflict.
- `worker-discard` payload:
  `{ bead_id, attempt_id?, operation_id?, expected_revision }` — creates or
  reuses one durable, restart-safe discard operation. It validates the latest
  leaf attempt or worker-owned PR row, archives the exact source before
  destructive effects, fences dispatch/merge, and advances by authoritative
  readback. Reply:
  `{ bead_id, operation_id, accepted, discarded, pending, reused, conflict, phase, reason, receipt, force?, queue }`;
  `pending:'merged_revert'` means the PR was merged during observation and the
  operation is waiting for the revert lifecycle. A row with an attempt goes
  through the forced request `attempt.discard`, and a displayed `operation_id`
  through `discard.finish`, which continues that exact durable operation
  ([`force`](#기존-버튼의-강제-결과)). Its line names the archive path and the
  original and revert PR after the completed operation leaves active snapshots.
  A row nobody ran an attempt for is discarded by the coordinator directly and
  carries no `force`. `worker-discard-abandon` payload
  `{ bead_id, operation_id, expected_revision }` is `discard.abandon`.
- `worker-pr-discard` and `worker-attempt-stop` are retired protocol names. The
  server replies `{ ok:false, error:{ code:'action_retired' } }` and never
  mutates state; active clients use `worker-discard` exclusively.

For guarded queue operations send `queue_actions: 1` with the original
`expected_revision` and the selected Bead, attempt, request or setting. The
server compares the relevant transitions in that workspace, including removal
and re-entry with the same ID. The last 1024 revisions are available in memory.
A missing history or changed target yields `conflict: true` with the current
queue. After a conflict, show the changed selection and require a new click.
Repeating an unchanged setting consumes no revision.

### HTTP 세션 API

등록된 워크스페이스의 절대 경로 `root_dir`로 대기열을 읽고 배치·제거한다. POST
본문은 JSON이다. 변경 요청은 GET에서 읽은 정수 `expected_revision`을 필수로
보낸다. 서버는 선택한 대상과 관련된 변경을 확인한다. 응답은
`Cache-Control: no-store`이며 CORS 헤더는 제공하지 않는다.

| 요청                                             | 입력                                                      | 성공 응답 (HTTP 200)                                                                           |
| ------------------------------------------------ | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `GET /api/worker/queue?root_dir=<absolute-path>` | 필수 쿼리 `root_dir`                                      | `{ ok:true, revision, serial_lane_count, lanes, running, pr_wait, attempts, repo_operations }` |
| `POST /api/worker/queue/place`                   | `{ root_dir, bead_id, expected_revision, lane?, index? }` | `{ ok:true, applied:true, lane, index, revision }`                                             |
| `POST /api/worker/queue/remove`                  | `{ root_dir, bead_id, expected_revision }`                | `{ ok:true, applied:true, revision }`                                                          |
| `POST /api/worker/repo-operations/cancel`        | `{ root_dir, operation_id, expected_revision }`           | `{ ok:true, applied:true, revision }`                                                          |
| `POST /api/worker/force`                         | [강제 요청](#강제-요청) 필드. `expected_revision` 없음    | `{ ok:true, outcome, steps, skipped_checks, queue, … }`                                        |

`lanes`는 병렬 레인부터 직렬 레인 순으로 나열한 `{ id, entries }[]`다.
`running`과 `pr_wait`는 `{ bead_id, serial_lane_id }[]`이며 병렬·기존 기록의
레인 값은 `null`이다. `attempts`는 현재 큐가 보유한 구현 시도의
`{ attempt_id, bead_id, status, kind }[]`다. 완료 레인 `done`은 GET에 포함하지
않는다.

조회가 `auto_position: true`를 제공하면 `/api/worker/queue/place`에
`{ root_dir, bead_id, expected_revision, auto_position: true }`를 보낸다. 한
번에 등록해야 하는 묶음은 `/api/worker/queue/place-bundle`에 같은 필드와
`bead_id` 대신 승인 순서대로 쓴 `bead_ids` 배열을 보낸다. `lane`과 0부터 세는
`index`를 지정할 수 있다. 위치만 자동으로 정한다. 기존 작성 승인 증빙, 공유 설계
판본, 후속 요청과 출처 검사는 그대로 적용한다. HTTP에서 배치 전략을 변경할 수
없다.

지정한 직렬 레인이 아직 없으면 `s1`부터 그 번호까지 최대 5개로 늘리고 작업을
같은 저장에 넣는다. 새 레인은 비어 있으므로 `index`는 생략하거나 0이어야 한다.
배치가 거절되면 레인 수도 그대로다. `lane`을 생략한 요청은 레인을 늘리지 않는다.

서버는 저장 직전에 추천 자료가 없거나 선택 밖의 작업을 옮겨야 하면 병렬 끝, 지정
레인이 있으면 그 끝을 쓴다. 선행 관계에 따라 최종 위치가 바뀔 수 있다. 성공
응답은 `{ ok, applied, conflict, revision, positions }`이며 단건은 `lane`과 대기
중인 경우 `index`도 제공한다. `positions`의 각 항목은
`{ bead_id, state, lane, index?, attempt_id?, source, reason?, warnings? }`이다.
`state`는 `waiting`, `running`, `pr_wait` 중 하나다. `source`는 추천
`recommended`, 기본 배치 `fallback`, 직접 지정 `specified`, 기존 자리 재사용
`reused`를 구분한다. `reason`은 기본 위치를 쓴 이유이며 `warnings`는 동시 실행
가능성이나 코드 겹침, 판정 불가를 알린다. 거절은 `reason` 또는
`admission_reason`으로 알린다. 응답이 유실되면 같은 저장소를 다시 조회한다.
결과를 확인하기 전에는 요청을 재전송하지 않는다.

이 필드가 없는 구형 서버에는 기존 형식으로 명시적 위치만 보낸다. 기존 배치의
`lane`은 생략하면 `parallel`이며, `parallel` 또는 `s1`부터 `s5`까지 허용한다.
선택한 직렬 레인이 실제 설정 범위를 벗어나면 거부한다. `index`는 선택적 정수이고
생략하면 꼬리에 배치한다. 응답의 `lane`·`index`는 의존성 순서 보정 후 실제
자리다. 제거는 병렬·직렬 대기 레인과 `pr_wait`·`done`에 적용하며, 실행 중인
프로세스를 정지하지 않는다.

| 상황                                       | HTTP 상태 | 응답                                                             |
| ------------------------------------------ | --------- | ---------------------------------------------------------------- |
| 필수 필드 누락·형식 오류·미등록 `root_dir` | 400       | `{ ok:false, error:'bad_request' }`                              |
| 큐 버전 불일치                             | 200       | `{ ok:true, applied:false, conflict:true, revision }`            |
| 활성 폐기 작업 등으로 변경 거부            | 200       | `{ ok:true, applied:false, conflict:false, reason:'rejected' }`  |
| 배치하면 작업끼리 서로 끝나기를 기다림     | 200       | `{ ok:true, applied:false, conflict:false, reason }`             |
| 제거할 Bead가 어느 레인에도 없음           | 200       | `{ ok:true, applied:false, conflict:false, reason:'not_found' }` |
| 배치의 실행 자격 검사 거부                 | 200       | `{ ok:true, applied:false, conflict:false, admission_reason }`   |

직렬 레인에 넣을 때는 다른 저장소와 중간 작업을 거친 선행까지 다시 읽는다. 넣는
작업만 옮겨 순서를 맞출 수 있으면 맞춘 자리에 넣고, 그래도 새로 서로 기다리게
되면 `reason:'dependency_conflict'`로 거절하며 큐를 바꾸지 않는다. 레인을
지정하지 않은 자동 위치는 거절하지 않고 병렬 끝에 넣는다.

없는 항목의 제거는 큐 버전을 바꾸지 않는다. 적용된 배치·제거는 웹소켓 구독자에게
갱신된 스냅샷을 알리고 다음 대기 항목의 실행 판단을 요청한다.

#### PR 하나의 실패 생략

Worker와 모니터는 `pr_wait[].failure_skip`이 있을 때만 해당 조작을 표시한다.
`pin`은 서버가 확인한
`{ stage, bead_id, pr_url, operation_id, target_base, base_sha, head_sha, merge_sha, target_sha }`다.
`log_path`와 `cause`는 표시 전용이다. 해당 설정이 켜져 있으면 PR과 생략할 단계를
한 번 확인한다. 꺼져 있으면 재시도를 숨기고 바로 요청한다. 양쪽 모두 표시 당시의
`expected_revision`과 원본 `pin`을 `skip_failure`로 보낸다. 충돌 시 새 버전으로
자동 재전송하지 않는다.

- 확정 실패와 사용자 취소만 생략한다. 배포 취소는 배포 확인이 끝나야 한다.
  중단·시간 초과·결과 불명은 제외한다.
- `post_merge`와 `deploy`는 `worker-cleanup-retry`에만 보낸다. `deploy_retry`와
  결합할 수 없다. 대상은 정리할 때 확인한 기준 브랜치 커밋이다. 검증을 생략해도
  배포는 저장소 설정을 따른다. `retried`는 요청한 진행의 처리 결과이며 생략한
  작업의 성공을 뜻하지 않는다.

실패한 실행의 `pr_skips[bead_id]`에 대상과 기록 시각을 남긴다. 다른 PR이나
작업에 성공 근거로 쓰지 않는다. 대상이 바뀌었거나 이미 처리한 요청은 거절한다.

공유 스펙의 PR 정리에서는 해당 저장소·Bead·PR·기준 브랜치와 커밋(헤드, 머지,
배포 대상)이 모두 일치하는 배포 실행의 생략만 인정한다. 이때
`shared_result.deploy`에 `pr-skip:deploy:<operation_id>`를 기록한다.
`deployed: true`는 이 PR의 배포 단계가 끝났다는 뜻이며 실제 배포 성공은
`repo-op:<operation_id>`로 구분한다. 이미 닫힌 Bead의 정리를 재개할 때도 같은
기록을 확인한다. 검증 생략이나 결과가 불명확한 실행에는 적용하지 않는다. 강제
요청으로 남긴 생략(`forced_subjects[bead_id]`가 있는 기록)도 공유 인수의 근거가
아니다. 정리와 닫기는 끝내고 인수는 `unconfirmed_acceptances`에 미확정으로
남기며, 그 커밋을 포함한 실제 성공이 생기면 인수만 다시 판정한다.

#### 머지 후 배포와 정리 재시도

`worker-cleanup-retry`는 카드의 `bead_id`와 `expected_revision`을 받는다.
모니터는 해당 저장소의 `root_dir`도 보낸다. 배포 조건 대기와 실패에는
`deploy_retry: { step: 'repo_operations', operation_id, merge_sha, target_base, target_sha }`를
함께 보내고, [배포 없이 정리]와 [검증 없이 정리]는 `skip_failure`를 보낸다.
서버는 카드가 보여 준 실패가 지금 멈춘 실패와 같은지 먼저 대조한다. 다르면
`conflict: true`, `reason: "selection_changed"`로 답하고 적용하지 않으며 새
버전으로 자동 재전송하지 않는다. `deploy_retry`는 멈춘 배포에서 이어진 재시도의
마지막 실행을 가리키고 그 실행이 실패 상태여야 한다.

검증과 나머지 정리 재시도에는 이 필드를 보내지 않는다. 두 필드가 모두 없는
클릭은 배포를 새로 시작할 수 없다. 정리가 배포에서 멈췄으면 그 배포가 그 뒤
성공했을 때만 남은 정리를 잇고, 그 밖에는 `selection_changed`로 답한다. 사용자가
취소한 배포와 배포가 아닌 멈춤은 버전만 대조한다.

같으면 재시도는 강제 요청 `cleanup.run`, 건너뛰기는 `bead.skip`으로 처리한다.
응답은 `{ bead_id, retried, conflict, reason, force, queue }`이고 결과는
[`force`](#기존-버튼의-강제-결과)에 있다. `queue`가 최신 상태다.

정리는 작업 폴더와 브랜치를 지우므로, 정리로 이어지는 강제 조작(`cleanup.run`·
`cleanup.skip`, 머지된 행의 `pass`·`skip`)은 먼저 GitHub PR이 MERGED이고 그 머지
커밋이 원격 base에 있는지 다시 읽는다. 결과는 단계 `confirm:landing`에 남는다.
행에 머지 커밋이 없거나 GitHub의 값과 다르면 그 값으로 고치고 단계
`update:merge_sha <bead_id>`를 남긴 뒤 고친 커밋으로 확인한다. 확인되지 않으면
결과 확정, 정리, Bead 닫기를 하지 않고 `failed`와 사유(`pr_not_merged`,
`not_in_base`, `pr_read_failed:<원인>` 등)로 답한다.

`cleanup.run`은 그 Bead의 열린 대화 기록을 정산한 뒤 정리를 잇는다. 멈춘 배포가
그 뒤 성공했으면 base가 더 나아갔어도 배포하지 않고 남은 정리만 한다. 새로
배포할 때는 지금 base 끝이 실패한 배포의 커밋을 포함해야 하고, 아니면
`deployment_target_not_covering_failed`로 실패한다. 배포 작업을 지목한
`repo_operation.run`도 같다.

배포를 꺼 둔 저장소에서는 `cleanup.run`도 배포 스크립트를 실행하지 않고 정리만
잇는다. 이때 `steps`에 `run:deploy <bead_id>`가 `skipped`,
`deploy_opted_out`으로 남고 `skipped_checks`에도 `deploy_opted_out`이 들어가며,
`line`이 배포하지 않았다고 말한다. 앞선 검증이 길어 `started`로 먼저 답할 때는
아직 배포 차례가 오지 않았으므로 단계와 조건은 남기지 않고, `line`에 배포 없이
정리한다고만 적는다.

#### 정리가 멈춘 머지된 PR 대기 행 완료로 내리기

`worker-pr-wait-settle`은 카드의 `bead_id`와 `expected_revision`을 받는다.
모니터는 해당 저장소의 `root_dir`도 보낸다. [완료로 내리기]는 `cleanup_failed`
기록이 있고 행에 `merge_sha`가 있는 PR 대기 행에만 나온다.

강제 요청 `pr_wait.settle`이 처리한다. 그 Bead의 실행 중이거나 창을 기다리는
시도, 대기 중인 저장소 작업, 진행 중인 폐기, 열린 대화 기록을 먼저 정리한다.
검증·배포 스크립트가 실제로 돌고 있으면 그 뒤에 선다(`queued`).

그다음 GitHub PR이 같은 머지 커밋으로 MERGED이고 그 커밋이 원격 base 끝의
조상인지 요청 시점에 다시 확인한다. 확인되면 행을 `done`으로 옮기고 Bead를
닫는다. 확인되지 않으면 행만 내리고 Bead는 닫지 않으며 `notes`에 그 사실을
적는다. 검증·배포 성공 증거와 공유 스펙 결과는 만들지 않는다. 워크트리와
브랜치는 그대로 남는다.

GitHub를 읽거나 Bead를 닫는 사이 새로 생긴 시도, 저장소 작업, 폐기, 대화 기록은
행을 내리기 직전에 같은 단계로 다시 정리한다. 행을 옮기는 저장이 적용되지 않으면
닫은 Bead를 원래 상태로 되돌리고(`restore:bead`) `failed`로 답한다.

응답은 `{ bead_id, settled, conflict, reason, force, queue }`다.
`conflict: true`면 적용되지 않았고 새 버전으로 자동 재전송하지 않는다. 그 외의
결과는 [`force`](#기존-버튼의-강제-결과)에 있다.

#### 강제 요청

사람이 요청한 정리·재시도·확정을 한 주소로 받는다. 세션은
`POST /api/worker/force`를, 화면 클릭은 WebSocket `worker-force`를 쓰고 같은
처리기가 둘을 처리한다. 평소 거절 사유가 되던 조건은 먼저 치우고 진행하므로
`refused`라는 결과는 없다. 조작 목록의 정본은 `server/worker/force/exits.js`다.

요청 필드:

| 필드           | 뜻                                                                                                      |
| -------------- | ------------------------------------------------------------------------------------------------------- |
| `request_id`   | 호출자가 만든 고유 값 (`[A-Za-z0-9._:-]` 8~128자). 사람의 요청 한 번이 값 하나다                        |
| `root_dir`     | 저장소 절대 경로. WebSocket에서는 생략하면 연결된 저장소다                                              |
| `target`       | `{ kind, … }`. 종류마다 식별자가 다르다 (아래 표)                                                       |
| `action`       | 그 종류의 조작 이름                                                                                     |
| `actor`        | `{ kind: "click" }`(WebSocket 전용) 또는 `{ kind: "session", session_ref }`                             |
| `reason`       | 사람이 읽는 사유 한 줄. 세션과 `patch`는 필수                                                           |
| `pin`          | `merge`와 리뷰 보류 `release`는 `{ pr_number, head_sha }`, `interrupt`는 `{ operation_id, generation }` |
| `interrupt`    | `true`면 `pin`이 가리키는 실행을 끝내고 진행한다                                                        |
| `path`·`value` | `patch` 전용. 문자열 배열 경로와 새 값                                                                  |

| `target.kind`    | 식별자             | `action`                                |
| ---------------- | ------------------ | --------------------------------------- |
| `attempt`        | `attempt_id`       | `end`, `resume`, `discard`              |
| `bead`           | `bead_id`          | `clear`, `pass`, `fail`, `skip`         |
| `queue_entry`    | `bead_id`          | `remove`, `start`                       |
| `prerequisite`   | `bead_id`          | `skip`                                  |
| `provider_hold`  | `runner`           | `release`                               |
| `review_hold`    | `bead_id`          | `release`                               |
| `pr_wait`        | `bead_id`          | `merge`, `settle`, `remove`             |
| `repo_operation` | `operation_id`     | `run`, `pass`, `fail`, `skip`, `cancel` |
| `cleanup`        | `bead_id`          | `run`, `skip`                           |
| `discard`        | `operation_id`     | `abandon`, `finish`                     |
| `conversation`   | `conversation_key` | `settle`                                |
| `external_wait`  | `wait_id`          | `resume`, `end`                         |
| `queue`          | 없음               | `patch`                                 |

`bead`의 `pass`·`fail`·`skip`은 여러 Bead가 함께 걸린 저장소 작업에서 그 Bead의
연결에만 적용한다. 어느 작업인지 `operation_id`로 지정하고, 생략하면 그 Bead가
기다리거나 멈춘 작업, 없으면 가장 최근 작업이다. 작업 전체에 적용하려면
`repo_operation`을 대상으로 한다. 강제로 통과시킨 결과는 그 Bead의 정리와
닫기에만 쓰이고 다른 Bead의 성공 근거가 되지 않는다. 작업 전체를 확정할 때도
Bead마다 따로 처리한다. 병합을 확인하지 못한 Bead에는 강제 결과를 적지 않고
정리하지 않으며, 한 Bead의 실패가 다른 Bead의 확정과 정리를 막지 않는다.
하나라도 실패하면 `failed`와 첫 실패로 답하고 나머지 결과는 `steps`에 남긴다.

병합 뒤의 `pass`·`skip`은 확인한 그 병합에만 통한다. 확인한 머지 커밋이 그
Bead의 강제 표시에 함께 남고, 그 커밋의 행은 배포 대상이나 base가 달라져도 그
검증이나 배포를 다시 시작하지 않는다. 같은 Bead의 다음 PR은 같은 작업을 다시
쓰더라도 실제 결과로 판정하며, 넘기려면 새 PR에서 다시 요청한다. 머지 전 검증의
결과에는 머지 커밋이 남지 않고, 그 `pass`는 머지 뒤 검증을 대신하지 않는다. 행에
적힌 머지 커밋이 GitHub와 달라 고칠 때(`update:merge_sha`)는 고친 커밋을
포함하는 배포의 연결만 함께 옮긴다.

머지 전 검증에는 `skip`이 없다. 결과를 넘어 병합하려면 `pr_wait.merge`를 쓴다.
`repo_operation`·`bead` 대상의 `skip`이 머지 전 검증을 가리키면
`bad_request`(`action_unknown`)다.

실행 중인 스크립트 뒤에 서는 요청은 그 스크립트가 끝나면 이어진다. 보류된 기록의
프로세스 그룹에 자식이 살아 있어도 실행 중으로 본다. 끝났는지 알 수 없는 기록
뒤에서는 배포만 이어진다. 배포 스크립트가 잡는 잠금을 확보해 앞선 배포가 돌지
않는 것을 확인하기 때문이고, 설정 화면의 수동 배포도 같다. 검증과 일회성 작업의
`run`은 종료가 확인되거나 사람이 그 기록의 결과를 확정할 때까지 `queued`로 선다
(`waiting_for.unconfirmed`).

저장소 작업의 `cancel`은 스크립트를 끝내고 종료를 확인했을 때만 `cancelled`로
닫는다. 확인하지 못하면 `failed`와 `process_unconfirmed`로 답하고, 그 기록은
뒤의 실행을 계속 막는다.

`bead.clear`, `pr_wait.settle`, `cleanup.run`, `cleanup.skip`이 Bead의 연결을
떼는 규칙(`detach:repo_operation`)은 같다.

- 실행 중이면 그 뒤에 선다.
- 다른 Bead가 함께 걸려 있으면 이 Bead의 연결만 떼고 작업은 그대로 둔다.
- 이 Bead가 마지막이고 실행이 끝났으면 작업을 바로 닫는다. 아직 읽지 않은 종료
  기록은 평소와 같은 확인을 거쳐 성공이면 `succeeded`로 남긴다. 성공이 아니면
  재시도를 예약하지 않고 `cancelled`로 닫으며 종료 코드를 남긴다.
- 종료를 확인하지 못한 기록도 연결은 뗀다. 남은 Bead가 없으면 보류로 남아 뒤의
  실행을 막고, 그 사실을 `notes`에 적는다. Worker는 종료가 확인되면 그 기록을
  `cancelled`로 닫는다. 그 전에 풀려면 그 작업을 `repo_operation`으로 지정해
  결과를 확정한다(`pass`, `fail`).
- 저장된 결과를 다시 읽어, 끝나지 않은 작업에 연결이 남아 있으면 그 단계와
  요청은 `failed`(`repo_operation_link_kept`)다.

`queue_entry.start`는 대기 자리가 없어도 `process_unconfirmed`가 남은 Bead에 쓸
수 있다. 이 표시는 이 조작과 종료를 확인한 `attempt.end`만 푼다. `resume`과
`prerequisite.skip`은 표시가 남아 있으면 `process_unconfirmed`로 실패한다.

`patch`는 `path`가 가리키는 한 자리를 `value`로 바꾼다. 대기열이 읽을 때 쓰는
형식 정리를 그대로 통과하는 값만 쓰고, 이전 값·호출자·사유를 같은 쓰기로 장부에
남긴다. 장부와 요청 기록, 넘긴 리뷰 조건(`review_waivers`), 강제 처리기만 쓰는
표시(`forced`, `force_request`, `pr_skips` 등)는 바꿀 수 없다. 표시를 담은
기록이나 배열을 통째로 바꿔도 같다. 표시의 목록은
`server/worker/force/patch.js`의 `FORCED_MARKS`다. 손댄 저장소 작업은 실제
실행으로 다시 끝나기 전까지 다른 Bead의 성공 근거에서 빠진다. 화면에는 없다.

응답:

- `outcome`: `applied`(끝까지 처리), `started`(배포·검증·머지를 시작함),
  `queued`(실행 중인 작업 뒤에 세움), `failed`(처리 중 실제 실패).
- `steps`: `{ step, result, reason? }[]`. `result`는 `ok`, `skipped`(이미 됐거나
  하지 않은 일), `unconfirmed`(확인하지 못하고 진행), `failed`다. 같은 정리가
  다시 필요했으면 이름 뒤에 `(2)`처럼 번호를 붙인 줄이 따로 남는다.
- `skipped_checks`: 이 요청이 건너뛴 평소 조건의 이름들.
- `failure`: 실패한 단계와 사유 `{ step, reason }`, 아니면 `null`.
- `waiting_for`: `queued`일 때 앞선 실행
  `{ operation_id, generation, kind, bead_ids }`. 이 값을 `pin`에 담아
  `interrupt: true`로 다시 보내면 그 실행을 끝내고 진행한다. `own: true`면 이
  요청이 만든 실행이 차례를 기다리는 것이고, `unconfirmed: true`면 그 작업의
  종료를 확인하지 못해 기다리는 것이다. 둘 다 끝낼 실행이 없다.
- `notes`: 사람이 확인해야 하는 줄. 예: 배포를 중간에 끊은 경우.
- `line`: 카드의 결과 줄에 그대로 보이는 한 문장. `notes`를 포함한다.
- `history`: 이력 기록 결과 `ok` 또는 `failed`. 조작 결과는 바꾸지 않는다.
- `queue`: 처리 뒤 대기열. REST는 `GET /api/worker/queue`와 같은 모양이다.

같은 `request_id`를 다시 보내면 새로 실행하지 않고 저장된 결과를 돌려주거나
서버가 멈춘 단계부터 잇는다. 끝난 요청은 최근 300건까지 전체를 남기고, 그 앞
2,000건은 결과·실패 단계·`line`만 남긴다. 줄어든 기록도 같은 답을 돌려주며
`steps`만 비어 있다. 끝나지 않았거나 병합 결과를 아직 지켜보는 요청은 줄이지
않는다. 같은 `request_id`에 다른 내용이 오면 `bad_request`다.

행을 완료로 내리는 요청이 Bead를 닫고 행을 옮기기 전에 서버가 멈추면, 다음
시작에서 정리 재개가 끝난 뒤 Bead를 원래 상태로 한 번 되돌린다(`restore:bead`).
요청의 상태는 그대로여서 `queued`였으면 차례가 올 때 이어지고, 아니면 재전송이
잇는다. 되돌림이 끝나기 전에 온 재전송은 그 뒤에 이어져 응답이 늦을 수 있다.
되돌리지 못하면 요청은 `failed`와 `bd_restore_failed`로 끝나고 다시 시도하지
않는다. 닫기 전에 원래 상태를 읽거나 저장하지 못하면 Bead를 닫지 않고 `failed`로
답한다.

뒤에 세운 요청은 같은 `target.kind`와 식별자로 온 새 요청이 대신한다. 앞의
요청은 `failed`와 `superseded`로 끝나고, 등록해 둔 실행 전 배포도 함께 취소된다.
앞의 요청이 서버가 멈출 때 닫아 둔 Bead가 있으면 새 요청이 되돌림부터 한다. 같은
Bead의 다른 대상에 온 요청은 차례만 나누고 대신하지 않는다.

요청 자체가 잘못된 경우(모르는 대상·조작, 없는 식별자, 사유나 `pin` 누락, 호출자
검사 불통과)만 `bad_request`이고, REST는 `code`에, WebSocket은
`error.details.code`에 이유 코드를 싣는다. REST로 온 `click`, 세션 참조 없는
세션 요청, 실행 중인 무인 시도의 세션 참조가 호출자 검사에 걸린다.

화면 클릭은 `expected_revision`을 함께 보낸다. 고른 대상이 그 사이 바뀌었으면
`{ applied: false, conflict: true, reason: "selection_changed" }`로 답하고
적용하지 않는다. 공급자 보류, 외부 작업 대기, 실행 전 수동 배포 요청, 대화
기록은 판본만으로 교체를 알 수 없어, 창의 조작에 실린 `seen`을 그대로 되돌려
보내야 한다. 값이 없거나 지금 기록과 다르면 같은 답이다. 세션 호출은 판본을
대조하지 않고 최신 상태에 적용하며 `pin`만 대조한다.

##### 강제 조작 창의 목록

`list-worker-force-targets`는 읽기 요청이다. 입력은
`{ subject?, root_dir? }`이고 `subject`는 `{ kind: "bead", bead_id }`,
`{ kind: "repo_operation", operation_id }`,
`{ kind: "provider_hold", runner, target_id? }` 중 하나다. 응답은
`{ revision, options, leftovers }`다.

- `options`: `subject`에 지금 쓸 수 있는 조작
  `{ target, action, label, description, about, pin?, seen?, live }[]`.
  `target`·`action`·`pin`·`seen`을 그대로 `worker-force`에 싣고 `revision`을
  `expected_revision`으로 보낸다. `live`는 그 조작이 뒤에 설 실행 중인 작업이다.
  비어 있지 않을 때만 끝내기 선택을 보이고, 고르면 첫 항목의 `operation_id`와
  `generation`을 `pin`에 더해 `interrupt: true`로 보낸다. `patch`는 나오지
  않는다.
- `leftovers`: `subject`를 생략했을 때 카드로 그려지지 않는 대상
  `{ subject, title, detail }[]`. 대기열 밖에 기록만 남은 Bead, 붙은 실행이 없는
  공급자 보류, 종료를 확인하지 못한 채 Bead가 모두 떨어진 저장소 작업, 뒤에 세워
  둔 강제 요청이다.

뒤에 세워 둔 요청이 있는 동안 대기열 스냅샷에 그 `request_id` 배열
`force_waiting`이 실린다. 없으면 키를 생략한다. 화면은 이 값에서 사라진 요청의
대기 줄을 지운다.

##### 기존 버튼의 강제 결과

[완료로 내리기], [정리 재시도]·[배포 재시도]·[배포 없이 정리], [머지], ✕ 내리기,
[폐기], [폐기 포기], [지금 시작], [지금 재시도], ▶ 이어하기는 메시지 이름과 변경
대조를 그대로 두고 같은 처리기로 넘긴다. 강제 처리기가 맡은 응답에는
`force: { request_id, target, action, pin, outcome, line, steps, failure, waiting_for }`가
실린다. ✕ 내리기, [지금 시작], [지금 재시도], ▶ 이어하기, 실행 중인 검증·배포의
`취소`는 평소 경로가 먼저 처리하고, 평소 경로가 받지 않는 상태일 때만 `force`를
싣는다. [지금 시작]이 자리나 레인 순서를 기다리는 것은 받지 않은 상태가 아니다.
그것을 넘는 시작은 강제 조작 창의 `queue_entry.start`에만 있다. [폐기]의
`attempt_id`가 그 `bead_id`의 시도가 아니면 `selection_changed`로 답한다.

카드의 결과 줄은 `line`을 그대로 보인다. `failed`와 `queued`는 다음 클릭까지
남는다. `queued`이고 `waiting_for`에 `own`도 `unconfirmed`도 없으면
`끝내고 지금 진행`이 붙고, 누르면 `waiting_for`를 `pin`에 담은 `interrupt: true`
요청을 `worker-force`로 보낸다.

#### 대기 중인 검증·배포 취소

`repo_operations`는 이 저장소에서 첫 실행을 기다리는 `queued`와 첫 실패 뒤
재시도를 기다리는 `retry_pending` 중 취소 가능한 작업을 보여 준다.
검증(`verify`)과 배포(`deploy`)만 포함한다. 기동이 시작됐거나 결과가 불확실한
작업, 후속 잡(`job`), 다른 저장소의 검증은 제외한다. 실행 전인 수동 배포는 접수
번호를 `operation_id`로 쓰고 실행과 연결된 뒤에는 실행 번호를 쓴다. Worker가
연결되지 않았거나 대기 작업이 없으면 빈 배열이다.

Worker와 모니터 저장소 설정은 같은 판정으로 받은 `cancel_bead_ids`가 있는 대기
행에만 [✕ 제거]를 표시한다. 이 배열에는 이전 시도에서 이어진 이슈와 실행 준비 뒤
연결된 PR의 이슈도 포함한다. 빈 배열은 관련 이슈가 없는 수동 요청이다. 실행 전
수동 배포를 제거하면 접수 기록에 `cancelled_at`을 남기고 같은 요청이 다시
도착해도 실행하지 않는다.

검증의 [보류 항목 모두 제거]는 현재 저장소에서 순번이 없는 보류 검증 중 취소
가능한 대상만 한 번에 확인한다. 확인한 목록의 실행 번호를 한 건씩 아래 취소
요청으로 보내며 성공한 응답의 새 버전을 다음 요청에 쓴다. 목록 충돌, 거절, 응답
유실 때는 재전송하지 않고 멈춘다.

자동 병합 전 검증의 재시도 대기는 연결된 모든 PR에 대해 같은 저장소, 대상
브랜치, PR, 커밋으로 더 늦게 요청한 다른 기준 커밋의 검증이 통과했으면 자동으로
종료한다. 이력의 `state`는 `cancelled`, `cancellation_reason`은
`newer_verify`다. 원래 검증의 로그와 실패 기록은 보존하며 그 검증을 통과로
처리하거나 재시도 횟수를 쓰지 않는다.

자리를 받지 못해 실행하지 못한 검증은 실패가 아니라 보류다. `state`는
`cancelled`, `cancellation_reason`은 `seat_wait_expired`이고 화면에는 "자원 대기
만료 · 실행 안 됨"으로 보인다. 공통 실행기가 `seat-wait-v1`을 알리지 않으면 이
보류 없이 전처럼 실패로 정산한다. 자동으로 다시 실행하지 않고 재시도 횟수도 쓰지
않으며 알림은 보류 하나에 한 번 보낸다. 사람의 재시도(`정리 재시도`,
`검증 실행`, 강제 조작의 `지금 다시 실행`)가 새 작업 ID로 다시 접수한다. PR 행의
`머지`는 다른 미통과 검증과 같이 다시 검증하지 않고 병합한다.

먼저 아래 요청으로 목록과 큐 버전을 함께 읽는다.

```http
GET /api/worker/queue?root_dir=%2Frepos%2Fdemo
```

응답에서 취소할 작업 하나를 고른다. 여러 Bead가 같은 작업을 기다리면
`bead_ids`에 나열된 모두에게 취소가 적용된다. 수동 배포는 목록이 비어 있을 수
있다.

```json
{
  "revision": 42,
  "repo_operations": [
    {
      "operation_id": "8b2c4e0d9a1f5b7c3d6e2a90",
      "kind": "verify",
      "state": "queued",
      "bead_ids": ["UI-a", "UI-b"]
    }
  ]
}
```

```http
POST /api/worker/repo-operations/cancel
Content-Type: application/json

{"root_dir":"/repos/demo","operation_id":"8b2c4e0d9a1f5b7c3d6e2a90","expected_revision":42}
```

- 적용하면 HTTP 200 `{"ok":true,"applied":true,"revision":43}`을 돌려준다.
  작업은 `cancelled`로 남고 재시작해도 자동으로 다시 실행되지 않는다. 취소 뒤
  사람이 머지나 정리 재시도를 새로 승인하면 별도 작업 ID로 실행한다. 대기자는
  `repo_operation_cancelled`를 받아 머지와 성공 후 정리를 멈춘다. 취소 요청은
  PR, 보관 여부, Bead 상태를 바꾸지 않는다.
- 버전이 달라졌으면 HTTP 200
  `{"ok":true,"applied":false,"conflict":true,"revision":43}`을 돌려준다. 새
  목록에서 대상과 영향을 다시 확인한다.
- 없는 ID, 다른 저장소, 기동·종료·취소된 작업 등은 HTTP 200
  `{"ok":true,"applied":false,"conflict":false,"reason":"rejected"}`로 거절한다.
  연결된 Worker가 없으면 `reason`은 `no_attachment`다. 거절은 버전을 올리지
  않는다.
- 미등록 경로, 공백이 든 ID, 0 이상의 안전한 정수가 아닌 버전 등은 HTTP 400
  `{"ok":false,"error":"bad_request"}`를 돌려준다.

#### 실행 중인 검증·배포 취소

Worker 화면과 모니터 저장소 설정 창의 검증·배포 행은 실행 중인 자동·수동 작업에
`취소`를 단다. 행 카드가 `attempt_id`, 실행 시작 시각 `run_started_at`, 감독
프로세스 번호 `run_pid`를 함께 실어야 버튼이 그려진다. 사람이 대상과 영향을 한
번 확인하면 아래 WebSocket 요청을 보낸다. 배포 확인문은 이미 반영된 변경이 남을
수 있다고 알린다.

```json
{
  "type": "worker-repo-operation-cancel-running",
  "payload": {
    "repo_id": "/repos/demo",
    "operation_id": "8b2c4e0d9a1f5b7c3d6e2a90",
    "attempt_id": "8b2c4e0d9a1f5b7c3d6e2a90:1",
    "started_at": 1797441063921,
    "pid": 4242,
    "confirmed": true
  }
}
```

- 서버는 저장소·작업·attempt·실행 시작 시각·프로세스 번호와 프로세스 소유를 다시
  확인한 뒤 그 실행의 감독 프로세스 하나에만 취소 신호를 보낸다. 다른 프로세스와
  외부 실행은 건드리지 않는다. 요청은 `cancel_request`로 저장되고, 행 카드는
  `cancel_requested_at`을 실어 `취소 중 · 종료 확인 대기`로 보인다.
- 응답 `{ ok: true }`는 요청 접수일 뿐이다. 스크립트 프로세스 그룹이 끝난 것이
  확인된 뒤에만 기록이 바뀐다. 검증은
  `cancelled`(`cancellation_reason: "user_request"`)가 된다. 배포는 반영 여부가
  불명확하므로 `deployment_unconfirmed` 보류(`hold_reason` `cancelled:aligned`
  또는 `cancelled:alignment_unconfirmed`)로 남고, 기존
  `worker-repo-operation-confirm-deployment` 확인 뒤 `cancelled`로 기록된다. 이
  보류는 자동 진단·알림을 열지 않는다. 종료를 확인하지 못하면
  `cleanup_unconfirmed` 보류로 남고 기록·로그·재시도 한도를 보존한다.
- 같은 실행에 대한 반복 요청은 신호만 다시 보내고 `already_requested: true`를
  돌려준다. 신호보다 먼저 스크립트가 끝났으면 그 결과(성공 포함)대로 기록한다.
  취소 요청 뒤 실패로 끝난 실행은 자동 재시도하지
  않는다(`retry.blocked_reason: "user_cancel"`). 서버 재시작 뒤에도 저장된
  요청으로 신호를 다시 보낸다. 취소는 머지·정리·종료 승인이 아니며 새 실행은
  사람의 별도 요청으로만 시작한다.
- 거절은 `{ ok: false, reason, queue }`다. `reason`은
  `repo_operation_cancel_unconfirmed`, `repo_operation_missing`,
  `repo_operation_cancel_stale`(다른 attempt·시작 시각·프로세스 번호·요청),
  `repo_operation_not_running`(대기 중 — 위 대기 취소를 쓴다),
  `repo_operation_finished`, `repo_operation_finishing`(종료 처리 중),
  `repo_operation_cancel_failed`(서버 내부 오류), `no_attachment` 중 하나다.
  결과 확인을 보류한 실행과 취소 신호를 모르는 이전 감독 프로세스는 강제 요청
  `repo_operation.cancel`로 끝내고 결과를 `force`에 싣는다. 확인 플래그나 실행
  식별이 빠진 요청은 `bad_request` 오류다.

### 카드의 단일 배포 취소와 생략

`GET /api/worker/queue?root_dir=<등록된 절대 경로>`와 Worker·모니터 갱신 자료에
표시할 배포가 있으면 작업 번호별 `deploy_cards`를 싣는다. 기존 `repo_operations`
목록과 세 필드 취소 요청은 그대로 쓴다. `action`이 `null`이면 `reason`을 읽고
전송하지 않는다. 일반 취소는 실행 전의 한 건에만, 생략은 실행 예약 전 보류된
단일 직접 반영 건에만 표시한다. 진행 중 진단 세션은 닫지 않는다.

1. 최신 목록에서 저장소, 이슈, 작업, 시도, 기준 브랜치, 커밋과 영향을 대조한다.
   `target`의 값은 그 판본 그대로 사용한다. 다른 저장소로 전환하거나 대상이
   바뀌면 확인을 버린다.
2. 사용자가 확인하면 `action`에 따라 `POST /api/worker/repo-operations/cancel`
   또는 `POST /api/worker/repo-operations/skip-deploy`로 한 번만 전송한다.
   `target`에 `confirmed:true`와 이 행동에만 쓰는 고정 `request_id`를 더한다.
   생략은 `quickfix_attempt_id`가 필수다. 아래는 격리 예시다.

```http
POST /api/worker/repo-operations/skip-deploy
Content-Type: application/json

{"root_dir":"/repos/demo","operation_id":"8b2c4e0d9a1f5b7c3d6e2a90","expected_revision":42,"attempt_id":"8b2c4e0d9a1f5b7c3d6e2a90:1797288000651","quickfix_attempt_id":"demo-a-1797286089803-2","bead_id":"demo-a","target_base":"main","target_sha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","merged_sha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","confirmed":true,"request_id":"demo-skip-a"}
```

3. HTTP 200의 `applied:true`와 `revision`은 취소가 저장됐음을 나타낸다. 다시
   조회해 같은 작업의 `receipt`에서 요청 키, 입력 판본, 처리 판본, 두 시도와
   대상을 대조한다. 동일 입력·키를 다시 받으면 `replayed:true`로 저장한 결과만
   반환한다. `cleanup`은 생략 후 정리 진행(`pending`), 완료(`completed`),
   중단(`blocked`)을 구분한다. 이슈의 Worker 이력에서도 결과를 확인할 수 있다.
   다음 배포는 기존 순서대로 진행할 수 있다. 일반 취소는 이슈를 닫지 않는다.
   생략 기록은 설치·종료·배포 성공 증명에 사용할 수 없다.

잘못된 입력·미등록 경로는 HTTP 400, 조회 전용 화면 요청은 HTTP 403으로 거절한다.
판본·대상 변경, 실행 근거 불명, 잠금 충돌, 정리 권한 불명, 키 충돌 등은 HTTP 200
`{"ok":true,"applied":false,"reason":"deployment_changed","refresh":true}`처럼
사유를 돌려준다. 응답이 유실되면 같은 키의 기록부터 다시 조회한다. 확인되지
않으면 미확인으로 남기고 자동 재전송이나 수동 정리를 하지 않는다.

### HTTP 외부 작업 대기 API

모든 요청은 등록된 워크스페이스의 절대 경로 `root_dir`를 받는다. POST 본문은
JSON이며 GET은 쿼리로 받는다. 모든 응답에 `Cache-Control: no-store`를 설정한다.
`:id`는 `w-<12자리 소문자 hex>` 형식이다.

| 요청                                          | 입력                                                          | 성공 응답 (HTTP 200)                                                                        |
| --------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `POST /api/worker/external-wait`              | `{ root_dir, bead_id, owner, worktree, execution_sha, jobs }` | `{ ok:true, wait_id, decision:'hold'\|'detached'\|'done', budget, jobs }`                   |
| `POST /api/worker/external-wait/:id/hold`     | `{ root_dir }`                                                | `{ state:'running'\|'done'\|'detached'\|'completing'\|'resumed'\|'stopped', budget, jobs }` |
| `GET /api/worker/external-wait/:id?root_dir=` | 쿼리 `root_dir`                                               | 대기 레코드 전체                                                                            |
| `POST /api/worker/external-wait/:id/check`    | `{ root_dir }`                                                | 즉시 관찰한 대기 레코드 전체                                                                |
| `POST /api/worker/external-wait/:id/stop`     | `{ root_dir }`                                                | `stage:'stopped'`인 대기 레코드 전체                                                        |
| `POST /api/worker/external-wait/:id/resume`   | `{ root_dir, mode:'fork'\|'fresh' }`                          | `{ ok:true, attempt_id }`                                                                   |

등록의 `owner`는 `{kind:'worker', attempt_id}` 또는
`{kind:'session', session_ref, session_pid, session_start}`다. `worktree`는 절대
경로, `execution_sha`는 40자리 hex다. `jobs`는 다음 두 형식의 배열이며 빈 배열은
즉시 `done`이다.

- Slurm:
  `{adapter:'slurm', ssh_host, job_id, submitted_at, log_path, expected}`.
  `ssh_host`는 옵션처럼 시작하지 않는 SSH alias이고 `expected`는 출력 경로를
  하나 이상 담는다. `scheduler_submit_time`은 선택적 작업 식별 정보다.
- Process:
  `{adapter:'process', pid, submitted_at, workdir, log_path, expected?}`.
  `workdir`와 `log_path`는 절대 경로다. `process_start`는 선택적 프로세스 시작
  식별 정보다. `submitted_at`은 두 어댑터 모두 ISO 시각이다.

등록·hold 응답의 `jobs`는 `{adapter, job_id|pid, state, terminal}`로 투영하고,
바로 실행으로 바뀐 `sjob_local` 잡은 `job_id|pid` 대신 `ssh_host, local_id`를
싣는다. `budget`은 `{turns_total:3, turns_used}`다. hold는 최대 540초 기다리며
세 번째 호출까지 턴을 소비하고 네 번째는 관찰 없이 `detached`로 바꾸고 Bead의
`external_wait` 키를 쓴 뒤 재확인한다. hold 중 완료는 `done` 응답만 반환하며
재개하지 않는다. 동시에 중단되면 `state:'stopped'`를 반환한다.

전체 레코드는
`wait_id, root_dir, bead_id, owner, worktree, execution_sha, registered_at, stage, budget, next_observation_at, error_count, last_error, jobs, completion, resume`를
포함한다. `check`는 `hold`·`detached`에서만 가능하다. `stop`은 관찰을 중단하고
키 제거를 재확인하며 실제 작업에 신호를 보내지 않는다. `resume`은
`completing`에서 세션 소유이거나 Worker 소유의 `resume.error`가 있을 때
허용한다. 오류 없는 예약이 남은 경우 `fork`는 거부하고 `fresh`는 허용한다.

실패 응답은 `{ok:false, error, status?}`다. 잘못된 경로·ID·등록 필드·mode는 400,
없는 레코드는 404, 중복 등록·허용되지 않은 단계·재개 거부는 409다. 중복 등록은
`error:'wait_exists'`와 기존 `wait_id`를 포함한다. 메타데이터 쓰기 또는 재확인
실패는 500 `bead_write_failed`이며 변경된 `detached`·`stopped` 단계와
`last_error`를 보존한다. 그 외 내부 오류는 500 `internal_error`다. 재개 연결
전에는 409 `resume_unwired`를 반환한다.

웹소켓의 `external_waits[]`도 위 레코드에서 공개 필드만 투영한다. 카드 조작은
`external_wait_check`·`external_wait_stop`·`external_wait_resume`이다. 본문은
`{root_dir, wait_id}`이며 재개에는 `mode:'fork'|'fresh'`를 더한다. 레코드 없이
키만 남은 조치 필요 사유의 중단 조작은 `bead_id`도 싣는다. 서버는 해당 이슈의
현재 키가 `wait_id`와 일치하는지 확인한 뒤에만 제거한다. 성공 응답은 서비스
결과와 `queue`(갱신된 장식 스냅샷), 실패는 표준 오류 응답이다. 세 조작 모두
소비자 이슈의 타임라인에 클릭을 기록한다.

`external_wait_takeover`(`▶ 바로 실행`, UI-qbgj §3.4)의 본문은
`{root_dir, wait_id, cpus, mem_gb}`이고 `cpus`·`mem_gb`는 1 이상의 정수다.
서버는 레코드별 조작 잠금을 잡고(진행 중 관찰이 끝나기를 기다린다)
`hold`·`detached`의 단일 `PENDING` Slurm 잡이며 `takeover` 표시가 없는지 다시
판정한 뒤, ssh 전에 `takeover:{state:'pending'}`을 저장하고 그 호스트에서
`sjob takeover <id> -c <cpus> -m <mem_gb> --json`을 실행한다. 성공하면 같은
`wait_id`에서 그 잡을 `sjob_local`로 제자리 교체하고 응답은 레코드 전체와
`queue`이며 타임라인에 클릭을 기록한다. 거부는 sjob 사유를 `error.code`로,
한국어 문구를 `error.message`로 돌려주고 표시를 지운다. ssh 실패·시간 초과·해석
불가·sjob `busy`는 결과 불명으로 표시를 `unknown`에 두고 관찰이 `--result`로
복구한다. 잠금이나 표시가 이미 있으면 409 `busy`, 대상이 아니면 409
`takeover_not_allowed`다. 카드 조작은 `placement:'card'`이고 payload에
`job_id`·`ssh_host`·`capacity`(있을 때)를 싣는다 — `confirm`은 없다.

## Session-log (transcript) channel (spec §5.6)

Streams a per-attempt raw runner event stream to the transcript viewer.

- `subscribe-session-log` payload:
  `{ id: client_id, attempt_id, launch_id?, session_ref?, root_dir?, resume_session_id? }`
  — `launch_id`가 없으면 기존 main attempt log를 구독한다. `launch_id`가 있으면
  대상 workspace의 exact attempt와 그 attempt의 normalized delegation summary를
  먼저 확인한 뒤 해당 stream만 구독한다. `root_dir`은 선택이며 (UI-eey2 §9.5)
  있으면 registry allow list로 검증한 그 workspace를, 없으면 현행대로 connection
  workspace를 대상으로 한다 — 등록되지 않은 경로는 `bad_request`다. 구독
  레지스트리는 client id로 키를 잡으므로 충돌이 없다. replies `ok`, then pushes
  a `session-log-snapshot`; a live attempt then pushes `session-log-append` per
  new event. A Done/Failed attempt is snapshot-only.
- After reconnect the client checks the open drawer against a fresh queue for
  its original workspace, attempt, optional launch and live session. It then
  sends a new subscription id and `resume_session_id`. The server rechecks that
  identity before following the log. A new snapshot replaces the reading buffer
  and only subsequent appends for that subscription are accepted. File readers
  use the snapshot byte boundary to exclude delayed events already in the file.
  Repeated lines with identical text remain separate events.
- `unsubscribe-session-log` payload: `{ id: client_id }`.
- `session-log-snapshot` (push) payload:
  `{ id, attempt_id, launch_id?, lines:[…], last_event_at, expired?, notice?, read_error? }`
  — the persisted raw jsonl events plus the log file's mtime in epoch ms (`null`
  when the file cannot be stat'd). The raw events carry no timestamp, so this is
  where the drawer's "얼마 전에 움직였나" starts; live appends are stamped
  client-side on receipt. `expired: true` + `notice: '만료됨(180일 보존 정책)'`
  (record-timeline-retention §4) mark a transcript the read-resolution order
  found in NONE of its locations for a SETTLED attempt — the retention policy
  deleted it. Both keys are ABSENT otherwise: "정책이 지웠다"와 "아무것도 쓰지
  않았다"는 다른 대답이므로 빈 `lines`로 겹쳐 말하지 않는다. A running attempt
  whose file has not appeared yet is a one-poll race, never `expired`.
- `session-log-append` (push) payload: `{ id, attempt_id, launch_id?, event }` —
  one raw event. Delegation 구독에서는 두 push payload 모두 요청한 `launch_id`를
  echo한다. 다른 workspace의 attempt, unknown launch, unauthorized launch는
  filesystem을 조회하거나 구분 가능한 오류를 내지 않고 같은
  `read_error: restricted`를 돌려준다. 실제 읽기 실패는
  `read_error: unreadable`이다. 오류와 만료는 빈 결과로 처리하지 않는다. 첫
  묶음이나 오류가 오기 전에는 구독 등록만으로 결과를 알 수 없다.

### `session_ref` 변형 (UI-4xzk §4.3)

`session_ref: { bead_id, provider, session_id }`가 있으면 attempt가 아니라
**인터랙티브 세션 자신의 transcript 파일**을 연다. attempt도 runtime broker도
없으므로 `last_activity` overlay 대상이 아니다.

- `launch_id`와 함께 오면 `bad_request`다(두 변형은 배타적이다).
- `attempt_id`는 반드시 `session:<provider>:<session_id>`여야 한다 — 이 값이
  클라이언트 store·drawer의 키다. 불일치는 `bad_request`.
- `provider`는 `claude|codex|hermes|agy` enum, `session_id`는
  `^[A-Za-z0-9._-]+$`(경로 구분자·`..`·셸 해석 문자 차단). 위반은 `bad_request`.
- **인가**: 서버는 대상 workspace에서 `bd show <bead_id> --json`을 읽어
  `metadata.session_ref` 항목 중 `(provider, session_id)`가 일치하는 것이 있을
  때에만 파일을 연다. 없으면 **filesystem을 전혀 조회하지 않고**
  `{ lines: [], last_event_at: null, read_error: 'restricted' }`로 답한다. 즉 이
  경로로 읽히는 파일은 "어떤 Bead가 자기 세션이라고 기록한 파일"뿐이다.
- host 불일치(`remote`)도 접근 제한으로 답한다. 파일을 찾거나 읽지 못했거나
  `bd show`가 실패했을 때는 `unreadable`로 답하고 원문이나 경로를 보내지 않는다.
- snapshot은 **마지막 개행까지만** 파싱한다: 끝에 개행 없이 남은 바이트는 쓰는
  중인 레코드일 수 있으므로 snapshot에 넣지 않고, 그 오프셋이 tail follow의
  시작점이 된다 — 그 레코드는 완성된 뒤 append로 정확히 한 번 도착한다.
  `last_event_at`은 파일 mtime(epoch ms)이다.
- 이후 새 완전한 줄마다 `session-log-append`가 온다. 서버 어댑터가 Claude
  프로젝트 JSONL과 Codex rollout을 모두 runner 이벤트 형식으로 투영하므로
  클라이언트 파서는 attempt 로그와 같다. 파일이 삭제·교체돼도 reader는 새 파일을
  다시 열지 않는다 (다시 열면 새 snapshot).
- 두 push payload 모두 `launch_id`를 싣지 않는다.

### session-log의 사람 입력과 자동 압축 요약 (UI-4xzk §5.3, UI-mmfe8)

세션 transcript에는 attempt 로그에 없는 **사람 입력 턴**이 있다. 파서
(`app/utils/transcript-lines.js`)는 이를 `DisplayLine.kind === 'user'`로 낸다:
Claude `type: 'user'` 레코드의 `message.content` 텍스트(문자열이거나 `text` 블록
연결)에서 `<system-reminder>…</system-reminder>`를 제거하고 trim한 결과가 비어
있지 않을 때, 그리고 Codex `item.completed` + `item.type === 'user_message'`일
때다. `user_message`는 beads-ui가 정의한 확장 항목이며, 서버 어댑터가 rollout의
`event_msg`/`user_message`를 그 형식으로 투영한다. `tool_result`만 담은 Worker
attempt 로그에는 사람 입력 줄이 생기지 않는다.

Claude가 `type: 'user'` 레코드에 `isCompactSummary: true`를 붙이면, 같은
방식으로 추출한 텍스트를 `DisplayLine.kind === 'compaction'`으로 낸다. 기록 창은
각 요약을 도착 순서대로 「자동 압축」 한 줄로 접어 표시하고, 해당 줄을 누르면
요약 전문을 펼친다. 같은 문구라도 이 표식이 없는 사람 입력은 `user`로 표시한다.
같은 레코드의 `tool_result`는 도구 실행 줄에 연결한다.

## Prompt inspection (UI-rxp3 §4/§5)

Read-only, request/response. The recorded prompts are multi-kilobyte and almost
never rendered, so they are STRIPPED from the worker-queue push
(`attemptsWithUsage`) and fetched only when a reader opens them. Workspace scope
is the TARGET workspace, exactly like `subscribe-session-log`: the connection's
own unless the payload names a validated `root_dir`.

- `get-attempt-prompt` payload: `{ attempt_id, root_dir? }` — replies
  `{ attempt_id, system_prompt, task_prompt, recorded_at }`, or
  `{ missing: true }` for an attempt recorded before the fields existed (or one
  of another workspace). `recorded_at` is the attempt's `started_at` in epoch
  ms.
- `get-bead-prompt` payload: `{ bead_id }` — the same record for the bead's
  NEWEST attempt that recorded one. A bead that was never dispatched replies
  `{ missing: true, default_task_prompt }` — what the next dispatch would send,
  so the panel can preview it without holding a copy of the text.
- `get-bead-timeline` payload: `{ bead_id, root_dir? }` — replies
  `{ bead_id, events: TimelineEvent[], attempts: Attempt[] }` with the bead's
  WHOLE Worker history, NEWEST FIRST (record-timeline-retention §9), for the
  issue detail panel's `Worker 이력` 섹션. The five lines `bead_timelines` puts
  on the queue snapshot answer the tile's question; this answers the page's, and
  the page reveals the list progressively rather than the server paging it.
  `attempts` is the §7 union of the live queue's rows and the bead's transferred
  `attempts/<attempt_id>.json` records, deduped by `attempt_id` with the live
  row winning: the panel's 세션 이력 and 총 사용량 are computed from that union
  ∪ the client queue store, so a bead whose finished records already left
  `queue.json` still shows its sessions and its cumulative usage. `root_dir`
  follows the `get-attempt-prompt` convention (registry allow list; absent keeps
  the connection workspace). An unknown bead, a workspace with no Worker
  attachment, and a bead that was never dispatched all reply
  `{ bead_id, events: [], attempts: [] }` rather than an error — the section
  then renders nothing at all, not an empty state.
- `subscribe-bead-detail` payload: `{ id, root_dir, bead_id, attempt_id? }`. The
  client supplies a subscription ID and a registered workspace path. The reply
  is `{ id, root_dir, bead_id, events, attempts, usage, attempt? }`. Both
  streams are `{ items, cursor }`, newest first, at most 20 rows. `cursor` is
  `{ at, id }` for the last row when more exist, otherwise `null`. Events sort
  by `at`, attempts by `started_at`, and both break timestamp ties by descending
  stable ID. The attempt population is a union by attempt ID with the current
  queue record taking precedence over the transferred record. `usage` summarizes
  that whole union. Supplying `attempt_id` likewise reads that union and returns
  the requested row separately, even if it lies outside the page.
- `page-bead-detail` payload: `{ id, stream?, cursor?, attempt_id? }`. With
  `stream: "events"` or `"attempts"` and its cursor, the reply contains that
  stream's next page. Omitting both returns the first page of both. The server
  sends `bead-detail-changed` with `{ id, root_dir, bead_id }` when the
  subscribed bead's data changes so the client can refresh it.
- `unsubscribe-bead-detail` payload: `{ id }`. Closing the connection or
  changing its workspace also releases the subscriptions.
- `get-session-refs` payload: `{ bead_id, root_dir? }` — replies
  `{ bead_id, sessions: SessionRefView[] }` with the same view shape and the
  same projection rules as `session_active[].session_refs` above. `root_dir`
  follows the `get-attempt-prompt` convention (registry allow list; absent keeps
  the connection workspace). A `bd show` failure, an unknown bead, and an absent
  key all reply `{ bead_id, sessions: [] }` rather than an error — the detail
  panel simply draws no session rows. Bead `status` is deliberately NOT carried:
  the panel already holds it, and two sources of one fact can disagree.
- `get-worker-system-prompt` payload: `{}` — replies
  `{ target_base_placeholder, system_prompt, variants:[{ key, label, condition, system_prompt }] }`.
  Assembled server-side through `runner/preamble.js`, the single owner of the
  contract text; `system_prompt` is the dispatch default (`fast_track`,
  PR-submitting) and `variants` carries each conditional shape with the
  condition that selects it.

## Workspace session defaults and execution presets

The workspace-global execution layer lives in `bd kv workflow_session_defaults`
(key name, allowed keys, and the drop-and-warn rules are owned by dotfiles
`workflow.yaml workspace_kv_defaults`; this repo is a consumer).

`impl_runtime` is `auto | claude | codex | agy`, where `auto` means the
controller picks the provider per delegated unit at run time and beads-ui
derives no provider from it — only an exact `impl_model` token names one.

`side_agent` is `claude | codex | agy`: the runtime the herdr side pane opens
as. Like `base_sync_accept_local_commits` it is kv-only — no Bead pin, no
preset, and no per-bead edit carries it, and a preset apply preserves it. The
repository settings tab writes it alone; absence (the `null` deletion) leaves
the consumer's own rule, a runtime other than the session's.

An agy workflow model (`impl_model`, `quick_fix_impl_model`) is stored as the
pair (family, effort): a written `gemini-4-<family>-<effort>` id is split into
`impl_model=<family>` and `impl_effort=<effort>` by `set-session-defaults`,
`update-impl-target`, and `impl-preset-create`/`impl-preset-update`, so a preset
apply writes the stored pair (agy-runtime §3.3). Only the four families
`neon|carbon|argon|hydrogen` split; a different explicit effort is
`agy_effort_conflict`, an agy id under a runtime other than `agy`/`auto` is
`provider_model_mismatch`, and a missing runtime becomes `agy`. Readers merge
the pair back into the id for display. The review model keys also take `neon`.

- Settings clients can request `with_revision: true` with an explicit `root_dir`
  on `get-session-defaults` and `get-workspace-accounts`. The reply additionally
  includes the resolved `root_dir` and an opaque string `revision` for that
  repository and settings layer. Corresponding confirmed monitor rows use
  `session_defaults_revision` and `workspace_accounts_revision`.
  `set-session-defaults` and `set-workspace-accounts` accept this value as
  `expected_revision` and return the new revision. A mismatch returns
  `revision_conflict` before the write. `apply-impl-preset-global` uses
  `expected_session_revision` and returns `session_revision` alongside the
  independent preset and queue revisions. Existing clients may omit these
  fields. The server serializes read, compare, merge and readback per repository
  and layer for writes through this server.
- On timeout or connection loss the client reads the target again. An optional
  `with_queue: true` on a versioned `get-session-defaults` returns
  `queue_settings` for checking a lost queue reply. This projection cannot
  replace the queue snapshot. Recovery never resends the mutation or restarts a
  run. Confirmed execution defaults apply to subsequent launches.
- `get-session-defaults` payload: `{ root_dir? }` — replies
  `{ values: Record<string,string|boolean>, warnings: string[], worker_url }`.
  Read is fail-quiet: an absent key or an out-of-vocabulary value yields an
  empty/partial layer plus warnings rather than an error. A value is a boolean
  only for a key the contract types `type: bool`.
- `set-session-defaults` payload: `{ values, root_dir? }` — STRICT: an unknown
  key or an illegal value is refused before bd is touched. `bd kv` has no CAS,
  so the write re-reads immediately beforehand, making it per-KEY
  last-write-wins, and confirms with a readback. Success has the same shape as
  GET; a resolver failure does not fail a successful kv write.
- Both replies omit `bdui_url` from `values`. A leftover kv entry is dropped
  from the reply with an `unknown_key:bdui_url` warning; writes containing that
  key are rejected. Saving another key preserves the leftover entry in kv.
  `worker_url` is
  `{ status: 'ok', effective_url: string|null, source: 'common'|'unset', common: { value: string|null, state: 'configured'|'unset'|'invalid'|'unavailable', revision: string|null }, warnings: unknown[] }`.
  A missing common document uses revision `missing`. Resolver warnings are
  separate from kv `warnings`. Failure is
  `{ status: 'unavailable', effective_url: null, source: null, error: { code: 'helper_unavailable' } }`.
  Resolution calls `worker-url resolve --root <root> --json` without stdin. An
  empty or warned kv value does not block resolution; a failed kv read still
  fails `get-session-defaults` with `kv_read_failed`. Legacy helper responses
  may include `workspace_override`, which is ignored; `source: 'workspace'` is
  treated as `helper_unavailable`.
- `set-worker-url-common` payload:
  `{ root_dir?, value: string|null, expected_revision: string }`. A canonical
  HTTP(S) origin sets the common default; only `null` deletes it (empty strings
  are `bad_request`). Root must be registered and revision non-empty. This
  writes neither kv nor queue. Success is
  `{ common_saved: true, common, worker_url }`, including when the follow-up
  resolver fails (`worker_url.error.code: 'helper_unavailable'`). CLI errors use
  the normal error envelope: `revision_conflict`, `invalid_input`,
  `common_invalid`, `common_unavailable`, or `helper_unavailable`. Clients keep
  the draft and its original revision on conflict and never retry automatically.
- An execution preset belongs to ONE profile, named by
  `applies_to: 'general'|'quick_fix'`. An absent or unknown value reads as
  `general`, so a preset file written before the split loads as a general one.
  `settings` is sparse and carries CANONICAL key names in either profile — a
  `quick_fix_` name never appears inside a preset:
  - `general`: 17 keys — the three orchestration keys plus the 14 per-Bead
    execution keys.
  - `quick_fix`: 8 keys — the three orchestration keys plus `impl_dispatch`,
    `impl_runtime`, `impl_model`, `impl_effort`, `impl_speed`. The nine review
    keys are not quick_fix preset keys.
- `impl-preset-create` payload:
  `{ expected_revision, name, settings, applies_to? }`; `impl-preset-update`
  adds `id` and takes NO `applies_to` — an update keeps the profile the store
  holds. `workflow_mode` is not a preset key in either profile. Both mutations
  validate enum membership and the runtime/model/effort triple against that
  profile's vocabulary: `general` allows `auto` for `impl_runtime`/`impl_model`,
  `quick_fix` takes `claude|codex|agy` and a bare catalog model token. A `fast`
  implementation speed requires a runner whose catalog exposes that speed tier.
  Refusal reasons name the canonical key, with no profile prefix.
- `subscribe-impl-presets` / `unsubscribe-impl-presets` payload: `{ id? }` —
  `id` is the client's own channel name and defaults to `impl:presets`. The
  subscription is SERVER-GLOBAL: it survives tab and workspace changes and is
  not scoped by `root_dir`. Subscribing replies `{ id }` and then immediately
  pushes one `impl-presets-snapshot`; unsubscribing replies
  `{ id, unsubscribed }`.
- `impl-presets-snapshot` payload:
  `{ type, id, revision, presets, chip_bindings, quick_fix_chip_bindings }` —
  total state, not a patch, pushed after every applied mutation as well as on
  subscribe. `revision` is the CAS value every mutation sends back as
  `expected_revision`. A preset carrying a key outside its own profile's
  vocabulary is omitted from `presets` entirely.
- `impl-preset-delete` payload: `{ expected_revision, id }`. Deleting a preset
  also nulls every `chip_bindings` and `quick_fix_chip_bindings` entry pointing
  at it, inside the SAME mutation, so no binding can outlive its target.
- `impl-preset-bind` payload:
  `{ expected_revision, chip, preset_id, applies_to? }` — `chip` is one of
  `complex`, `frontend`, `backend`; `preset_id` names a preset currently in the
  snapshot or is `null` to unbind. `applies_to` (`general` when absent, or
  `quick_fix`) picks the map written: `chip_bindings` or
  `quick_fix_chip_bindings`, two independent maps of the same shape. Bindings
  are server-global and live in the preset file under the same revision CAS. A
  `preset_id` whose preset has a different `applies_to` than the request is
  `preset_route_mismatch`. An unknown `chip` or an `applies_to` outside the
  vocabulary is `bad_request` and an unknown `preset_id` is
  `impl_preset_missing`. Success is
  `{ applied: true, conflict: false, revision, presets, chip_bindings, quick_fix_chip_bindings }`;
  a CAS failure is the same shape with `applied: false, conflict: true`. Both
  maps project a binding as `null` whenever its target is not in the snapshot's
  `presets`.
- `chip-preset-toggle` payload: `{ id, chip, expected_revision, root_dir? }`.
  The server reads the issue, picks the binding map by its profile
  (`metadata.route === 'quick_fix'` reads `quick_fix_chip_bindings`, every other
  route — a missing route included — reads `chip_bindings`), and decides:
  - no binding in that map → `chip_unbound`, nothing written;
  - `chip_preset_source === chip` AND `applied_exec_preset` equals that bound id
    → RESTORE;
  - otherwise → APPLY.

  A CAS failure answers
  `{ applied: false, conflict: true, revision, presets, chip_bindings, quick_fix_chip_bindings }`.
  An apply is exactly one `apply-impl-preset` write (the issue profile's pin
  keys — the general 17 or the quick_fix 8 — plus `applied_exec_preset`) with
  `chip_preset_source=<chip>` in the same argv, plus
  `chip_preset_restore=<json>` WHEN THAT KEY IS ABSENT — the JSON object of the
  pin keys the issue carried plus its `applied_exec_preset`. The last click
  wins, but the restore point is always the state before the FIRST click. A
  restore is one write that sets the stored keys, unsets every other pin key and
  `applied_exec_preset`, and unsets both chip keys; an absent or unparsable
  restore value unsets everything instead and adds `restore_fallback: true`.
  Success is
  `{ applied: 'applied'|'restored', conflict: false, revision, issue }` where
  `issue` is the post-write `bd show --json`; a CAS failure answers like
  `apply-impl-preset`. Transitions on the same `(root_dir, bead)` are serialized
  server-side, so two fast clicks resolve `applied` then `restored`.

- `apply-impl-preset` payload: `{ id, preset_id, expected_revision }`. The
  issue's observed `route` must match the preset's profile — a `route=quick_fix`
  issue takes a `quick_fix` preset, every other route (a missing route included)
  takes a `general` one. A mismatch is `preset_route_mismatch` and nothing is
  written; a client that lists only the issue's own profile never reaches it.
  The apply replaces the twelve profile pins. Spec and plan review settings stay
  unchanged. A preset value is set and a key the preset omits is unset. A model
  with no explicit runtime derives its runtime in either profile, and an
  explicit `impl_runtime` wins over the derived one. The same `bd update` also
  writes `applied_exec_preset=<preset id>` — one metadata key for either profile
  — the origin of those pins, and unsets
  `chip_preset_source`/`chip_preset_restore`: a person choosing a preset here
  ends any chip's ownership of those pins. `chip-preset-toggle` is the only
  other writer of `applied_exec_preset`. An incompatible projected pin is
  `impl_preset_incompatible` and no metadata is written.
- `apply-impl-preset-global` payload:
  `{ preset_id, expected_revision, expected_queue_revision, root_dir? }`. A
  `lane` field is `bad_request`. The preset's profile decides what one apply
  replaces:
  - `general` replaces seven session defaults and four controller queue keys.
  - `quick_fix` replaces eight session defaults and four controller queue keys
    with the route prefix.

  Older clients can still send a partial change with `assignment_patch`,
  `assignment_version: 1`, `applies_to`, and the expected queue and session
  revisions. Only the supplied controller and implementation axes change. No
  user preset is created or replaced. If a fixed quick fix model previously
  implied delegation, replacing that model with auto preserves delegation
  explicitly.

  A key the sparse preset omits is unset WITHIN its own profile; a key outside
  the profile never appears in the patch, so `workflow_mode`,
  `base_sync_accept_local_commits`, accounts and concurrency keep whatever the
  workspace holds. The queue records the applied preset in that profile's own
  field (`applied_exec_preset` or `applied_quick_fix_preset`) and does not touch
  the other's. The kv write and readback happen before the queue CAS and remain
  non-atomic. The response is
  `{ applied, conflict, revision, values, warnings, queue_applied, queue_conflict, queue }`.

  A new client sends a quick_fix apply only when the queue snapshot HAS the
  `quick_fix_orchestration_model` key — the key's presence, not its value, is
  the capability probe. Without it, the client does not send the combined apply
  request to an older server.

`root_dir` is optional on all three (UI-eey2 §9.5). Absent means the
connection's workspace; present means that validated registry workspace, and an
unregistered path is `bad_request`. For `apply-impl-preset-global` this is a
FIX, not only an extension: `root_dir` previously scoped the QUEUE write alone
while the kv read/write/readback stayed on the connection's workspace, so one
profile applied from another repo's panel split across two repos. All three now
address one repo, and a successful write invalidates that repo's monitor
`session_defaults` cache.

## Model visibility channel

Server-global list of catalog models the selectors hide (UI-ooc0 §3). It is a
display filter only: the catalog, stored settings, dispatch validation, and
pricing ignore it. State lives in `$XDG_STATE_HOME/bdui/model-visibility.json`.

- `subscribe-model-visibility` `{ id? }` → `ok { id }`, then an immediate
  `model-visibility-snapshot`. `unsubscribe-model-visibility` `{ id? }` →
  `ok { id, unsubscribed }`. Closing the connection drops its subscription.
- `model-visibility-snapshot` payload:
  `{ type, id, revision, disabled_models, runners }` where `runners` is
  `{ claude: [{ name, id }], codex: [...], agy: [...] }` in catalog order (`agy`
  lists the current account's agy model ids, empty while no list stands) and
  `disabled_models` lists only catalog names (unknown stored names are ignored
  on read). An agy id outside the default-visible five is hidden the first time
  the agy list shows it; a change of the agy list pushes a fresh snapshot to
  every subscriber.
- `model-visibility-set` `{ expected_revision, disabled_models }` replaces the
  whole list (duplicates are dropped). Success → `ok { snapshot }`, then the new
  snapshot is pushed to every subscriber. Rejections write nothing and carry the
  current snapshot in `error.details.snapshot`:
  - `conflict` — `expected_revision` is not the current revision.
  - `invalid_disabled_models` — not an array of non-empty strings.
  - `unknown_model` — a name the current catalog does not know.
  - `runner_all_disabled` — every model of one runner would be disabled.
  - `internal_error` — the file could not be written.

## Account switch policies

`subscribe-limit-policy-settings` and `unsubscribe-limit-policy-settings` take
`{ id }`. The `limit-policy-settings-snapshot` push carries
`{ id, revision, runners: { claude, codex, agy }, departures }`. Each runner has
`{ auto_switch, default_account, accounts, preempt_5h_pct, preempt_weekly_pct, candidate_order }`.
`default_account` is an account key or `null`. `accounts` is the ordered list of
allowed destinations. `departures` carries the read-only active-login return
records.

Each runner accepts three optional balance settings. `balance_enabled` is a
boolean and defaults to `false`. `balance_min_delta_pct` is an integer from 0 to
100 and defaults to 5 percentage points. `balance_cooldown_minutes` is an
integer from 0 to 1440 and defaults to 10 minutes. Balance decisions require
`auto_switch` and `balance_enabled`.

An optional `balance_status` object contains read-only entries keyed by runner.
Each entry has `last_selection` (`null` or `{ account, at }`, with `at` in Unix
milliseconds) and `decision` (`null` or
`{ reason, account, credit_mode, scope }`). `scope` is `login` or `launch`.
`account` is null when the current login was kept. Reasons are
`lower_weekly_usage`, `reuse`, `active_usage_unknown`, `active_not_allowed`,
`cooldown`, `small_delta`, `no_candidate`, `occupied`, `held`, `switch_failed`,
`isolation_unavailable`, `model_unknown`, and `off`. Status updates leave the
settings revision unchanged. Only an applied new selection updates
`last_selection`, which survives a server restart.

`limit-policy-settings-set` takes `{ expected_revision, runners }`, with a
partial entry for each runner being changed. A reply carries `ok` and the
current `snapshot`. A rejected write also carries `code` (`conflict` or
`invalid_value`) and `message`. A write uses one revision for all runner
patches.

Worker and monitor queue snapshots carry `provider_limit_policy` for Claude and
Codex. Each entry has
`{ mode, accounts, preempt_5h_pct, preempt_weekly_pct, candidate_order }`, where
`mode` is `wait` or `switch`. `worker-provider-limit-policy-set` takes
`{ root_dir?, runner, patch, expected_revision }`. The patch carries only the
fields being written. Bulk account edits issue the same request separately for
each repository and runner, using the repository's current queue revision and
sending each threshold and order only if the user edited it. Omitted fields keep
their current values.

Each threshold is `null` (off) or an integer from 1 to 99 inclusive.
`candidate_order` is `listed` (default) or `weekly` (lowest reported weekly
usage first). Unreported weekly usage ranks after measured usage. Ties and
all-unreported candidates use the allow-list order. An old stored `preempt_pct`
supplies both thresholds on read. Legacy writes of `preempt_pct` update both
periods, with any explicit period field taking precedence. Replies use the
period-specific fields.

## Controller grade table

This server-wide table is independent of workspace profile and preset edits. It
only affects automatic controller decisions for future runs. The server stores
`{version:1, revision, rows}` under
`$XDG_STATE_HOME/bdui/controller-grade-table.json`. A missing file starts at
revision 0 with null rows. Null rows select the installed defaults. A reset
still advances the revision. An unreadable document is preserved.

- `controller-grade-table-get` takes no arguments and replies with
  `{snapshot:{version,revision,rows,capabilities,error}}`. The optional selector
  extension must match the pinned
  `generated/contracts/controller-grade-table.json`. Capabilities include its
  fingerprint, defaults, tiers, effort choices, runtime mappings, direct-only
  models and exceptions. A missing extension (`unsupported`), unavailable
  selector (`selector_unavailable`) or damaged document (`read_failed`, null
  revision) disables table writes. The base selector can still choose from
  installed defaults when the extension or document is unavailable. Selector
  outages retain the existing local fallback.
- `controller-grade-table-set` requires exactly
  `{version:1,expected_revision,contract_digest,rows}`. The revision and
  capabilities fingerprint must match the last read. Each of `simple`,
  `moderate`, `complex` and `expert` requires one `{model,effort}` entry.
  Allowed values come from `capabilities.models` and `capabilities.efforts`.
  Pass `rows:null` to reset. Read-only clients cannot submit edits. The server
  checks the request with a non-reserving selector lookup before atomically
  replacing the document. Writes and controller finalizations are ordered within
  this server. A conflict returns `error.code=conflict` with
  `error.details.snapshot`. Invalid input and persistence failures leave the
  previous revision intact.
- Success replies with `{snapshot}` and pushes the snapshot itself as
  `controller-grade-table-snapshot` to every connected client. Reconnects and
  lost acknowledgements read the current state again. A matching next revision,
  fingerprint and complete rows confirm the result without replaying a write.
  Preview identity includes the contract, rows and revision even after reset.
  Previously launched attempts keep their recorded selection and evidence.

## Auto pool channel

These settings apply across repositories (UI-1800). Model selection and
reasoning effort each use the setting only when that axis is `auto`. An explicit
model can still use automatic effort. Presets and general research keep their
own rules.

The server stores `{ revision, runtimes }` in
`$XDG_STATE_HOME/bdui/auto-pool.json`. A missing or corrupt document reads as
revision 0 with empty `runtimes`. Reads preserve stored names and formats.
`GET /api/auto-pool` returns
`{ "ok": true, "schema": 2, "revision": N, "runtimes": { … } }` without filling
defaults. It remains read-only, bound to the tailnet, with no token, no CORS and
`Cache-Control: no-store`.

Each runtime (`claude`, `codex`, `agy`) may be omitted to follow its shipped
defaults. A supplied runtime has `effort: { min, max }` and exactly one of

- `tiers: { standard, deep, expert }` with an allowed model at every tier.
  Several tiers may use the same model. The `extract` tier is research-only.
- `models: []` to exclude automatic implementation selection, `models: [a]` for
  a single model, or the legacy `models: [a, b]` with distinct names. The latter
  assigns `a` to standard and `b` to deep and expert.

`subscribe-auto-pool` takes `{ schema: 2, id? }` and replies `ok { id }`
followed by an immediate `auto-pool-snapshot`. Each subscription receives
updates on save and when the Codex catalog changes. `unsubscribe-auto-pool`
takes `{ id? }` and returns `ok { id, unsubscribed }`. Closing the connection
also removes the subscription.

A snapshot carries `{ type, id, schema: 2, revision, runtimes, choices }`. Each
entry in `choices` carries the pinned delegation table's four `roles`, whether
the tool itself can be picked automatically (`auto_runtime`), the effective
implementation `defaults` after explicit-only substitutions, eligible `models`,
and ordered `efforts` up to `auto_effort_ceiling`. Codex also includes catalog
pins in `models` and all catalog names in `catalog_models` (otherwise `null`).
The client hides disabled options while retaining stored selections. A stored
entry rejected by current rules carries its reason in the matching choice's
`invalid_setting`. When the projection cannot be verified or lacks the required
tier data, `choices` is empty and editing is disabled.

`auto-pool-set` takes `{ schema: 2, expected_revision, runtimes }`. The server
atomically replaces the document on a matching revision, replies
`ok { snapshot }`, then publishes the new snapshot. The client carries over
unchanged entries in their original format. After a conflict it keeps the edited
rows for review and waits for an explicit save against the returned revision.

Both subscribe and set reject missing or incompatible schema markers with
`auto_pool_reload_required`, a refresh prompt and no snapshot. Other write
errors include `error.details.snapshot` and, for validation failures, the
affected `error.details.runtime` when known. Failed writes leave the previous
document intact.

- `conflict` indicates a stale revision.
- `auto_pool_unavailable` indicates missing or incompatible delegation data.
- `invalid_auto_pool` indicates an unsupported runtime or invalid shape,
  including mixed formats, misplaced tiers or invalid legacy list lengths.
- `unknown_model` indicates an unregistered or explicit-only family. Codex
  accepts registered aliases and numeric `<family>-<version>` pins even when
  missing from the current account. Execution resolves the pin.
- `invalid_effort_range` indicates an unlisted bound, a reversed range or a
  bound above the automatic ceiling.
- `internal_error` indicates a persistence failure.

## Timing settings channel

Server-global wait, observation, retry, and refresh durations (UI-ny0h §3). One
value per key applies to the whole server; there are no per-repository values.
State lives in `$XDG_STATE_HOME/bdui/timing-settings.json` as
`{ revision, overrides }` and `overrides` holds only the keys a person changed,
so a code default that moves later still reaches every unchanged key. All values
are integer seconds; the field `unit` (`seconds` or `minutes`) only drives
display, and a `minutes` key must be a multiple of 60.

`cpu_start_wait_seconds` limits automatic implementation starts deferred for CPU
load (0–7200 seconds, default 1200, displayed in minutes, zero disables the
wait). A waiting row's `cpu_wait` admission carries the first deferral in `at`
(epoch milliseconds). Clients derive the deadline from that timestamp and the
current setting when the projection omits `deadline_at`. The deadline releases
only the CPU wait. The existing start-now action bypasses it.

- `subscribe-timing-settings` `{ id? }` → `ok { id }`, then an immediate
  `timing-settings-snapshot`. `unsubscribe-timing-settings` `{ id? }` →
  `ok { id, unsubscribed }`. Closing the connection drops its subscription.
- `timing-settings-snapshot` payload:
  `{ type, id, revision, values, overrides, fields }`. `values` is the effective
  value per key (override over default), `overrides` is the changed keys only,
  and `fields` is the server table per key:
  `{ default, min, max, unit, rungs?, off_value? }`. `rungs` is present for a
  ladder key (its value is an integer array of that length that never decreases)
  and `off_value` only for a key with an off value (a value equal to it skips
  the `min`/`max` check and reads as off). The server table owns the ranges;
  clients do not copy them.
- `timing-settings-set` `{ expected_revision, values }` where `values` maps a
  key to an integer, an integer array (ladder), or `null` (clear that override).
  The whole request is validated first; one bad key writes nothing. The reply is
  `ok { ok, code?, key?, message?, snapshot }`:
  - success: `ok: true` and the new `snapshot`, then the new snapshot is pushed
    to every subscriber.
  - `ok: false, code: 'conflict'` — `expected_revision` is not the current
    revision; `snapshot` is the latest.
  - `ok: false, code: 'invalid_value'` — a key is unknown, out of range, not a
    minute multiple, a ladder of the wrong length, or a shrinking ladder; `key`
    names it and `message` says why.
  - an `internal_error` error reply — the file could not be written.
- Consumers read the effective value at the moment they compute a time. An
  already recorded retry `next_at`, provider `next_probe_at`, external-wait
  `next_observation_at`, or merge-queue deadline is never rewritten. Periodic
  pollers (PR polling, list refresh, monitor refresh) re-arm at once; a list
  refresh value of 0 turns it off.

## External-wait settings channel

Server-global defaults of the external-wait surface (UI-qbgj §3.6). Today the
one key is `takeover_ratio_percent` (default 80, integer 10–100): the
`▶ 바로 실행` confirm dialog pre-fills
`floor((host.cpus − host.load1) × ratio / 100)` CPUs and
`floor(host.mem_available_mb / 1024 × ratio / 100)` G. It lives apart from the
timing channel because that table stores only integer seconds. State lives in
`$XDG_STATE_HOME/bdui/external-wait-settings.json` as `{ revision, overrides }`;
reads are fail-quiet (a bad file or key falls back to the default).

- `subscribe-external-wait-settings` `{ id? }` → `ok { id }`, then an immediate
  `external-wait-settings-snapshot`. `unsubscribe-external-wait-settings`
  `{ id? }` → `ok { id, unsubscribed }`. Closing the connection drops its
  subscription.
- `external-wait-settings-snapshot` payload:
  `{ type, id, revision, values, overrides, fields }` with
  `fields[key] = { default, min, max, unit: 'percent' }`.
- `external-wait-settings-set` `{ expected_revision, values }` where `values`
  maps a key to an integer or `null` (clear that override). Same reply shape and
  codes as `timing-settings-set`: `ok: true` with the new `snapshot` (then
  pushed to every subscriber), `ok: false, code: 'conflict'`,
  `ok: false, code: 'invalid_value', key, message`, or an `internal_error` error
  reply.

## ADR channel (UI-8uz7 §6)

`subscribe-adr` / `unsubscribe-adr` (reply `ok` with `{ id }`) open and close a
SERVER-GLOBAL observation channel: like `subscribe-monitor-pipeline` it is not
scoped to the connection's workspace, and it survives `set-workspace`. The
server pushes `adr-snapshot` with `{ id, workspaces: AdrWorkspaceView[] }`,
where `workspaces` is EVERY visible workspace in the same order the monitor
uses. There are no partial patches — the client replaces its render.

```
AdrWorkspaceView = {
  root_dir, name,                      // name = basename(root_dir)
  name_duplicate: boolean,             // a repo of this name came first
  computing: boolean, computed_at: number | null,
  env_errors: { index: string|null, citations: string|null, candidates: string|null },
  adr_dir_missing: boolean,
  current: AdrRecord[], history: AdrRecord[],
  frontmatter_errors: { file, error }[],
  index_drift: { ok: boolean, detail: string | null } | null,
  citations_stale: CheckerError[],
  candidates: { spec, ok, errors: CheckerError[] }[],
  cross_citations: { file, line, repo, adr, target: { root_dir, status } | null }[]
}
CheckerError = { kind, file, line: number|null, adr: number|string|null, detail }
```

- `env_errors` is PER CHECKER: a failed checker empties only its own result
  (`index_drift: null`, `citations_stale: []`, `candidates: []`) and the table,
  the other checkers' results, and `cross_citations` still ship. A spec's own
  `usage` error is local to that spec's `candidates` row, not an `env_errors`.
- `cross_citations[].target` is joined by the SERVER: the `ADR <repo>/NNNN`
  citation resolves against the visible workspace whose `name` is `repo`, in its
  `current ∪ history`. Unknown repo or unknown number is `null`. On a duplicate
  basename the FIRST workspace is the target and every later one carries
  `name_duplicate: true`.
- Refresh is file-driven, never bd-driven: `fs.watch` on `docs/adr/`,
  `AGENTS.md`, `CLAUDE.md`, `docs/agents/` and `docs/superpowers/specs/` plus a
  fingerprint (`path\0mtimeMs\0size`) comparison, so an unchanged fingerprint
  recomputes nothing. A spawn-free poll every 30 s is the safety net for missed
  events. A workspace still holding an `env_errors` entry is `retry_pending` and
  recomputes once on the next poll even when the fingerprint is unchanged, so a
  transient checker failure cannot become permanent.
- The channel pushes ALL workspaces whenever ONE finishes, because a repo's
  fresh ADR list changes what other repos' `cross_citations[].target` say (join
  only, no recompute on the other side).
- The FIRST subscriber arms one watch per visible workspace, starts a full
  computation each, and is pushed `computing: true` rows immediately.
  `set-workspace-visibility` arms newly visible repos, drops hidden ones, and
  pushes. The LAST unsubscribe (or socket close) drops every watch, timer, and
  cached snapshot.
- On reconnect the client re-sends `subscribe-adr`. If another subscriber kept
  the cache alive it receives the last snapshot immediately; if the cache was
  dropped it receives `computing: true` rows first and the results as they land.
- This channel WRITES nothing — not bd, not files, not kv.

## Issue search (UI-f2sy §6.3)

- `search-issues` payload: `{ query, scope }` where `scope` is `workspace` (this
  connection's repository) or `visible` (every repository the monitor shows).
  Replies `{ results, partial }`; a missing `query` or an unknown `scope` is
  `bad_request`. This request/response pair never subscribes or pushes.
- The scan reads only each repository's LAST workspace snapshot
  (`bd list --all`, so closed issues are included) and starts no bd process. A
  repository with no snapshot yet is skipped and `partial` is `true`, so an
  empty `results` means nothing among the repositories read, not nothing at all.
- Match is a case-insensitive substring of the id or the title, whatever the
  status. Order: exact id, then ids that start with the query, then the rest;
  each group newest `updated_at` first. At most 20 rows.
- One `results[]` row is `{ id, status, title, root_dir, workspace_name }` —
  `root_dir` is the owning repository (the Monitor switches to it before opening
  the detail) and `workspace_name` its directory name for the repo badge.
- A legacy server answers `unknown_type`; the client treats that as a failed
  search.

## Execution settings comparison channel

Spec:
`docs/superpowers/specs/2026-12-03-compare-task-unit-impl-model-view-design.md`,
`docs/superpowers/specs/2026-12-13-compare-direct-session-integration-design.md`,
`docs/superpowers/specs/2026-12-13-compare-first-review-evidence-design.md`.

- `get-compare` → `compare-snapshot` is a request/response pair, with no push.
  Payload:
  `{ range?, since?, until?, root_dirs?, routes?, group_by?, orchestrators?, reviewers?, orchestrator_versions?, implementation_versions?, problem_criteria? }`.
  Response:
  `{ summary, groups, pairs, tasks, filter_options, workspaces, warnings, criteria }`.
- Both matrix and ranking use the same `impl_model` response. `pairs[]` only
  contains confirmed single pairs. Each carries `orchestrator`,
  `implementation`, `direct`, `effort_groups`, `version_groups` and the same
  task aggregates and keys as a group. Preset responses have an empty `pairs`
  list. Clients fall back to the group view when this field is absent. Partial
  or missing costs do not win.
- The optional version lists use full observed IDs from the matching
  `filter_options` lists, with the same semantics as reviewer picks. Each task
  and session has an `attribution` object with `status` (`confirmed`, `mixed`,
  `unconfirmed`, `no_execution`, `before_implementation` or
  `verification_only`), `reason`, `sources`, `scope` (`session` or `task`),
  `direct`, `comparable`, `orchestrator`, `implementation`, `implementers`,
  `orchestrator_versions`, `implementation_versions`, `reviewers`, `roles` and
  `effort_pair`. Role details give observed `model`, `versions`, `effort` and
  `source` when available. Task-only evidence does not add sessions or change
  accounting. Missing roles can report `source_missing`, `read_failure`,
  `link_missing`, `insufficient_change` or `conflict`. Optional direct history
  failures appear as warnings prefixed with `direct_`.
- The deploy check may request `historical_review_audit: true` with the fixed
  range and routes from the historical review evidence spec, all workspaces,
  default grouping and criteria, and no reviewer or orchestrator picks.
  `historical_review_audit` in the response reports `preserved` and row checks
  keyed by a digest of the workspace and Bead ID. Both projections use the same
  prepared comparison input.
- `group_by`: `impl_model` (default) or `preset`. Every other value, the old
  `setting`, `orchestration`, `impl_actor` and `reviewer` included, reads as
  `impl_model`. The client selects general work with
  `routes: ['spec_backed', 'full_plan']` or quick fixes with `['quick_fix']`;
  tasks without a route belong to neither.
- `orchestrators` / `reviewers` are lists of names taken from `filter_options`;
  non-string entries are dropped and duplicates collapse. An empty or absent
  list means every name. They narrow tasks before grouping.
- `range` uses `COMPARE_RANGE_OPTIONS` (default `30d`); unknown values mean all
  history. Custom ranges use inclusive epoch-ms `since` and exclusive `until`.
  Missing/non-finite bounds are unrestricted. The client sends local midnight
  after the chosen end date as `until`. Preset ranges ignore explicit bounds.
  `root_dirs` restricts absolute registry paths; legacy `issue_types` is
  ignored.
- One task is one Bead, keyed `(root_dir, bead_id)`, folding terminal Worker
  implementation attempts and completed implementation intervals of interactive
  sessions. Review-only conversations do not count as sessions. Worker evidence
  takes precedence when it covers the same execution. Comparison requests wait
  for the selected repositories' shared snapshots. The
  `workspace_snapshot_incomplete` warning accompanies results from available
  snapshots and Worker history when a selected snapshot cannot refresh. Filter
  order: repository → fold → period on the task's last session finish → work
  type. A task inside the period keeps every session, including ones that
  finished before the period; observation preparation selects tasks the same way
  and then prepares all of their sessions. A task with no confirmed finish time
  appears only without date bounds. Transcript bodies, source file paths,
  provider conversation IDs and tool arguments stay on the server.
- `tasks[]` rows carry `key`, `bead_id`, `root_dir`, `workspace_name`, `title`,
  `issue_type`, `route`, `started_at`, `finished_at`, `session_count`,
  `outcome`, `verify`, `review`, `duration_ms`, `usage`, `orchestrator`,
  `impl_model`, `model_pair`, `effort_combo`, `reviewer`, `first_review`,
  `preset`, `observed`, `problems` and `sessions[]`:
  - `route` is the current Bead route, else the latest session's. `outcome` is
    the last successful session's, else the latest session's (`outcome.kind` is
    `landed|failed|aborted|parked|superseded|waiting|unknown|in_flight`).
    `duration_ms` sums known nonoverlapping session intervals. It is null when
    no duration is known or an unmeasured direct interval prevents a task total.
    `usage` passes every session to `sumAttemptUsage` at once, so resumed
    segments count once; it is `partial` when any session is partial or has no
    usage.
  - `orchestrator` is the one session model, `여러 오케스트레이터`, or
    `관측 기록 없음`. `impl_model` applies the leaf naming rule over every
    session's implementation legs (one model,
    `claude auto|codex auto|모든 런타임 auto`, `관측 기록 없음` when unobserved
    or when any session has a `delegated` or `mixed` `impl_actor` and there are
    no implementation legs, `직접 구현` for other observed tasks without legs).
    `model_pair` is `<orchestrator> → <impl_model>` or
    `<orchestrator> 직접 구현`; `effort_combo` is the existing task field for
    one `orchestrator → leaf` effort pair (or the orchestrator effort alone
    without a leaf), or `여러 강도` when either role has multiple recorded
    efforts. Missing efforts in this field are written as `미기록`.
  - `reviewer`, first match wins: the review legs of every session (one
    `model · effort`, else `여러 리뷰어`); the `impl_review_first` reviewer
    token (`self` → `자체 리뷰`); an independent `impl_review` receipt token
    (`REVIEW_STEP_MODELS` minus `self`/`skip`); `리뷰어 미확인` with review
    stats alone; `리뷰 기록 없음`. A workspace's historical evidence can replace
    `리뷰어 미확인` when the task includes the recorded Worker attempts and its
    latest stats and full receipt match. Such tasks carry
    `reviewer_source: 'historical_evidence'`. This changes reviewer names,
    distributions and filters while preserving the first-review and quality
    inputs.
  - `first_review: { verdict: 'pass'|'revise'|'unknown', source: 'record'|'inferred', reviewer, blocking, minor, coverage: { met, partial, missing }|null }|null`.
    A well-formed `impl_review_first` is the record; a malformed one is absent.
    Without it the verdict is inferred from `impl_review_stats` and the receipt
    (round ≥ 2 → revise; round 1 with an independent receipt → pass; round 1
    `REVISE` without a receipt → revise; other stats → unknown; no stats →
    null), and inferred values carry no counts.
  - `preset` is the first recorded `exec_preset`
    (`{ id, name, basis: 'recorded', deviated_keys }`, deleted presets named
    `<name>(삭제됨)`), never inferred.
  - `problems`: retry, human and pin hold when any session does; duration and
    cost compare the task totals against task baselines.
  - `sessions[]` keep the former session row shape (identity, status, cause,
    timestamps, usage, `executed`, `composition`, `preset`, own problem
    evidence). `version_composition` shows observed model IDs for the session's
    identified roles and marks missing version evidence. The raw records,
    provider session IDs and transcript paths stay on the server. Implementation
    attribution uses the attempt's successful receipt check or the matching
    writer readback within the execution interval. Direct sessions require a
    claim and a session-linked readback. A receipt already present at dispatch
    does not establish a new execution. A linked paused attempt contributes once
    to the task. A delegated receipt supplies the model and effort without a
    child log. Each entry needs a full 40-digit hexadecimal commit ID. Unit
    lists must agree with the recorded plan when present. A writer readback for
    multiple units requires that plan. A main receipt identifies direct work and
    needs an observed model for attribution. Aliases alone supply no version.
    Session evidence can identify work without a receipt. Conflicting evidence
    for the same role leaves attribution unconfirmed. Distinct implementations
    contribute to mixed attribution.
- Groups: under `impl_model` the key is `impl_model:<model_pair>`, using model
  families. The optional `version_groups` partitions the family's tasks into
  observed model-ID pairs, direct implementation by observed model ID, `혼합`
  when any role has multiple observed versions, or `버전 근거 부족` when a
  required version remains unknown. Even a single version group is present. Its
  `children` partition tasks by orchestrator effort, and `version_reviewers`
  lists observed reviewer model IDs and efforts, falling back to their recorded
  labels. Mixed and missing groups are ineligible for best markers. Each
  partition has the same task keys, additive counts and numeric samples as its
  parent, with no task appearing in two siblings. Family `children` preserve the
  effort breakdown for older clients and the view falls back to them when
  `version_groups` is absent. The effort label is the one recorded effort across
  the task's executions, `여러 강도` for multiple distinct efforts, or `미기록`
  without one. Under `preset` the key is `preset:<id>` (`preset:` named
  `프리셋 기록 없음` for tasks without a record). Children are named by
  `model_pair` and exist only when the group has at least two distinct model
  pairs. Where children exist, each task sits in exactly one child. Groups and
  children carry `key`, `name`, `children`, `best`, `small_sample`, `eligible`,
  `task_keys` and the task aggregates: `n`, `session_count`, `landed`, `judged`,
  `in_flight`, `landing_rate`, `problem_count`, `problem_rate`, `problems`,
  `duration_ms`, `cost_usd`, `tokens`, `first_finished_at`, `last_finished_at`,
  `unobserved_count`, `reviewers: [{ name, count }]`,
  `first_review: { sample, passed, rate, inferred, unknown, findings_sample, blocking_mean, reviewers }`
  and
  `coverage: { sample, reviewers, met, partial, missing, rate, partial_mean, missing_mean }`.
  The first-review sample counts pass and revise verdicts, inferred ones
  included; `unknown` stays out. Findings and coverage count only tasks with a
  recorded `impl_review_first`. Each `reviewers` there lists the sorted distinct
  `impl_review_first` reviewers of that column's recorded sample, so the
  findings warn only when the pair actually compared on a column differ.
- Numeric aggregates contain `{ mean, median, sample, total }`; absent values
  are excluded and empty samples have null mean/median. Cost also has
  `partial_count`. Landing is landed/judged, null without judged rows. Problem
  rate is null when every criterion is off.
- Groups are the comparison units in both views. Eligible groups have n ≥ 5 and
  are not named `프리셋 기록 없음` or contain `관측 기록 없음` /
  `여러 오케스트레이터`.
  `best: ('landing'|'problem'|'duration'|'cost'|'first_review'|'coverage')[]`
  marks unique optima among at least two eligible groups; landing needs judged ≥
  3, first review a sample ≥ 5 with no inferred verdict, coverage a sample ≥ 5.
  Ties earn nothing. n < 5 sets `small_sample`. Default ordering is descending n
  with small samples last.
- `summary` aggregates all returned tasks and adds
  `work_type_counts: { general, quick_fix }`, counted under the other active
  filters before applying `routes`.
  `filter_options: { orchestrators, reviewers }` lists `[{ name, count }]`
  counted after repository, period and work type only, so a pick never changes
  them. `criteria: { effective, is_default, baselines }` normalizes
  partial/malformed criteria to defaults. Baselines are
  `{ duration_ms: { median, sample, active }, cost_usd: { median, sample, active, partial_count } }`,
  computed from the tasks of the selected work type and active at five
  value-bearing tasks.
- Unreadable preset storage gives `warnings: ['preset_store_unreadable']`;
  missing catalog, kv or transcript evidence fails quiet with unknown values.
  Projection errors retain the existing error envelope and refresh flow.

## agy usage and accounts (agy-runtime §3.4/§3.5)

HTTP routes beside `/api/claude-usage` and `/api/codex-usage`; tailnet binding,
no token. `GET /api/agy-usage` answers with `Cache-Control: no-store`.

| Route                          | Request                     | Answer                                                                                    |
| ------------------------------ | --------------------------- | ----------------------------------------------------------------------------------------- |
| `GET /api/agy-usage`           | —                           | `{ available, provider:'agy', windows, fetchedAt, ageSeconds, capabilities, accounts[] }` |
| `POST /api/agy-account/switch` | `{ number }`                | `agy-auth switch --json` result, or `{ ok:false, error }`                                 |
| `POST /api/agy-account/remove` | `{ number, key, confirm? }` | `agy-auth remove --json` result, or `{ ok:false, error }`                                 |

- `windows` are `5h` and `7d` per bucket: the Gemini bucket unprefixed, the
  Claude·GPT bucket as `Claude·GPT 5h`/`Claude·GPT 7d`. `pct` is the used share
  (100 − remaining). The active account's windows come from the agy `/usage`
  read; every other slot's are the last values `agy-auth list` kept, with
  `fetchedAt` the time it kept them. The answer is cached 180 seconds.
- `accounts[].number` is the slot's position in `agy-auth list --json` (1-based)
  and `key`/`alias` the slot name. With no active slot the live login is a row
  `{ key:'active', email:'현재 로그인' }`.
- A failed usage read answers `{ available:false }`, with `capabilities` and
  `accounts[]` when the slot list still read, so the card keeps [재로그인].
- `capabilities: { save, switch, remove }` is `agy-auth list`'s; all false when
  the list fails. The usage card hides add, switch and remove for a false
  capability and the scheduler does not auto-switch while `switch` is false.
  Claude and Codex answers carry no `capabilities`; the card offers every action
  for them.
- Switch errors: `invalid_number` (400), `account_list_unavailable`,
  `not_supported`, `account_not_found`. Remove adds `invalid_key` (400),
  `account_changed`, `account_active`, and `confirm_required`
  (`refs: [], unchecked_repos: 0`). `busy` is 409.
- `busy`: another agy credential change runs, an agy Worker run is live, or an
  agy conversation window (a live tmux pane with `@agent_runtime agy`) is open.
  While a change runs the scheduler launches no agy run (reason
  `agy_credential_change`); a change that begins after the dispatch gates is
  caught just before the spawn (`spawn_failed:agy_credential_change`, attempt
  `retry_wait`). After a successful change the agy model list and the usage
  cache are dropped.

The account login routes (`POST /api/account-login`, status, code, cancel) take
`provider: 'agy'`:

- The window runs `agy-auth exec-locked --` (the agy launcher under the agy
  lock). The workspace trust screen is answered with Enter; the sign-in link
  shows as `url` with `needs_code: true`, and the pasted code goes through the
  code route. The code is never logged.
- Success is the signed-in header line `<email> (<plan>)` within 60 seconds of
  the code. Then, in order: the window's agy ends, an add runs
  `agy-auth save <name> --account <email>`, the credential change ends, the
  caches drop, and usage is read again. `<name>` is the account's existing slot,
  else the email's local part, numbered `-2`, `-3`… when another account holds
  it; an unreadable slot list saves nothing (`save_failed`). The result is
  `{ outcome:'added'|'updated', key:<email>, email, number }`.
- Start refusals: `busy` (409, nothing opened), `not_supported` (409, an add
  while `capabilities.save` is false). Session errors add `busy` (the window's
  `exec-locked` could not take the lock), `already_signed_in` (the header showed
  before any code), `login_incomplete` (no header in time; nothing saved), and
  `save_failed`.

## Removed (historical)

`list-issues`, `epic-status`, `list-ready`, `subscribe-updates` /
`issues-changed`, and `update-workflow-settings` were removed. Use the
subscription push protocol and `update-exec-settings` instead.

`bench-run-create` was removed with the experiment bench: sending it now replies
`unknown_type`. The `get-compare` reply no longer carries `runs`, `bench_rows`
or `rows[].is_bench`, and the request's `include_bench` is accepted and ignored
(never `bad_request`) so a tab opened before the removal keeps working.

`monitor-auto-toggle` (the master automation switch across every visible
workspace) was removed: no screen sent it any more, and sending it now replies
`unknown_type`. Per-workspace `worker-automation-toggle` and
`worker-merge-auto-toggle` are unchanged.

The `workspaces_state[]` row no longer carries `repo_health`. The repo deck was
its only consumer and no longer draws a health group, so the server stops
reading the workspace's `repo_health` kv key; dotfiles may keep writing it.

## Errors

Errors follow `{ code, message, details? }`. Common codes: `bad_request`
(malformed payload / unknown type), `not_found`, `bd_error`, `unknown_type`.

### Automatic review choices

The `execution_defaults.review_auto` flags `model`, `effort` and `selection`
advertise independent installed capabilities. The session review precheck also
returns `review_auto`. Only supported review axes offer literal `auto`. An
automatic reviewer chooses both provider and model. No review runtime key is
persisted. Existing general and quick fix preset replacement scopes and the
legacy partial `assignment_patch` validation are unchanged. The settings panes
send only preset and individual changes.

Optional `workflow.review_selections` contains current v1 selections matched
against authorship and review rounds. Each row carries the public selection, a
nullable verdict and a nullable observed reviewer. It grants no authority.
