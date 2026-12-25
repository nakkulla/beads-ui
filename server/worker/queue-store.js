/**
 * Worker queue store — persistence + revision-CAS concurrency guard.
 *
 * NO EXECUTION lives here (that is Phase 10). This module only owns durable
 * queue placement: which beads sit in the waiting `queue` / PR-wait lane / Done
 * lane, the `auto_advance` flag, the concurrency cap `slots`, and the
 * per-attempt record container (spec §5.2). Ordering mutations are guarded by an
 * integer `revision` CAS so a stale client's drag can never clobber a newer
 * ordering (spec §5.1).
 *
 * Persistence: one `queue.json` per workspace under
 * `$XDG_STATE_HOME/bdui/<slug>/` (see state-paths.js). Writes are atomic
 * (temp file + rename) so a crash mid-write never leaves a partial file.
 *
 * Restart safety: `load()` forces `auto_advance = false` regardless of the
 * persisted value. A saved ON becomes a restart candidate that survives later
 * queue writes. The shared server restores it after workspace recovery.
 *
 * @import { PlacementStrategy } from '../placement/wire.js'
 * @import { RequestEvidence, RequestOrigin, RequestedStep } from './request-origin.js'
 * @typedef {Object} SessionHandoff
 * @property {string} provider
 * @property {string} session_id
 * @property {string} route
 * @property {string} [session_ref]
 * @property {string} [cwd]
 * @property {string} [title]
 * @property {string[]} [labels]
 * @property {number} created_at
 * @property {string[]} steps
 * @property {import('./worktree.js').SessionWorktreePlan} worktree_plan
 * @typedef {Object} QueueEntry
 * @property {string} [handoff]
 * @property {RequestOrigin|null} [request_origin] - Evidence at the done transition.
 * @property {string} bead_id - The bead placed in this lane.
 * @property {number} added_at - Epoch ms the bead entered this lane.
 * @property {string} [shared_placement_id] - Opaque evidence of the CAS which created this seat.
 * @property {string} [cleanup_target_sha] - Containing deployment target observed during cleanup.
 * @property {string} [cleanup_head_sha] - PR head associated with that cleanup.
 * @property {string|null} [merge_sha] - Observed merge commit for this row.
 * @property {(string|null)[]} [other_merge_shas] - Additional evidence from duplicate done rows.
 * @property {string|null} [cleanup_cursor] - Next post-merge cleanup step.
 * @property {string|null} [head_ref] - Branch identity retained for deferred cleanup.
 * @property {string|null} [pr_url] - PR URL retained for deferred notification.
 * @property {string|null} [serial_lane_id] - Original serial lane retained
 * while this row waits for merge cleanup. Optional for legacy snapshots.
 * @property {boolean} [external] - Durable external origin: a promoted
 * externally-merged row keeps this after the registry overlay yields, so
 * failure-resume eligibility ([정리]) still classifies it as external.
 */
/**
 * @typedef {Object} SerialLane
 * @property {string} id - Fixed slot id (`s1`..`s5`); never user-named.
 * @property {QueueEntry[]} entries - Waiting members in execution order.
 */
/**
 * Per-attempt record container (spec §5.2). Phase 9 persists the shape; Phase 10
 * fills the runtime fields at dispatch time. Runtime fields default to null.
 *
 * @typedef {Object} Attempt
 * @property {string} [shared_placement_id]
 * @property {string|null} agy_slot_key
 * @property {string} [agy_account]
 * @property {boolean} [agy_isolated]
 * @property {string} [agy_review_launch_id] - Reserved review of a Codex continuation, on its child.
 * @property {true} [agy_review_launch_requested] - A child launch may already have reached its runtime.
 * @property {{ session_id: string, q: string, launch: string, text: string, at: number, ready?: {account: string, generation: number, runner?: 'agy'} }|null} leaf_limit_question
 * @property {boolean} leaf_limit_question_ready
 * @property {Record<string,any>} [worker_decision] - Original negotiated launch and last stage disposition.
 * @property {true} [verify_repair] - A finite repair judged by its PR and Worker verification.
 * @property {string} attempt_id - Stable id for this launch attempt.
 * @property {true} [attempt_failure_resume_pending] - Snapshot projection of a live failure resume reservation.
 * @property {string|null} [dispatch_route] - Bead route when this implementation was dispatched.
 * @property {string} bead_id - Bead this attempt runs.
 * @property {string|null} base_oid - Git base OID snapshotted at dispatch.
 * @property {string|null} head_oid - Git head OID at dispatch.
 * @property {string} [stop_head_oid] - The Bead branch tip read when this
 * attempt stopped on a provider hold or a live account preempt (UI-87gn §3.1).
 * Against `head_oid` it is the attempt's progress evidence; absent when the
 * read failed and on every stop recorded before the field existed.
 * @property {number} [provider_leaf_checked_at] - When the one-shot sweep
 * judged this provider recovery wait against its persisted log (UI-gggh
 * §3.4). Legacy markers predate agy review evidence.
 * @property {true} [provider_agy_review_checked] - A legacy wait was also
 * checked for an agy review result.
 * @property {number|null} started_at - Epoch ms the session started.
 * @property {number|null} pid - OS process id of the runner.
 * @property {{ pid: number, pgid: number, started_at: number }|null} process_identity -
 * Verified detached process-group identity used for restart-safe control.
 * @property {{ kind: 'pause', phase: 'requested'|'signaled'|'terminated'|'done'|'failed', requested_at: number, last_error: string|null, intent?: AccountPreemptIntent|WithdrawIntent }|null} control -
 * Durable pause intent and monotonic recovery phase.
 * @property {string|null} runner - Runner adapter (claude/codex/ccx).
 * @property {string|null} session_id - Runner session identifier (claude
 * `session_id` / codex `thread_id`) captured from the stream's first event for
 * `--resume`/transcript tracking; null until the runner emits it (spec §2).
 * @property {string|null} model - Model snapshot.
 * @property {string|null} effort - Effort snapshot.
 * @property {string|null} observed_effort - Effort observed after launch from
 * the runner's own session file (Claude project JSONL / Codex rollout). Null
 * for legacy attempts and runners without an observer.
 * @property {string|null} speed - Orchestration service tier snapshot.
 * @property {string|null} claude_account - Claude account email applied to the
 * launch, or null when the runner did not apply a Claude pin.
 * @property {string|null} codex_account - Codex account key applied to the
 * launch, or null when no Codex pin was applied.
 * @property {{ claude: AccountSourceValue, codex: AccountSourceValue }|null} account_sources - Provenance of the applied account pins.
 * @property {string|null} account_switched_from - Account key replaced by an outage or preemptive switch.
 * @property {{ at: number, reason: 'no_candidate'|'no_row' }|null} live_preempt_last_skip - Latest live switch without a usable destination.
 * @property {{ reason: 'transcript_missing', session_id: string }|null} resume_fallback - One-shot fresh substitute marker.
 * @property {number|null} exit - Process exit code.
 * @property {unknown} verify_result - Worker independent-verification result.
 * @property {string|null} [pr_url] - Observed PR identity when preserved on this attempt.
 * @property {{ pinned?: string, observed?: string, landed?: boolean, via?: string, shas?: string[], pushed?: string[], artifact_pushed?: string[], inherited?: string[], skipped?: string, error?: string }|null} base_drift -
 * The POST-HOC base observation (UI-8mvc §3, rebuilt UI-1xcd §4), written at
 * every termination path: the pinned `base_oid`, the remote tip re-resolved
 * after the session ended, and — from the attempt's OWN pre-push record —
 * whether it pushed at its base and whether that push is on the base now.
 * `pushed` holds the base-destined oids the hook recorded (present as `[]` when
 * the record was readable and held none); `shas` narrows that to the ones
 * reachable from the observed tip, which is a violation's whole evidence.
 * `artifact_pushed` holds the base-destined oids the hook let through under its
 * docs-only exemption (UI-7ufi §2.4): published on purpose, so never landing
 * candidates and never evidence of a violation.
 * `skipped` records an attempt the invariant does not apply to (a disposition,
 * or an external-conflict dispatch with no pinned base) and `error` the
 * observation step that could not be completed — including `push_log_absent`,
 * the attempt dispatched before the record existed. A failed observation is
 * deliberately NOT a violation. Null on every attempt observed before the field
 * existed and on one whose base never moved: there is nothing to say.
 * `inherited` is retired (the reflog precedence stage it belonged to is gone)
 * and kept in the shape only so a legacy record round-trips.
 * @property {string|null} repo - Target repo root (the reconcile's observation
 * scope: a dead attempt's PR is looked for in THIS repo).
 * @property {string|null} status - Attempt lifecycle: pending/running/done/
 * failed/orphaned/paused/stopped/discarded/parked/retry_wait/superseded/waiting.
 * `parked` is a session that ended successfully while waiting on a user
 * decision (2026-08-28 worker-failure-tiers spec §3.1) — not a failure.
 * `waiting` distinguishes two non-failure endings by `cause`: a
 * `prerequisite_unmet` session returns as an ordinary candidate when `bd ready`
 * lists it again, while `base_moved` preserves its candidate for an explicit
 * same-session continuation.
 * `retry_wait` is an env failure whose backoff ladder still has a rung (§3.3),
 * and `superseded` is an earlier `retry_wait` record the retry replaced. `paused` is resumable; `stopped` is
 * legacy history; `discarded` is the unified archive-backed terminal action.
 * `pending` is a `review_session` registered by the `[리뷰 후 머지]` CAS write
 * whose session has not spawned yet (UI-d7fy §5.2); the four states that lane
 * ever holds are `pending`/`running`/`done`/`failed`.
 * @property {string|null} workflow_mode_prior - workflow_mode value snapshotted before launch (null=was unset).
 * @property {string|null} target_base - Merge target base at dispatch.
 * @property {number|null} finished_at - Epoch ms the attempt terminated.
 * @property {string|null} cause - Failure cause shown by the decision tile.
 * @property {string} [force_request] - The forced request that started this
 * attempt (worker-force-api §1). Written with the attempt itself, so the same
 * request sent again after a restart finds it and starts nothing.
 * @property {PrerequisiteRequest[]} [prerequisite_requests]
 * @property {'provider_outage'|'account_switch'|'provider_wait'|null} auto_resume_kind - Marks
 * how an attempt was continued after a provider hold: `provider_outage` is the
 * automatic reset resume the no-progress cap counts, `account_switch` is a
 * limit switch child and does not consume that cap. `provider_wait` continues
 * an unheld recovery wait and uses recovery's same-cause repeat count instead.
 * @property {string|null} resume_refused - Diagnostic from a refused continuation.
 * @property {boolean} [claude_refusal_notified] - A durable final Discord handoff receipt.
 * @property {boolean} [claude_refusal_wait_notified] - A durable ownership wait notice.
 * @property {string|null} auto_resume_refused - Why the recovery resume was
 * turned away (`worktree_missing` and the like). Kept on the attempt because
 * recovery deletes the target the receipt came from before the resume runs.
 * @property {AutoResumeRefusal|null} [auto_resume_refusal] - When the latest
 * recovery-resume refusal happened, how many came in a row, and when the
 * reconcile sweep tries again (2026-10-01 stall-reconcile D2). It sits BESIDE
 * `auto_resume_refused`, which keeps its meaning; absent on a record that was
 * never refused and on every refusal recorded before the field existed.
 * @property {AttemptWithdrawal|null} [withdrawn] - Set when a person took this
 * attempt off the Worker with ✕ (2026-10-01 stall-reconcile D7): the work is
 * kept, the attempt is settled `paused`, and no automatic continuation may
 * touch it again. Absent on every attempt nobody withdrew.
 * @property {{ reason?: string, command?: string|null, summary?: string|null, agy_review?: AgyReviewRecovery, claude_review?: ClaudeReview, [k: string]: unknown }|null} cause_detail -
 * What the fail-closed path actually caught, when the cause alone cannot say
 * it (UI-2o4z §2): the caught `reason` plus the simple command it matched
 * (`command` null for an interactive-question blocker). Every fail-closed path
 * that knows one records it — the `loud_fail_blocker` guard kill and, since
 * UI-ogf9, the `workflow_mode` stamp failures; other causes leave it null.
 * @property {number|null} dismissed_at - Epoch ms this failure became handled
 * through discard or an existing moot-settlement path. Legacy explicit stamps
 * also round-trip. Null alone does not resolve the failure; supersede and done
 * records are the other resolution evidence.
 * @property {boolean} halted_auto_advance - Whether this attempt performed the
 * durable true-to-false auto-advance transition. LEGACY: the failure tiers of
 * the 2026-08-28 spec never write it; it is what limits the "unhandled
 * failure" judgment to the records the old regime halted on (§4).
 * @property {{ cause: string, attempts: number, recorded_attempts?: number, max: number, next_at: number|null, origin_attempt_id: string|null, exhausted?: boolean, migrated?: 'unclassified_wait', base_moved_count?: number }|null} retry -
 * The env retry ladder this attempt sits on (spec §3.3/§6). `origin_attempt_id`
 * names the FIRST attempt of the lineage, so a bead's retries read as one
 * chain. Null on every attempt that is not part of a ladder.
 * @property {boolean} awaiting_user_present - Whether the bead carried an
 * `awaiting_user` key when this attempt parked (spec §3.1). It is the LEFT half
 * of the present→absent transition the bd-change subscription resumes on; an
 * attempt that never parked leaves it false.
 * @property {number|null} parked_resumed_at - Epoch ms this `parked` attempt
 * was resumed (auto or by the tile's 재시도). Written once, and its presence is
 * what makes the resume fire exactly once per attempt.
 * @property {{ input_tokens: number, output_tokens: number, cache_read_input_tokens: number, cache_creation_input_tokens: number, reasoning_output_tokens?: number, total_cost_usd?: number }|null} usage -
 * Token usage this attempt consumed (UI-raqh §1), persisted when the session
 * ends (success/failure/pause/stop) from the live tally in `usage-store.js`.
 * Null on an attempt whose runner reported none and on every record written
 * before the field existed — the display is fail-quiet, so a null simply
 * renders nothing. For a Claude attempt that resumed an earlier attempt's
 * session, `total_cost_usd` is this attempt's increment (UI-26du).
 * @property {number} [session_cost_usd] - The Claude session's cumulative
 * reported cost at this attempt's end, the baseline a later resume of the same
 * session subtracts. Absent on non-Claude attempts, on attempts that reported
 * no cost, and on records written before the field existed (whose
 * `usage.total_cost_usd` is that raw total).
 * @property {Array<{ provider?: string, role?: string, scope_id?: string, turn_id?: string, model?: string|null, usage: Record<string, number>, observed_from?: number|null, observed_through?: number|null, partial?: boolean, partial_reasons?: string[], cost_covered?: boolean }>} usage_segments -
 * Provider/model scopes retained when a cumulative conversation total spans
 * more than one priced model. Unknown residual scopes carry `partial: true`.
 * A model segment covered by a valid reported-cost segment in the same
 * terminal result group carries `cost_covered: true`: its tokens remain
 * visible, but it contributes no duplicate priced/unpriced/estimated leg.
 * @property {string|null} [requested_model_id] - Exact id passed to the runner. Null records argv without a model option.
 * @property {boolean} [process_started] - False when the launch did not start a runner.
 * @property {import('./runner/model-observation.js').ModelObservation[]} [model_observations] - Bounded turn and response evidence for this attempt.
 * @property {Record<string,any>} [role_evidence] - Versioned role evidence scoped to this execution.
 * @property {UsageLeg[]} usage_legs - Completed nested provider usage receipts
 * (Codex delegation units and Claude subagents alike). Legacy attempts
 * normalize this optional field to an empty list.
 * @property {DelegationSession[]} delegation_sessions - Validated delegated
 * session summaries, same two providers. Legacy attempts normalize this
 * optional field to an empty list.
 * @property {import('./codex-children/accumulate.js').CodexChildRow[]} codex_children - Normalized Codex NATIVE
 * subagent observations (UI-mn5u §6.2). A UI-owned observation record: it is
 * never workflow metadata, never an execution receipt, and never an input to a
 * gate. Verified direct `usage_segments` are displayed per child and included
 * once in this attempt's total. An attempt written before the field existed
 * normalizes to an empty list, which reads as "not observed", never as zero.
 * @property {string|null} done_kind - 무변경 종결의 종류 (`'refuted'`·
 * `'no_delta'`, quick_fix 착지가 씀); 그 밖의 값은 legacy 머지 축 기록.
 *
 * RETIRED merge-axis fields (worker-phase2 §2). New attempts never write them,
 * but attempt history is immutable (§9), so the shape is preserved so a legacy
 * `queue.json` round-trips through {@link makeAttempt} without losing a record
 * of what the old regime did:
 * @property {string|null} merge_sha - SERVER-observed merge SHA.
 * @property {string|null} merge_policy - Resolved merge policy at dispatch.
 * @property {string|null} drift_policy - Resolved drift policy at dispatch.
 * @property {string|null} demoted_reason - Why the merge policy was demoted.
 * @property {string|null} release_rejected - Last rejected merge-lock release.
 * @property {unknown} verify_cmd_result - Post-merge verify_cmd result.
 * @property {string[]|null} exec_stamped_keys - Exec-setting metadata keys
 * stamped onto the bead at dispatch (bead-absent keys filled from the
 * workspace-global default). Recorded durably BEFORE the first metadata write
 * so a restart's reconcile can revert them; null when nothing was stamped.
 * @property {string|null} exec_default_preset_id - Selected workspace preset
 * ID snapshotted for this fresh dispatch; null when the workspace used harness
 * fallbacks without a selected preset.
 * @property {number|null} exec_default_preset_revision - Global preset-store
 * revision paired with `exec_default_preset_id`; null without a selected
 * preset. Together they prove which mutable preset version the attempt pinned.
 * @property {Record<string, string|null>|null} exec_values - Effective resolved
 * values from the 15-key dispatch contract, kept independently from the worker
 * stamp subset so relaunch decisions can prove their exact current or explicit
 * prior provenance. Null on legacy attempts.
 * @property {SessionHandoff} [session_handoff]
 * @property {'handoff'} [exec_origin]
 * @property {'session'} [exec] - Present only on a SESSION-LANE attempt
 * (UI-lbm5 §4.3): the queue row ran as an interactive session-hub window
 * instead of a headless spawn. Absent means the ordinary Worker run.
 * @property {'hub'|'headless'} [transport] - Stored independently from participation policy.
 * @property {'opening'|'live'|'recovery_wait'|'closing'|'closed'|'refused'} [hub_phase]
 * @property {{phase:string,slot:boolean,reason?:string,refusal?:string,question?:boolean,disposition?:string,wait?:string,stop_id?:string,original_wait?:string,fix_ids?:string[],fixed?:boolean,reserved?:boolean}} [continuity]
 * @property {PrerequisiteWait} [prerequisite_wait] - What an open window that waits for prerequisites read last. `continuity` is rewritten whole by its owner, so the list stays beside it. It counts only while `continuity` waits at the same stop.
 * @property {{state:string,url?:string}} [discord_delivery]
 * @property {string} [claim_actor]
 * @property {'listing_unavailable'|'owner_unconfirmed'|'pane_gone'} [hub_recovery_reason]
 * @property {'stop'|'withdraw'} [hub_close_intent]
 * @property {HubCloseHold} [hub_close_hold]
 * @property {number} [hub_close_sent_at]
 * @property {number} [hub_release_first_seen_at]
 * @property {number} [prior_window_refused_at]
 * @property {number} [prior_window_delayed_at]
 * @property {number} [prior_window_notified_at]
 * @property {number|null} [background_wait_since] - First evidence of the current Claude background wait.
 * @property {{ awaiting_user: string|null, blockers: string[] }} [hub_initial_wait]
 * @property {import('./hub-delivery.js').InitialDelivery} [hub_initial_delivery]
 * @property {true} [session_unconfirmed]
 * @property {number|null} [session_conflict_since]
 * @property {number|null} [result_unconfirmed_since]
 * @property {boolean} [result_unconfirmed_notified]
 * @property {boolean} [hub_retry_excluded] - This historical no_result rung was initiated by the Worker.
 * @property {SessionLaneWindow} [interactive] - The session-lane window and its
 * liveness observation; present only with `exec: 'session'`.
 * @property {string|null} resumed_from - Prior attempt_id this attempt resumes
 * (manual session resume, spec §1); null for a first-launch attempt. The
 * `already_resumed` guard scans attempts for a child carrying this so a failed
 * attempt is resumed at most once — a scan-derived judgment that survives cold
 * reload.
 * @property {string|null} forked_from_session_id - The provider session id this
 * attempt was FORKED from at dispatch (UI-p206 §6); null for every attempt that
 * forked nothing. A fork is issued a new session id, so `session_id` — extracted
 * from the session's own init event — never matches the one it inherited
 * context from, and without this field the relationship is unrecoverable from
 * the record. Distinct from `resumed_from`, which names a prior ATTEMPT rather
 * than a session and implies the same transcript continued.
 * @property {{ id: string, stop_id: string, at: number, spent_at?: number }} [resume_reserved] -
 * A person's resume of this closed wait that no slot or lane could take yet.
 * What they wrote stays in the attempt's private hub directory, in the file
 * `id` names. `spent_at` is set right before its one start, so a restart never
 * repeats that start.
 * @property {true} [resumed_by_hand] - A person clicked the resume that carries
 * `auto_resume_kind`, so its posts are those of any other start (UI-r7q6).
 * @property {true} [original_conversation] - A person continued a closed wait
 * with this attempt, so a missing transcript ends it instead of starting a
 * substitute conversation.
 * @property {{ line: string, source: 'result_line'|'button' }|null} conversation_return -
 * Set only on the child a conversation handoff resumed (UI-nuwy §3.4): the
 * result line it was handed and where that line came from. It is the durable
 * boundary two judgments read — a handed-back stale park settles without
 * failing, and the same-cause count does not carry across it. Null elsewhere.
 * @property {{ key: string, launched_at: number }|null} conversation_source -
 * Set only on the attempt an 외부 작업 완료 conversation's `인계` dispatched
 * (UI-18a5 §3.4 한 번 규칙): the conversation record's key and launch time.
 * A restarted pass that finds it treats the handoff as spent. Null elsewhere.
 * @property {string} [bead_session_ref] - The Bead's raw `session_ref` value
 * at this attempt's dispatch snapshot (UI-68r5 §3.4), the empty string when
 * the Bead carried none. A newer session claim is told by an entry this value
 * lacks; an older record without the key proves no claim.
 * @property {'session'|'fresh'|null} continuation_mode - Whether this child
 * reused the provider session or started a replacement session. Null keeps
 * legacy history neutral.
 * @property {'prior_attempt'|null} continuation_choice - The resume MEANING the
 * user chose for this child (UI-qce9 §5.3), not a work state: `prior_attempt`
 * means "the recorded session and the recorded execution settings, or nothing".
 * Its only consumers are this child's own resume-failure path and its automatic
 * continuation, which must not substitute a fresh session or another account.
 * Absent on every legacy record, which reads as `null` and keeps the ordinary
 * resume behaviour.
 * @property {Record<string, string|null>|null} exec_restore_values - Raw bead
 * metadata observed immediately before this attempt overlaid exec stamps.
 * @property {string|null} workflow_mode_source_prior - `workflow_mode_source`
 * value snapshotted before launch (null=was unset), reverted with
 * `workflow_mode` as one pair (UI-bu6d §5).
 * @property {Record<string, string|null>|null} receipt_baseline - Exact values
 * of the five receipt-authority keys read immediately BEFORE this attempt's
 * first metadata write (UI-bu6d §2). Null when the pre-dispatch read failed, in
 * which case "appeared or changed" is unsayable and those checks are skipped.
 * @property {Record<string, unknown>|null} receipt_check - The completion-time
 * receipt observation (UI-bu6d §3). DISPLAY AND HISTORY ONLY: the merge gate
 * re-runs the check against current metadata rather than trusting this.
 * @property {{ mismatch: Record<string, unknown>, continuation: null }|null} continuation_action -
 * Durable action-required descriptor when a background relaunch cannot choose
 * across runners. Null on ordinary attempts.
 * @property {string} [conflict_fallback_reason] - Reason the resolver opened a fresh session.
 * @property {string} [conflict_queue_bead_id] - A removed queue seat cannot authorize another retry.
 * @property {boolean} conflict_resolution - Whether this attempt was dispatched
 * to RESOLVE a PR conflict (worker-phase2 §6). It is the single input that
 * relaxes the session-side base-into-branch `git merge` guard, so it is
 * recorded durably: a reconcile pass or a restart must be able to see what kind
 * of attempt this was. Defaults false — a missing value fails closed.
 * @property {boolean} quickfix_lane - Whether this is a Worker-dispatched
 * quick_fix lane attempt. Settlement uses it to choose landing instead of PR
 * observation, and the session uses it as the exemption basis for the three
 * base-push guard layers (pre-push hook install, base-drift observation, and
 * textual guard). Defaults false.
 * @property {'pending'|'written'|'released'|null} worker_claim - Whether the
 * WORKER, rather than the session, wrote this bead's `in_progress` claim
 * (2026-09-09 harness-reduction spec D2). `pending` together with
 * `claim_actor` means the write may have reached bd (UI-rh8q), `written` that
 * it did, and `released` that bd no longer shows this claim, whether it was
 * given back or never taken. Durable because the release is owed by whichever
 * pass observes the attempt terminal — the settlement that took the claim, or
 * a later `reconcile` after a restart — and neither can know it is owed
 * without this field. `owesClaimRelease` is the one judgment over it. Null on
 * every legacy record and on an attempt that never claimed.
 * @property {'ok'|'skipped'|null|string} worktree_setup - Result of the
 * dispatch-time dependency install in this attempt's fresh worktree (spec D3):
 * `ok`, `skipped` (no lock file, or no installer wired), or
 * `failed:<tail>`. Carried to the session in the `## 시도 사실` card so it does
 * not re-discover an empty `node_modules` with an `npm ls` round trip. Null
 * when the attempt adopted an existing worktree and nothing was installed.
 * @property {ExecPresetRecord|null} [exec_preset] - Observed dispatch preset, independent of workflow receipts.
 * @property {Record<string,any>} [difficulty] - Frozen recommendation and applied role values.
 * @property {Record<string, string|null>|null} exec_profile - Recorded selector inputs at dispatch.
 * @property {boolean} observation_checked - A terminal transcript fold already ran successfully.
 * @property {{ cursor: 'base_containment'|'repo_operations'|'post_merge_jobs'|'branch_cleanup'|'parent_close'|'no_change_close'|null, head_sha: string|null, reason: string|null, resolved_by?: string, cleanup_backup?: { path: string, manifest_sha256: string, file_count: number }, cleanup_detail?: { manager_reason: string|null, worktree_removed: boolean, branch_removed: boolean, backup?: { path: string, manifest_sha256: string, file_count: number } }, deploy_operation_id?: string, deploy_wait?: QuickfixDeployWait, deploy_skip_request_id?: string, deploy_submitting?: true, incident?: string, failed_step?: string }|null} quickfix_landing -
 * Durable landing progress. `cursor` reuses the cleanup step vocabulary (null
 * before the first cleanup step) plus `no_change_close` for either kind of
 * contract no-change close (`refuted:`·`no-delta:`) settled without a delta
 * head, `head_sha` is the 40hex bound by
 * `impl_review` (null under `no_change_close`), and `reason` records a landing
 * failure. `cleanup_backup` (or `cleanup_detail.backup` on a failed cleanup)
 * is the receipt of the backup a cleanup made of leftover worktree content
 * (UI-w2ou §3.4). Its shape is directly
 * consumable by the existing `prWaitProgress` projection.
 * `deploy_operation_id` names the deploy run whose terminal failure this
 * record wrote (UI-1fss §4.2); absent on every other write. `deploy_wait` binds
 * a pending or confirmed deploy to the attempt and its landing cursor.
 * `deploy_submitting` checkpoints a retry before its operation id is known.
 * `incident` and
 * `failed_step` are written by a failing write only: the failure's incident id
 * and the step it actually stopped at (UI-lx9o §4.2), which a head-bound
 * `cursor` need not name.
 * @property {boolean} external_conflict - Whether this resolution attempt was
 * dispatched for an EXTERNAL PR row (UI-w0hi §1) — a bead a normal session
 * delivered, which the durable lanes never held. It is what routes the two
 * termination paths away from `moveToPrWait`: a successful external resolution
 * must close its attempt WITHOUT injecting the bead into the durable `pr_wait`
 * lane, whose membership stays the external overlay's. Durable because the
 * restart-recovery path (`disposeDeadAttempt`) has no in-memory record of what
 * kind of attempt it is disposing. Defaults false — a missing value fails
 * closed onto the ordinary completion.
 * @property {boolean} cleanup_diagnosis - Historical cleanup-diagnosis marker.
 * New attempts never write it; legacy records retain it for round-trip
 * compatibility.
 * @property {string|null} cleanup_diagnosis_result_path - Historical result
 * path retained for round-trip compatibility.
 * @property {'verified'|'absent'|null} guard_mirror - Whether this attempt's
 * spawn environment provably carried the PreToolUse(Bash) guard mirror
 * (guard-hook-bypass-result-judgment §2). Probed once at spawn on the FINAL
 * child environment and recorded here so a restart monitor judges by the same
 * value instead of re-probing the server's own environment. `null` on every
 * attempt recorded before the field existed, and read as unverified — i.e. the
 * current immediate kill.
 * @property {{ tool_use_id: string, command: string, at: number, log_offset: number|null }[]|null} guard_pending -
 * One-shot hook-relocation verdicts held until the paired `tool_result` says
 * whether the command actually ran (§3). Durable because a Worker restart must
 * be able to re-pair them: `log_offset` is where the `tool_use` line ended, and
 * the re-attached monitor backfills from there to the handoff boundary. Null
 * when nothing is held.
 * @property {{ reason: string, command: string|null, at: number, confirmed_by?: 'tool_result' }|null} guard_kill -
 * The fail-closed evidence a DETACHED session monitor recorded before killing an
 * orphan session (UI-o2yt §3.3). A killed session leaves no verdict behind, so
 * the reconcile pass would judge it by `gh` alone and read an already-pushed PR
 * as success; this record is what makes that disposition fail closed instead.
 * Written before the signal, so it survives even when the kill itself does not
 * happen (a pid that turned out to be dead or recycled). Null on every attempt
 * no monitor ever stopped.
 * @property {{ reason: string, command: string|null, at: number }[]|null} guard_warnings -
 * The guard verdicts this attempt drew that did NOT end it (UI-1xcd §1). A
 * `warn` lets the session run on, so the only trace it used to leave was a
 * stream event nothing persisted — and `base_merge` moved onto that path, which
 * makes "the session merged the base into its branch" a fact worth having after
 * the session is gone. Accumulated in dispatch order by the live path and by
 * the restart monitor alike, and BOUNDED at normalize time
 * ({@link GUARD_WARNINGS_CAP} entries, {@link GUARD_WARNING_COMMAND_MAX}
 * characters of command) so a chatty session cannot grow `queue.json` without
 * limit. Null on an attempt that drew none and on every record written before
 * the field existed.
 * @property {boolean} guard_hook_judged - Whether this Codex attempt's guard
 * hook load has been judged (UI-zoig §3.4): set once, at the first completed
 * shell command or when home preparation already recorded
 * `codex_hook_not_loaded`, so a restart replay never judges — or warns — twice.
 * Defaults false; Claude and session-lane attempts never set it.
 * @property {boolean} spec_review_stale - Whether this attempt was dispatched
 * with a stale spec_review receipt (UI-dlim §3.2), i.e. the session was asked
 * to run the contract's in-session re-review lane before implementing. Recorded
 * durably so the activity log and the UI can tell a plain attempt from one that
 * spent its opening on a receipt refresh. Defaults false.
 * @property {string|null} disposition - Which REVISE-parking disposition this
 * attempt is (UI-hs11 §3.3), or null for an ordinary implementation attempt.
 * Recorded durably because it is what routes the termination away from the
 * PR-existence verdict — a session that opens no PR must not be judged by one,
 * and a restart has to be able to tell the two kinds apart.
 * @property {string|null} disposition_receipt - The `spec_review` value the
 * disposition is replacing. Durable for the same reason: after a restart the
 * completion verdict has no in-memory record of what the receipt used to be,
 * and "the receipt changed" is the whole judgment.
 * @property {boolean} disposition_resume - Whether this disposition attempt was
 * launched with the `--resume` argv. A resume whose transcript turned out to be
 * gone is retried ONCE as a fresh substitute session, and this flag is what
 * bounds that retry to one.
 * @property {string|null} disposition_prompt - The task prompt this disposition
 * was launched with. Durable so the substitute session can be launched with the
 * identical instruction without re-deriving it — and so a restart can too.
 * @property {string|null} [system_prompt] - Legacy send retained only until
 * startup migration succeeds. New sends live in per-attempt prompt files.
 * @property {string|null} [task_prompt] - Legacy positional task prompt, kept
 * for migration and fallback reads of pre-existing transferred records.
 * @property {string|null} completion_root_id - Root completion intent that
 * owns this attempt; null for ordinary sessions.
 * @property {boolean} worker_serial - RETIRED legacy flag from the global
 * `worker-serial` mutex regime. Round-trips for history; nothing consumes it
 * for scheduling and no new dispatch writes it.
 * @property {string|null} serial_lane_id - Serial lane (`s1`..`s5`) this
 * attempt's lineage occupies, snapshotted at dispatch; null for parallel-lane
 * work. Successor attempts of the same lineage inherit it.
 * @property {string|null} completion_op_id - Journal operation paired with the
 * attempt before spawn.
 * @property {CompletionFailureKey|null} completion_failure_key - SHA-bound
 * failure identity the session was asked to repair.
 * @property {'implementation'|'review_session'|'retired_kind'} kind - Which
 * lane produced this attempt (UI-d7fy §5.5). A `review_session` is the
 * `[리뷰 후 머지]` click's session: real work a person must be able to see, but
 * not the bead's own implementation run, so it never holds the bead's 실행중
 * slot. Legacy records carry no `kind` and are implementation runs by
 * definition; a kind this enum no longer names is a RETIRED lane and
 * normalizes to a terminal `retired_kind` attempt of KIND `retired_kind`
 * (§3.8) — never to `implementation`, which would let the migrated record
 * read as the bead's own failed run and occupy a lane forever.
 * @property {'click'|'auto'|null} origin - Whether a human click or the
 * automatic resolution lane asked for this attempt. Null on an ordinary
 * implementation attempt, which answers to neither.
 * @property {'bead'|'harness'|null} reviewer_source - Which layer of the
 * manual-continuation selection ladder resolved the reviewer. Recorded because
 * the ladder is a dotfiles contract and "which layer answered" is the only way
 * to see it was followed.
 * @property {string|null} authority_id - Merge authority this attempt was
 * dispatched under, so a late result can fail its CAS against a replaced one.
 * @property {string|null} head_sha - Head the review was bound to.
 * @property {string} [shared_review_key] - Shared source and consumer proof, independent of implementation review.
 * @property {true} [shared_acceptance] - Recheck the already landed group, without merge authority.
 * @property {string|null} log_path - The session log file the log view reads.
 * The transcript is NOT copied into the queue.
 */
/**
 * @typedef {{ cwd: string, packet_file: string, packet_sha256: string, head: string, base: string, diff_sha256: string, outer_run_id?: string }} AgyReviewInput
 * @typedef {Object} AgyReviewRecovery
 * @property {'implementation_review'} stage
 * @property {true} [codex_review]
 * @property {'held'|'unconfirmed'|'reserved'|'consuming'|'completed'|'discarded'} state
 * @property {string|null} reason
 * @property {string|null} launch_id
 * @property {string|null} model
 * @property {string|null} session_id
 * @property {string|null} account_key
 * @property {string|null} limit_kind
 * @property {number|null} resets_at
 * @property {AgyReviewInput|null} input
 * @property {{ account: string, launch_id: string, requested?: true }|null} reservation
 */
/**
 * One completed nested provider receipt. Two providers share the shape and no
 * durable field was added for the second (UI-2mpn §5.3): `provider:'codex'`
 * carries the two Codex roles, a UTC-second `completed_at` string, and neither
 * `agent_type` nor `agent_id`; `provider:'claude'` carries `role:'subagent'`,
 * the two optional Claude-only agent fields, and epoch-ms (or null) times,
 * because a stream line with no `timestamp` gives the parser nothing to date
 * the receipt with and inventing a clock read would break replay equality.
 *
 * @typedef {Object} UsageLeg
 * @property {string} receipt_id
 * @property {'codex'|'claude'|'agy'} provider
 * @property {'implementation'|'review-consult'|'subagent'} role
 * @property {string|null} [agent_type] - Claude only: the `subagent_type` the
 * `Agent` call named, or the `agentType` its result reported.
 * @property {string|null} [agent_id] - Claude only: `tool_use_result.agentId`,
 * preserved for display since the matching key stays the launch id.
 * @property {string} session_id
 * @property {string} turn_id
 * @property {string|null} model
 * @property {string|null} effort
 * @property {{ input_tokens: number, output_tokens: number, cache_read_input_tokens: number, cache_creation_input_tokens: number, reasoning_output_tokens: number }|{ total_tokens: number }} usage - The
 * total-only alternative is a Claude subagent's alone (UI-1663 §5.3): a
 * backgrounded leg is only ever reported as one number, and no four-field
 * reconstruction exists for it.
 * @property {string|number|null} completed_at
 */
/**
 * Display facts from the transport forwarder's Launch line.
 *
 * @typedef {{ launch_id: string, runtime: 'codex', model: string, effort: string }
 *   | { launch_id: string, runtime: 'agy', model: string }} ForwardedLaunch
 */
/**
 * One delegated session summary, on the same two-provider split as
 * {@link UsageLeg}. For `provider:'claude'`, `session_id` and `turn_id` are
 * both the launch id and every time field is `number|null`.
 *
 * @typedef {Object} DelegationSession
 * @property {string} launch_id
 * @property {'codex'|'claude'} provider
 * @property {'implementation'|'review-consult'|'subagent'} role
 * @property {string|null} [agent_type] - Claude only.
 * @property {ForwardedLaunch} [forwarded] - Claude transport forwarders only.
 * @property {string|null} model
 * @property {string|null} effort
 * @property {string} session_id
 * @property {string|null} turn_id
 * @property {'running'|'done'|'failed'|'interrupted'} status
 * @property {number|null} started_at
 * @property {string|number|null} completed_at
 * @property {number|null} last_event_at
 */
/**
 * @typedef {Object} StaleWorkSummary
 * @property {number} staged_count
 * @property {number} unstaged_count
 * @property {number} untracked_count
 * @property {number} branch_ahead
 * @property {number} head_ahead
 */
/**
 * @typedef {Object} StaleWorkIdentity
 * @property {string|null} worktree_realpath
 * @property {string|null} branch
 * @property {string|null} head_sha
 * @property {string|null} branch_head_sha
 * @property {string|null} base_oid
 * @property {string|null} status_digest
 */
/**
 * @typedef {Object} StaleWorkAdmission
 * @property {1} schema
 * @property {'worktree'|'branch'} residue
 * @property {'unique'|'unknown'} state
 * @property {string} cause
 * @property {StaleWorkSummary} summary
 * @property {string} identity_digest
 * @property {string} action_id
 * @property {boolean} can_resume
 * @property {boolean} can_continue
 * @property {boolean} can_backup_fresh
 * @property {boolean} can_recheck
 * @property {StaleWorkIdentity} [identity]
 */
/**
 * @typedef {Object} AdmissionBlocker
 * @property {string} id
 * @property {string|null} rig
 * @property {string} status
 */
/**
 * @typedef {Object} ProviderGateAdmission
 * @property {string} runner
 * @property {'outage'|'usage_limit'} kind
 * @property {string|null} account
 * @property {boolean} unresolved
 */
/**
 * @typedef {{ pane_id?: string, window_name?: string, missing?: string[] }} WindowObservation
 * @typedef {WindowObservation & { reason: string, at: number }} HubCloseHold
 * @typedef {WindowObservation & { cause: string }} PriorWindowAdmission
 */
/**
 * @typedef {Object} AdmissionRecord
 * @property {number} [deadline_at]
 * @property {string} reason
 * @property {number} at
 * @property {true} [stale]
 * @property {StaleWorkAdmission} [stale_work]
 * @property {AdmissionBlocker[]} [blockers]
 * @property {ProviderGateAdmission} [gate]
 * @property {PriorWindowAdmission} [window]
 */
/**
 * The tmux window a session-lane attempt runs in (UI-lbm5 §4.3-§4.4).
 * `gone_at` is written only by a SUCCESSFUL pane listing that lacked it — the one fact
 * `isDeadAttempt` reads for this attempt. Absent `gone_at` (never observed, or
 * every listing failed) reads as alive.
 *
 * @typedef {Object} SessionLaneWindow
 * @property {string|null} pane_id
 * @property {string|null} tmux_session
 * @property {string|null} tmux_window
 * @property {string} [mux] - The hub's multiplexer name; absent reads as `tmux`.
 * @property {number|null} [gone_at]
 * @property {'running'|'question'|'limit'|'idle'|null} [turn_state]
 * @property {number|null} [turn_state_since]
 * @property {string|null} [last_message_excerpt]
 * @property {number|null} [processed_message_at]
 * @property {boolean} [awaiting_answer] - The window waits for the person: a
 * question prompt, or an idle turn whose last message is no result line.
 * @property {import('./startup-wait.js').StartupWait|null} [startup_wait] -
 * The interactive record's codex startup-screen wait, mirrored (UI-ahzh §3.3).
 */
/**
 * @typedef {Object} InteractiveSession
 * @property {import('./repo-resolution.js').ResolutionKind} [shared_kind]
 * @property {string} bead_id
 * @property {'resolve'|'inquiry'|'external_resume'|'session_lane'|'spec_authoring'} kind
 * @property {'claude'|'codex'|'agy'} provider
 * @property {string|null} session_id
 * @property {'launch'|'pane_option'|'hub_list'|null} session_id_source - How
 * the id was learned: the launch itself, a codex pane option, or the agy
 * conversation the hub lists for the pane (UI-ufgo Phase 4).
 * @property {string} [opening_id]
 * @property {AuthoringOrigin} [authoring] - Opening facts supplied by the authoring launcher.
 * @property {'fork'|'fresh'|'resume'|null} mode
 * @property {'attempt'|'session_ref'|'fresh'|'recovered'|null} source
 * @property {string|null} forked_from
 * @property {string|null} fallback_reason
 * @property {string|null} attempt_id
 * @property {string|null} failure_class
 * @property {string} tmux_session
 * @property {string} tmux_window
 * @property {string} pane_id
 * @property {string} mux - The hub's multiplexer name for the window; a record
 * written before the field existed reads as `tmux`.
 * @property {string|null} cwd
 * @property {number} launched_at
 * @property {number|null} last_seen_alive_at
 * @property {number|null} settled_at
 * @property {'done'|'discard'|'bd_closed'|'merged'|'forced'|null} settled_by
 * @property {'live'|'exiting'} state
 * @property {number|null} exit_requested_at
 * @property {number|null} defer_since
 * @property {'running'|'question'|'limit'|'idle'|null} turn_state
 * @property {number|null} turn_state_since
 * @property {InteractiveLastMessage|null} last_message
 * @property {number|null} last_message_read_at
 * @property {string} [codex_limit_reason]
 * @property {import('./startup-wait.js').StartupWait|null} [startup_wait] - A
 * window held on a startup screen before its first turn (UI-ahzh §3.3, every
 * kind and runner since UI-e5cq §3.4). Absent reads as no wait.
 * @property {number|null} [startup_passed_at] - When the window's start was
 * first seen (a codex `@agent_session`, a claude turn marker, hub `started`
 * or a transcript message after launch): the startup screen is never queried
 * again for this window.
 * @property {number} [startup_advance_count] - How many hub
 * `startup-advance` calls sent a key into this window (UI-e5cq §3.4); the
 * cap of five reads it. Absent reads as 0.
 * @property {string[]} [startup_advance_fingerprints] - The screen
 * fingerprints already answered in this window; one call per fingerprint.
 * @property {boolean} [codex_project_untrusted] - What the codex launch
 * found for the folder (UI-e5cq §3.2): `true` for an existing non-trusted
 * project entry, `false` for none. Only `false` lets its trust screen be
 * advanced; a codex record without it (older or recovered) is held.
 * @property {number} [startup_unseen_notified_at] - When the two-minute
 * `unknown` wait of this window was notified (UI-e5cq §3.4). It outlives a
 * screen wait that replaces that wait, so a recreated one never notifies
 * again.
 * @property {ConversationState|null} conversation - Present on every
 * conversation a launcher opened since UI-18a5 §3.4 — 멈춤 (`inquiry`),
 * 실패 (`resolve`) and 외부 작업 완료 (`external_resume`). A record without
 * it predates the conversation contract for its kind and keeps the old rules
 * until it settles.
 */
/**
 * The last assistant message a reconcile pass read. `excerpt` (≤400 code
 * points), `first_line` (uncut) and `event_at` (the transcript mtime used as
 * the message identity when the record carries no timestamp) are written only
 * by the conversation observation (UI-nuwy §3.3).
 *
 * @typedef {Object} InteractiveLastMessage
 * @property {import('./result-record.js').ResultEvidence} [result_evidence]
 * @property {string} text
 * @property {number|null} at
 * @property {string|null} [excerpt]
 * @property {string|null} [first_line]
 * @property {number|null} [event_at]
 */
/**
 * @typedef {'handoff'|'takeover'|'hold'|'fix_wait'|'auto_proceed'} ConversationResultKind
 */
/**
 * The row a failure conversation's handoff will act on, fixed when the
 * handoff is reserved (UI-18a5 §3.4 한 번 규칙). `identity` fingerprints the
 * failure as it stood then — the cleanup step and its record time, the
 * discard operation and its error, the held head — so a later pass can tell
 * whether the exit already settled it.
 *
 * @typedef {Object} ConversationHandoffTarget
 * @property {'cleanup'|'condition_wait'|'discard'|'verify_hold'|'merge_gate'|'repo_operation'|'foreign_handoff'|'stale_residue'|'quickfix_landing'} kind
 * @property {string} identity
 */
/**
 * A conversation's handoff reservation (UI-nuwy §3.4, UI-18a5 §3.4).
 * `target` and `started_at` belong to a failure conversation only:
 * `started_at` is written durably right before the exit is called, so a
 * restart never runs it a second time.
 *
 * @typedef {import('./result-record.js').PrerequisiteItem & {owner_root:string,close_reason:string,closed_at:number|string|null,merge?:{branch:string,commit:string,tip:string}}} PrerequisiteEvidence
 * @typedef {Object} PrerequisiteRequest
 * @property {string} attempt_id
 * @property {number} launched_at
 * @property {string} identity
 * @property {string} binding
 * @property {string} line
 * @property {import('./result-record.js').Prerequisite} prerequisite
 * @property {boolean} [prerequisite_check]
 * @property {string} [prerequisite_digest]
 * @property {{items:PrerequisiteEvidence[],digest:string}} [evidence]
 * @property {{attempt_id:string,reserved_at:number}} [use]
 * @typedef {{state:'pending'|'confirmed'|'blocked',reason:string|null,writes?:number}} Registration
 * @typedef {Object} ConversationHandoff
 * @property {import('./result-record.js').Prerequisite} [prerequisite]
 * @property {boolean} [prerequisite_check]
 * @property {Record<string, Registration>} [registrations]
 * @property {string} [prerequisite_error]
 * @property {string} line
 * @property {'result_line'|'button'|'auto_proceed'} source - `auto_proceed`
 * is a `자동 진행` line the server accepted (UI-19sj §3.5): its exit reruns
 * the failed step on the failure record's own target commit, never as a
 * human click.
 * @property {number|null} message_at
 * @property {number} reserved_at
 * @property {ConversationHandoffTarget|null} target
 * @property {number|null} started_at
 */
/**
 * Message-unit processing state of one Worker session conversation
 * (UI-nuwy §3.3-§3.6, UI-18a5 §3.4). `processed_message_at` is the identity
 * of the last message handled exactly once; `handoff` is the reservation the
 * pass turns into the row's Worker exit only after the window is confirmed
 * gone.
 *
 * @typedef {Object} ConversationState
 * @property {import('./conversation-reentry.js').Reentry} [reentry]
 * @property {string} [answer_receipt]
 * @property {boolean} [early_diagnosis]
 * @property {string} stop - The `대화 사유` the entry block printed.
 * @property {string|null} wait_id - The external wait an 외부 작업 완료
 * conversation reopened; null for the other two kinds.
 * @property {number|null} processed_message_at
 * @property {number|null} [result_record_version]
 * @property {boolean} [prerequisite_handoff]
 * @property {boolean} [prerequisite_check]
 * @property {string} [result_record_row]
 * @property {string} [processed_result_identity]
 * @property {Record<string, import('./result-record.js').ConfirmedRecord>} [confirmed_results]
 * @property {string|null} message_excerpt
 * @property {{ kind: ConversationResultKind, line: string, at: number }|null} result
 * @property {ConversationHandoff|null} handoff
 * @property {number|null} takeover_notified_at
 * @property {number} [answer_warned_at] - The time of the final answer a
 * confirm notice already went out for, so one answer is announced once.
 * @property {boolean} [handback_allowed] - A takeover conversation with no
 * handoff may go back to the Worker: the last observed Bead status was
 * `open` (UI-3713 §3.3). Absent reads as false; only `true` is kept.
 * @property {ReverifyBasis} [reverify]
 * @property {ReverifyPair} [conflict_target] - PR pinned by a conflict failure conversation.
 * @property {{ pr_url: string|null, head_sha: string }} [verify_hold] - The
 * hold a verify-failure conversation opened for (UI-nqbx §4.2); a
 * `수정 대기` line is judged against it. Absent for every other conversation.
 * @property {OpenedFailure} [opened_failure] - The failure target and
 * fingerprint a failure conversation was opened for (UI-19sj §3.2); a
 * `자동 진행` line is judged against it. Absent for every other conversation,
 * including one opened before the field.
 */
/**
 * @typedef {Object} OpenedFailure
 * @property {ConversationHandoffTarget} target
 * @property {string} fingerprint
 * @property {string} repo - The repository the fingerprint was computed in.
 */
/**
 * One failure fingerprint a `자동 진행` line already used (UI-19sj §3.3).
 *
 * @typedef {Object} AutoProceedUse
 * @property {string} row_key
 * @property {number} used_at
 * @property {string} line
 * @property {string} repo
 */
/**
 * Why a failure or 외부 작업 완료 conversation's handoff did not run
 * (UI-18a5 §3.4 실행 전 거절). The conversation record is gone by then, so
 * the card reads the reason here until the next conversation for the Bead.
 *
 * @typedef {Object} ConversationRefusal
 * @property {string} reason
 * @property {number} at
 * @property {'resolve'|'external_resume'|'spec_authoring'} kind
 * @property {string} [row_identity] - The failure row a no-Worker-exit
 * refusal was said about (UI-1fss §4.3); the refusal stands only while that
 * same row does.
 */
/**
 * @typedef {'pending'|'consumed'|'changed'|'held'|'cancelled'} FollowupState
 * @typedef {{ stop_id: string, blockers: Array<{ id: string, rig: string|null, status: string }> }} PrerequisiteWait
 * @typedef {{bead_id:string, source_id:string, digest:string, lane:string, index:number,
 * lane_length:number, auto_selection?:{lane?:string,index?:number}, submitted_revision:number, accepted_revision:number, accepted_at:number,
 * premises:string, blockers:string[], prior_attempt_ids:string[], state:FollowupState, request_ref?:string, recovered_seat?:boolean, seat?:{lane:string,index:number}}} FollowupRequest
 */
/**
 * @typedef {Object} Queue
 * @property {Record<string, RequestOrigin>} request_origins
 * @property {Record<string, FollowupRequest>} followup_requests
 * @property {Record<string, number>} followup_invalid_through
 * @property {import('./queue-placement-batch-records.js').Journal|null} [placement_batches]
 * @property {Record<string, import('../../app/protocol.js').ExternalWaitFeedback>} external_wait_feedback
 * @property {Record<string, { at: number, session: string, reason: string|null, clicked_at?: number }>} spec_authoring_launches - Per-blocker automatic opening, retained after failure or restart. `clicked_at` says a person opened that window from the card since.
 * @property {Queue['spec_authoring_launches']} followup_spec_authoring_launches - Independent per-follow-up automatic opening.
 * @property {boolean} [spec_authoring_auto_open] - Whether this workspace opens the spec windows of its own prerequisites and follow-ups by itself. Absent follows config.toml `[worker.direction_inquiry] enabled`.
 * @property {Record<string, { at: number }>} direct_placement_notices - The one notice per prerequisite a person has to queue, reserved before it is sent. The cards draw from it.
 * @property {Record<string, StoredResolveOpening>} resolve_openings
 * @property {import('./repo-resolution.js').RepoResolutions} repo_resolutions
 * @property {Record<string, string>} resolve_placements
 * @property {Record<string, AuthoringOpening>} authoring_openings
 * @property {Record<string, AuthoringVerification>} authoring_placements - Verified placement per bead.
 * @property {Record<string, FixWait>} fix_waits - Durable self-repair attempts, including exhausted identities.
 * @property {Record<string, AutoProceedUse>} auto_proceed_used - Failure
 * fingerprints a `자동 진행` line already used, keyed by fingerprint
 * (UI-19sj §3.3). Nothing deletes them.
 * @property {Record<string, InteractiveSession>} interactive_sessions - Live interactive panes, keyed by bead and kind.
 * @property {Record<string, ConversationRefusal>} conversation_refusals - The
 * last refused conversation handoff of a failure or 외부 작업 완료 row, keyed
 * by bead (UI-18a5 §3.4).
 * @property {Record<string, import('./session-inquiry/contract.js').SessionInquiry>} session_inquiries -
 * Bead-less session-owned human-needed rows, keyed by row id (UI-gske §3.1).
 * Closed rows stay; nothing deletes them.
 * @property {Record<string, import('./force/records.js').ForceRequestRecord>} force_requests -
 * Forced requests by request id (worker-force-api §1): what was asked, the
 * steps already done and the result, so a resent or restarted request goes on
 * where it stopped. Finished ones are capped.
 * @property {import('./force/records.js').ForcePatchEntry[]} force_patches -
 * The ledger of direct state edits (§3 `patch`), written with each edit.
 * @property {Record<string, import('./force/records.js').ProcessUnconfirmed>} process_unconfirmed -
 * Beads whose closed attempt may still have a process in their work folder.
 * No run of the Bead starts while its record stands (§2).
 * @property {Record<string, import('./force/records.js').DroppedPr>} dropped_prs -
 * PRs whose row a person took down, by bead. The PR list read never draws the
 * same PR again; a new PR or an explicit placement drops the record (§3).
 * @property {Record<string, import('./force/records.js').ReviewWaiver>} review_waivers -
 * The review condition passed for one commit of one PR, by bead (§3).
 * @property {Record<string, import('./force/records.js').UnconfirmedAcceptance>} unconfirmed_acceptances -
 * Shared designs whose landing was finished on a forced result, by bead (§3).
 * @property {number} revision - CAS counter; bumped on every mutation.
 * @property {Record<string,string>} [difficulty_policy]
 * @property {boolean} auto_advance - Whether the scheduler may start sessions.
 * Cold load resets this OFF while retaining the saved ON as restart intent.
 * @property {true} [auto_advance_restart_pending] - Durable pre-restart ON intent.
 * @property {'restart'} [auto_advance_pause_reason] - Restart pause exposed to clients.
 * @property {SerialLane[]} serial_lanes - Fixed-slot exclusive waiting lanes
 * (`s1`..`s5`). Array order is display order; `entries` order is execution
 * order. Length always equals {@link Queue.serial_lane_count}.
 * @property {PlacementStrategy} placement_strategy
 * @property {number} serial_lane_count - How many serial lanes are active
 * (1..5). Shrinking returns truncated waiting entries to the parallel lane.
 * @property {string|null} [orchestration_runtime]
 * @property {string|null} [quick_fix_orchestration_runtime]
 * @property {Record<string,any>} [assignment_profiles]
 * @property {string|null} orchestration_model - Workspace default outer launch
 * model, stored as a VALUE rather than a preset reference (spec §C.5). Null
 * leaves dispatch on the hardcoded `opus` fallback.
 * @property {string|null} orchestration_effort - Workspace default outer effort.
 * @property {string|null} orchestration_speed - Workspace default outer speed.
 * @property {string|null} quick_fix_orchestration_model - Route-scoped outer
 * model for quick_fix dispatches; null falls through to the general value.
 * @property {string|null} quick_fix_orchestration_effort - Route-scoped outer
 * effort for quick_fix dispatches.
 * @property {string|null} quick_fix_orchestration_speed - Route-scoped outer
 * speed for quick_fix dispatches.
 * @property {{ version: number, at: number }|null} session_defaults_migration -
 * The per-workspace completion marker for the spec §F migration. Written ONLY
 * after all three destinations read back, and it is what stops the migration
 * from re-running on the next start.
 * @property {AppliedExecPreset|null} applied_exec_preset - Last fully applied
 * `general` profile.
 * @property {AppliedExecPreset|null} applied_quick_fix_preset - Last fully
 * applied `quick_fix` profile. Independent of the general record: applying one
 * profile never touches the other's (design §4.1).
 * @property {number} slots - Concurrency cap: how many sessions the scheduler
 * may run at once (worker-phase2 §3). Integer ≥ 1, default 2. `slots = 1` IS
 * the retired serial lane's semantics.
 * @property {Record<string,SessionHandoff>} session_handoffs
 * @property {QueueEntry[]} queue - The ONE waiting lane, in dispatch order
 * (worker-phase2 §3). Ordering/dependency safety is carried by the admission
 * validator + bd deps, not by a lane split.
 * @property {QueueEntry[]} pr_wait - Beads whose PR the server OBSERVED open,
 * waiting for a human merge click (worker-phase2 §4).
 * @property {QueueEntry[]} done - Completed today.
 * @property {import('./queue-hold.js').RetryLineage[]} lineages - Live env
 * retry ladders, one per bead (spec §3.3). Empty means nothing is waiting to
 * retry, which is what every legacy `queue.json` loads as.
 * @property {Record<string, ProviderHold>} provider_hold - Provider-health
 * dispatch gates by runner. On disk this holds only the workspace's own
 * account-unresolved `usage_limit` targets (UI-3v1h §5.1); every other target
 * is server-global, and a snapshot leaving the store carries the workspace's
 * EFFECTIVE hold — the global targets bound to its memberships plus these.
 * @property {Record<string, QueueProviderHoldMember>} provider_hold_members -
 * Which held attempt waits on which global target, by attempt_id (UI-3v1h
 * §5.1).
 * @property {Record<string, number>} wait_notified - Current wait notification suppression keys; history lives in the bead timeline.
 * @property {{ claude: ProviderLimitPolicy, codex: ProviderLimitPolicy, agy?: ProviderLimitPolicy }} provider_limit_policy -
 * Durable per-runner usage-limit policy (2026-09-09 usage-limit-account-switch
 * spec §3.1). Replaces the retired `provider_auto_switch` boolean.
 * @property {AutoResumePending[]} auto_resume_pending - Recovery receipts consumed only after the hold mutation is durable.
 * @property {Record<string, Attempt>} attempts - Attempt records by attempt_id.
 * @property {Record<string, AdmissionRecord>} admission -
 * Auto-run admission observations by bead_id (badge display). Cleared on a
 * successful dispatch or queue removal, and — for the transient
 * `bd_snapshot_failed`/`gh_unavailable`/`git_error` only — on the workspace's
 * next successful bd read (2026-10-01 stall-reconcile D4); never by time alone.
 * `stale:true` marks the ONE non-blocking record (UI-dlim §3.4): the bead was
 * ADMITTED with a stale spec_review receipt, so the badge must not read as a
 * refusal. Every record without the flag is a refusal, exactly as before.
 * @property {Record<string, { step: string, reason: string, bd_restore: string|null, at: number, detail: string|null, summary?: string, output_tail?: string, log_path?: string, failure_code?: string, retryable?: boolean, retry_count?: number, next_retry_at?: number, fetch_failure?: 'timeout'|'nonzero', elapsed_ms?: number, verify_operation_id?:string, deploy_operation_id?: string, diagnosis?: { verdict: string, attempt_id: string, consumed: boolean, evidence: string, fix_bead_id?: string, malformed?: boolean }, interruption_notified_at?: number }>} cleanup_failed -
 * Beads whose post-merge cleanup stopped part-way (worker-phase2 §6). DURABLE
 * on purpose: the PR is already merged and irreversible, the bead is left
 * `resolved`, and transient observations retain their retry budget across a
 * server restart. `bd_restore` is null when
 * the stop happened BEFORE the parent close (bd was never touched, so `resolved`
 * still holds by itself), `restored` when the close was undone back to
 * `resolved`, and `restore_failed` when even that did not stick — the one case
 * where the bead's real bd status disagrees with the contract, which must be
 * recorded rather than left silent. `detail` is the failing step's own
 * diagnostic text (e.g. the git stderr behind `verify_worktree_failed`,
 * UI-2o4z §3); null on a record that carries none, including every record
 * written before the field existed. `output_tail` is the failing command's own
 * trailing output (UI-qult §1) — absent, not null, on every record that has
 * none. `log_path` is the absolute path to that command's FULL preserved output
 * (UI-0x54), which the capped `output_tail` cannot hold; absent when the run
 * wrote no complete log file, and overwritten by a cleanup retry's own run.
 * `interruption_notified_at` is the once-mark of the `정리 중단` push and
 * conversation of a record no completion intent drives (UI-gske §3.5): written
 * on THIS record before anything is sent, absent until then, and never carried
 * to the next record, whose own recorded time is a new failure identity.
 * Both live HERE rather than
 * in bd metadata because the bd contract surface is owned by dotfiles
 * (`docs/contracts/workflow.md`) and beads-ui only consumes it; this is
 * server-owned queue state about a lane member, exactly like {@link admission}.
 * @property {Record<string,DirectMergeRecord>} [direct_merges]
 * @property {Record<string, MergeSend>} [merge_sends] - Merge commands whose
 * outcome is not known yet, by PR URL (UI-yvny §4). A PR with one takes no
 * other merge command. A field of its own, so a server that predates it keeps
 * it as opaque data and still reads every direct merge.
 * @property {MergeQueueEntry[]} merge_queue - The sequential merge queue
 * (UI-5v7d §1), FIFO. DURABLE because a `pr_wait` merge deploys, and a beads-ui
 * deploy restarts this very server: a queue that lived in memory would be lost
 * exactly when it is half-done. `resolution_rounds` is durable for the same
 * reason — the per-item conflict-resolution cap has to hold ACROSS that
 * restart, not just within one process life. Everything else the driver knows
 * (which item is active, why one failed, the waiting clocks) stays in memory
 * like {@link Queue.admission}'s live siblings: after a restart nothing is in
 * flight.
 * @property {boolean} auto_merge - Whether the auto-merge enroller may keep
 * feeding eligible `pr_wait` rows into {@link Queue.merge_queue} (UI-yk55 §2).
 * DURABLE, unlike the fail-closed cold-load reset of
 * {@link Queue.auto_advance}: merging beads-ui DEPLOYS beads-ui, which restarts
 * this process, so a flag kept in memory would switch itself off exactly when
 * the queue merged its own repository. Nothing here resumes a half-run session,
 * and the enroller's own members are re-judged by the driver at their turn.
 * @property {Record<string, MergeSkip>} auto_merge_skips - Beads the driver gave
 * up on, by bead_id, each pinned to the head SHA it failed at (UI-yk55 §3).
 * DURABLE for the same reason as the flag, and it is what stops the enroller
 * from re-queuing a failed item forever: `enqueueMerge` resets
 * `resolution_rounds` to 0, so an automatic re-entry on the SAME head would hand
 * a conflict item an endless supply of resolution sessions. A record is dropped
 * as soon as the head moves (someone actually changed the branch), when a human
 * clicks [머지] on the row, or when the bead leaves the lane.
 * @property {Record<string, MergeShelf>} merge_shelved - PR 대기 beads a
 * person withdrew from EVERY automatic merge path with [보관] (UI-sd12 §3.1).
 * Shelved `pr_wait` rows also release serial-lane occupancy; active attempts
 * and in-flight discards still hold their lanes (UI-9r9p). Unshelving restores
 * the row's occupancy through the same derived predicate, with no extra write.
 * Unlike {@link Queue.auto_merge_skips} the record is not pinned to a head and
 * survives a `pr_wait` re-entry: only [보관 해제], the MERGED completion move,
 * a discard, or a queue operation that takes the bead out of `pr_wait` drops
 * it. A session-delivered external row is shelved here too although it has no
 * durable row (UI-8d8y); its record has no lane exit to go with, so it is
 * dropped once bd reads the bead `closed` ({@link dropClosedMergeShelves}).
 * Invariant: no committed state holds a shelved bead in
 * {@link Queue.merge_queue}.
 * @property {Record<string, MergeRelease>} [merge_released] - PRs of marked
 * issues a person left to automatic merge with [보관 해제], by bead_id. It goes
 * with the row by the rule of {@link Queue.merge_shelved}; a closed bead without
 * a row loses it in {@link dropClosedRecords}.
 * @property {Record<string, Array<MergeAuthority|null>>} [merge_returns] - The
 * authorities a draft or a merge decision took out of the queue, by bead_id and
 * oldest first (UI-yvny §2). Nothing had been sent under them, so the commit
 * comes back to the landing turn one of them took. It goes like
 * {@link Queue.merge_released}. A server that predates it refuses that turn.
 * @property {Record<string, CompletionIntent>} completion_intents - Durable
 * root-scoped completion sagas. Missing on legacy queue files and normalized
 * to an empty map; execution lives in `completion-intent.js`.
 * @property {Record<string, VerifyRepair>} verify_repairs - Pre-merge repair budget and reservation by PR URL.
 * @property {Record<string, AttemptFailureResume>} attempt_failure_resumes - Failure resume budget and reservation by Bead.
 * @property {Record<string, string>} codex_limit_requests - Session and original turn digest to final or uncertain disposition.
 * @property {Record<string, DiscardOperation>} discard_operations - Durable
 * discard sagas keyed by operation id. A missing legacy field normalizes to an
 * empty map; every non-done operation fences its bead from other drivers.
 * @property {boolean} repo_ops_auto_resolve - Opt in to automatic verify/deploy failure conversations.
 * @property {{ verify: boolean, deploy: boolean }} repo_ops_opt_out - Per-kind
 * workspace opt-out from the repository's DECLARED verify/deploy operations
 * (UI-lsti §1). `true` makes this workspace treat that kind as undeclared when
 * it creates NEW operations; the declaration itself, other workspaces, and
 * operations that already exist are untouched. A legacy queue file has no key,
 * which normalizes to both kinds running — the state every such workspace was
 * actually in.
 * @property {Record<string, RepoOperation>} repo_operations - Worker-owned
 * one-shot repository operation journal.
 * @property {ManualDeployRequest[]} manual_deploy_requests - Explicit admissions, including receipts retained for duplicate delivery.
 * @property {Record<string, PostMergeJobRecord>} post_merge_jobs - The
 * post-merge job application ledger (UI-i60a §3), keyed
 * `<filename>@<blob sha>`. Content-addressed on purpose: a job file runs ONCE
 * per byte-identical content no matter how many merges pass over it, and
 * editing the file yields a new key hence exactly one new run. A legacy queue
 * file has no key, which normalizes to an empty ledger — the state every
 * workspace was in before any job existed.
 * @property {number} manual_deploy_seq - Monotonic per-workspace counter of
 * MANUAL deploy runs (UI-s582 §3.5). Its only consumer is the manual deploy
 * operation identity: the automatic id hashes (repo, base, target, effective
 * base, script), so a second 배포 실행 on the same tip would adopt the first
 * run's terminal record. Issuing a fresh value inside the repo-operation lock
 * makes every click a NEW operation. A legacy queue file has no key, which
 * normalizes to 0.
 * @property {RepoOperationMigration|null} repo_operation_migration - The
 * one-shot legacy-state migration stamp. Absent (null) on every queue written
 * before the RepoOperation runtime, which is exactly what makes the migration
 * run once and never again.
 */
/**
 * @typedef {'bead'|'workspace_default'|'active_login'|'override'|'outage_switch'|'preempt_switch'|'live_switch'|null} AccountSourceValue
 */
/**
 * @typedef {{ reason: 'account_preempt', from: string, to: string, window: string, pct: number }} AccountPreemptIntent
 */
/**
 * A ✕ withdrawal of a running attempt rides the durable pause control so a
 * restart finishes it like any other pause (2026-10-01 stall-reconcile D7).
 *
 * @typedef {{ reason: 'withdraw', from_status: string, from_cause: string|null }} WithdrawIntent
 */
/**
 * @typedef {Object} AutoResumeRefusal
 * @property {number} at - Epoch ms of the latest refusal.
 * @property {number} count - Consecutive refusals so far (≥ 1).
 * @property {import('./continuation-refusal.js').RefusalClass} kind - The D1
 * class of the latest reason (the reason itself is `auto_resume_refused`).
 * @property {number|null} next_at - When the reconcile sweep re-arms the
 * resume; null for a `closed`/`permanent` refusal, which is never retried.
 */
/**
 * @typedef {Object} AttemptWithdrawal
 * @property {number} at - Epoch ms of the ✕.
 * @property {string} from_status - The attempt status the ✕ found.
 * @property {string|null} from_cause - The attempt cause the ✕ found.
 */
/**
 * @typedef {import('../limit-policy-settings.js').ProviderLimitPolicy} ProviderLimitPolicy
 */
/**
 * @typedef {Object} ProviderTarget
 * @property {string} [target_id] - Global target identity; absent on an
 * account-unresolved target, which never leaves its workspace.
 * @property {string} [origin] - The workspace that first observed a global
 * target.
 * @property {'outage'|'usage_limit'} kind
 * @property {string} model
 * @property {string|null} account
 * @property {string} detail
 * @property {string} last_error
 * @property {number|null} resets_at
 * @property {number} rearm_count
 * @property {string[]} attempt_ids
 * @property {'none'|'unconfigured'|'disabled'|null} [auto_switch]
 * @property {number|null} [switch_ready_at]
 * @property {string|null} [switch_ready_account]
 * @property {number|null} [next_probe_at] - When the prober next touches this
 * target. Durable rather than timer-local because the held tile shows it: an
 * in-memory deadline reads as absent for every viewer after a restart. * @property {string} [limit_kind] - The bridge manifest's limit kind of a
 * delegated Codex leaf (UI-3ozw), e.g. `workspace_credits`; absent when the
 * observation named none.
 */
/**
 * @typedef {Object} ProviderHold
 * @property {number} since
 * @property {number} generation
 * @property {ProviderTarget[]} targets
 */
/**
 * @typedef {'live_preempt'|'wait_follow'|'wait_release'} AutoResumeOrigin
 */
/**
 * @typedef {Object} AutoResumePending
 * @property {string} attempt_id
 * @property {number} generation
 * @property {string|null} account
 * @property {'provider_outage'|'account_switch'} kind
 * @property {string} [agy_account_key] - The verified slot for an isolated agy continuation.
 * @property {AutoResumeOrigin} [origin] - `wait_follow`/`wait_release` mark a
 * wait-mode receipt (UI-np4t §4.3): its consumption resolves the account and
 * the dispatch gate first, so the marker and `held_account` must survive a
 * reload.
 * @property {string} [switched_from]
 * @property {string} [held_account] - The account a marked wait receipt's
 * attempt was waiting on.
 * @property {true} [account_removed] - The old account was absent from its runner's catalog.
 */
/**
 * @typedef {Object} RepoOperationMigrationResult
 * @property {string} bead_id
 * @property {string} from_step - Legacy cleanup step the record failed at.
 * @property {string} from_reason - Legacy failure reason, kept verbatim.
 * @property {string|null} subject_sha - Canonical subject SHA proven contained
 * in the fetched remote base tip.
 * @property {'merge_sha'|'head_sha'|null} subject_source
 * @property {string|null} target_base
 * @property {string} disposition - What the migration decided (master spec §11).
 * @property {string|null} reason - Why a `legacy_manual` record was preserved.
 * @property {Record<string, unknown>|null} evidence - Retired-provider status
 * snapshot read once during the migration, when one was read.
 * @property {number} at
 */
/**
 * @typedef {Object} RepoOperationMigration
 * @property {number} version - Migration schema version.
 * @property {number} at
 * @property {Record<string, RepoOperationMigrationResult>} results
 */
/**
 * @typedef {Object} PostMergeJobRecord
 * @property {'intent'|'applied'|'superseded'} state - `intent` is written BEFORE the script
 * is spawned and `applied` only after terminal success plus the tracked-clean
 * readback, so an interruption is always readable as "outcome unknown" rather
 * than as a completed application.
 * @property {string} operation_id - The kind `job` RepoOperation this ledger
 * entry currently names. A retry that re-records swaps it in the SAME mutation
 * that keeps the entry an `intent`.
 * @property {string} repo_id
 * @property {number} at
 * @property {{ key: string, operation_id: string }|null} replaces
 * @property {{ key: string, operation_id: string }|null} repair
 * @property {'pass'|'skip'} [forced] - A person settled this job without a
 * successful run (worker-force-api §3); only a new `run` request runs it.
 */
/**
 * @import {ResourceWait} from '../../types/worker-resources.js'
 * @typedef {{repo_id:string, request_id:string, operation_id:string, placement:'front'|'normal', notices?:import('./manual-deploy-notifications.js').Notices, order:number, requested_at:number, execution_id:string|null, cancelled_at?:number, failure?:string,resource_wait?:ResourceWait,pressure_wait_ms?:number,pressure_reason?:string, forced?:true, failed_target_sha?:string}} ManualDeployRequest
 * - `forced` goes ahead of a deployment whose end nobody confirmed, once the
 * deploy lock is free (worker-force-api §3 `run`). `failed_target_sha` is the
 * commit of the deployment it runs again; a base without it is not deployed.
 */
/**
 * @typedef {Object} RepoOperation
 * @property {Record<string,import('./pr-failure-skip.js').FailureSkip & {at:number, merge_rejected?:true}>} [pr_skips]
 * @property {number} [deploy_order] - Queue revision at prerecord, before which legacy records sort.
 * @property {string} [manual_request] - Receipt of a direct settings confirmation.
 * @property {ResourceWait} [resource_wait]
 * @property {number} [pressure_wait_ms]
 * @property {string} [pressure_reason]
 * @property {string} [covered_by] - The actual successful execution for an outstanding automatic delivery.
 * @property {NonNullable<ReturnType<typeof normalizeDeployRestart>>} [restart_evidence] - Later live service proof, separate from the original runner exit.
 * @property {NonNullable<ReturnType<typeof normalizeDeployEffect>>} [effect_evidence] - The deploy effect query that completed this deployment after its own run did not report success.
 * @property {FixWait} [fix_wait]
 * @property {number} [early_diagnosis_at]
 * @property {Record<string, number>} [coverage_resumed] - Per subject Bead,
 * when its row standing on this failed deploy was resumed once after a
 * succeeded deploy covered it (UI-8ufc); an entry spends that row's one
 * resume, and every other subject keeps its own.
 * @property {Record<string, {operation_id:string,attempt_id:string,target_sha:string,merged_sha:string}>} [subject_coverage]
 * @property {import('./force/records.js').ForcedResult} [forced] - A person
 * fixed the result of the whole operation (worker-force-api §3). `state` keeps
 * what the script really did, so nothing reads a forced pass as a success.
 * @property {Record<string, import('./force/records.js').ForcedResult>} [forced_subjects] -
 * The forced result of each Bead it applies to; only that Bead's own cleanup
 * reads it (`force/forced-links.js`).
 * @property {string} [force_request] - The forced `run` that created this
 * record, so a resent request finds it instead of running again.
 * @property {{ request_id: string, at: number }} [patched] - A `patch` changed
 * this record (worker-force-api §3). Until a real run ends on it, no other
 * work reads its success (`provenSuccess`).
 * @property {number} schema
 * @property {string} repo_id
 * @property {'verify'|'deploy'|'job'} kind
 * @property {{ bead_id: string, merged_sha: string }[]} subjects
 * @property {Record<string, import('./pr-verification-display.js').PrVerificationDisplay>} [pr_verifications]
 * @property {string} [followup_authority_id] - Still required for a launch recovered after restart.
 * @property {string} effective_base_sha
 * @property {string} target_base
 * @property {string|null} target_sha
 * @property {string|null} target_tree
 * @property {string|null} verify_head_sha
 * @property {'pre_merge'|'post_merge'} [verify_stage]
 * @property {true} [verify_turn_required] - A missing private PR receipt must stop even a recovered launch.
 * @property {'progress'|'total'} [timeout_mode] - Effective policy at registration, absent on legacy records.
 * @property {number} [timeout_ms]
 * @property {'cleanup_unconfirmed'|'deployment_unconfirmed'} [execution_hold]
 * @property {string} [hold_reason]
 * @property {number} [verify_wait_timeout_ms] - Pinned timeout only while awaiting first launch.
 * @property {string} [verify_wait_attempt_id] - Registration consumed before spawn, independently of a timeout.
 * @property {string[]} verify_head_shas
 * @property {string|null} deploy_worktree
 * @property {string} script_object_type
 * @property {string|null} script_path - Declared repo-relative script path, for
 * display alongside the pinned blob. Null on records written before it existed.
 * @property {string} script_mode
 * @property {string} script_blob_sha
 * @property {'queued'|'running'|'succeeded'|'failed'|'retry_pending'|'cancelled'} state
 * @property {'user_request'|'deploy_skipped'|'newer_verify'|'forced_interrupt'|'seat_wait_expired'} [cancellation_reason] - `forced_interrupt` is a run a forced request ended to go ahead of it (worker-force-api §2); it is never retried automatically.
 * `seat_wait_expired` is the hold of a verify whose check never got a seat ({@link heldForSeat}).
 * @property {{at: number, pid: number, started_at: number}} [cancel_request] - A person asked to stop this running invocation (pid, started_at bind it). It forbids the automatic script retry and survives settlement as evidence.
 * @property {true} [deploy_evidence_invalid] - Normalization lost evidence needed by deploy cards.
 * @property {import('./deploy-exclusion.js').DeployReceipt} [deploy_exclusion]
 * @property {number} [deploy_cleanup_finished_at] - Survives transfer of the completed attempt to its history.
 * @property {number} [deploy_launch_requested_at] - First spawn claimed, runner identity not yet recorded.
 * @property {string} attempt_id
 * @property {number} requested_at
 * @property {number|null} started_at
 * @property {number|null} finished_at
 * @property {{ pid: number, pgid: number, started_at: number }|null} process_identity
 * @property {string|null} log_path
 * @property {string|null} log_digest
 * @property {number|null} exit_code
 * @property {string|null} signal
 * @property {{ code: string, fingerprint: string, detail: string, interrupted: boolean, summary?: string, evidence_confirmed?: boolean, fetch_failure?: 'timeout'|'nonzero', elapsed_ms?: number, readback_instance?:string, failed_files?: { file: string, error: string }[] }|null} failure
 * `summary` is the one line the failing script printed (2026-08-28
 * worker-record-timeline spec §6 row 2), extracted once by the coordinator;
 * absent when the run left no readable output. `failed_files` names the files
 * that also failed when a judged check ran each of them alone.
 * @property {{ first_failure: RepoOperation['failure'], first_fingerprint: string|null, first_failed_at: number|null, consumed_key: [string, string, string]|null, absorbed: { first_failure: NonNullable<RepoOperation['failure']>, first_fingerprint: string, at: number }|null, outcome: 'pending'|'consumed'|'not_applicable'|'absorbed', blocked_reason: string|null }|null} retry
 * @property {string|null} superseded_by
 * @property {string} [retry_of] - The failed record this one re-runs on a
 * person's cleanup retry (UI-btsr §3.2), and part of its operation id. Absent
 * on every other record, so their ids and shapes stay as they were.
 * @property {string} [resubmit_id] - What one person's retry of a check held
 * for a seat ({@link heldForSeat}) is known by. The common runner opens the
 * held request for a value once, so a recovery that sends it again opens
 * nothing.
 * @property {'base_only'} [target] - A verify of the pinned base alone, with no
 * PR head squashed in (UI-ty6k §3 결정 2). Absent on every other record.
 * @property {RepoOperationRecovery} [recovery]
 * @property {'automatic'|'manual'} source - Who asked for this operation. Every
 * record the Worker creates by itself is `automatic`; `manual` is the 검증 실행 or 배포 실행
 * click (UI-s582 §3). Legacy records normalize to `automatic`.
 * @property {number|null} manual_run_id - The per-workspace sequence value this
 * MANUAL run was issued, and part of its operation id. Null on every automatic
 * record.
 * @property {true} [auto_proceed] - A failure conversation's `자동 진행` line
 * requested this rerun (UI-19sj §3.5), not a person's click: `source` keeps
 * the run's lane, and this marks that no person asked for it. Absent on every
 * other record.
 * @property {{ at: number, by: string }|null} dismissed - A human acknowledged
 * this failed row (UI-q0uy §4.6-2). NOT a state transition: the row stays
 * `failed` and auditable, and only the 해결 필요 tally leaves it out. On a held
 * row it says a person cleared the last Bead on it ({@link heldWithoutBead}).
 * @property {{ target_at: number, consumed_at: number|null }} [failure_notice] -
 * The once-per-failure conversation mark of a manual operation (UI-jbl1 §3.1):
 * `target_at` is written in the same write that makes the record `failed`,
 * `consumed_at` before the one notification and automatic conversation. A
 * failed record without it — every record written before this field — reads
 * as already consumed. An automatic `[deploy]` record that settled on the
 * exit-75 `condition_wait` carries the same mark (dotfiles-rnyd9): the chain
 * head's is the once-per-chain mark spent when the recheck deadline passes.
 * Every other terminal `[deploy]` failure carries it as well (UI-1fss §4.1):
 * a quick_fix landing whose deploy failed spends it before its one
 * notification and automatic conversation. `incidents.js` also reads an
 * unconsumed mark as "no person was asked" when it judges a run transient.
 * @property {number} [wait_notice_at] - When the one wait notification of a
 * `condition_wait` chain was claimed (dotfiles-rnyd9
 * `first_exit_75_notification`), on the chain head. Absent until then, so a
 * restart or a re-settlement of the same run sends nothing again. A verify held
 * for a seat claims its one notice here too.
 */
/**
 * @typedef {Object} DiscardOperation
 * @property {string} operation_id
 * @property {string} bead_id
 * @property {string|null} attempt_id
 * @property {'discard'|'stale_work_backup_fresh'} kind
 * @property {number} requested_at
 * @property {'undecided'|'unmerged'|'merged_revert'} mode
 * @property {string} phase
 * @property {{ pid: number, pgid: number, started_at: number }|null} process_identity
 * @property {Record<string, unknown>} source_snapshot
 * @property {{ path: string, manifest_sha256: string, verified_at: number }|null} backup
 * @property {Record<string, unknown>|null} original_pr
 * @property {Record<string, unknown>|null} revert_pr
 * @property {Record<string, unknown>} receipts
 * @property {string|null} last_error
 * @property {number} [failed_at] - When `last_error` was last recorded
 * (UI-8ufc): a fix Bead observed for this failure must be newer.
 * @property {number|null} abandoned_at
 * @property {'continued'|'gone'|'recycled'|null} abandon_resume
 */
/**
 * One member of the sequential merge queue (UI-5v7d §1).
 *
 * @typedef {Object} MergeQueueEntry
 * @property {string} bead_id - The `pr_wait` bead awaiting its merge turn.
 * @property {number} resolution_rounds - How many conflict-resolution rounds
 * this item has already consumed. Persisted so the 2-round cap survives the
 * deploy restart a merge can trigger.
 * @property {number} rebase_rounds - How many QUEUE-CAUSED re-conflicts this
 * item has absorbed (UI-p49g §3.2). A session that resolved correctly against
 * the base it was dispatched on is not charged a resolution round when a later
 * merge moves that base under it; this counter bounds that forgiveness so the
 * forgiven case cannot call sessions forever.
 * @property {ResolutionWait|InvalidResolutionWait|null} resolution - Durable
 * binding between this queue item and one exact conflict-resolution attempt.
 * @property {{ subject_bead_id: string, mismatch: Record<string, unknown>, continuation: 'prior_session'|'fresh_current'|null, decision_token: Record<string, unknown>|null }|null} [continuation_action]
 * @property {MergeAuthority|null} [authority]
 * @property {MergeHold|null} [hold] - Why the merge gate is holding this item
 * (UI-d7fy §3.3). A hold is NOT a failure: the authority stays, the item keeps
 * its slot, nothing is dequeued or terminalized, and every `kick()` re-runs the
 * gate on it. Absent on an item the gate has never held.
 * A cross-runner resolver decision that must survive restart.
 * @property {ReviewDispatchClaim} [review_dispatch] - The one review lineage
 * this row has already spent on a head (2026-08-28 auto-review-dispatch spec
 * §3.1). Absent on every legacy `queue.json` and on any row the queue has never
 * dispatched or clicked a review session for.
 * @property {string} [review_enrolled_head_sha] - Observed head at automatic
 * enrollment for a review hold, available even before the first gate turn.
 */
/**
 * One durable "this head has had its review lineage" claim (2026-08-28
 * auto-review-dispatch spec §3.1). It belongs to the LINEAGE, not to the
 * trigger: a click session and an automatic dispatch write the same claim, so
 * neither can follow the other at the same head.
 *
 * @typedef {Object} ReviewDispatchClaim
 * @property {string|null} head_sha - The head the claim was taken on (lowercase
 * 40hex). Moved by the §5.2 rule on exhaustion; `null` means "final head
 * undetermined — no automatic dispatch at ANY head" (fail-closed).
 * @property {string} attempt_id - The `review_session` attempt of that lineage.
 * @property {'active'|'exhausted'} state
 * @property {number} at - When the claim last changed state.
 */
/**
 * @typedef {Object} MergeAuthority
 * @property {DirectMergePin} [direct]
 * @property {string} id
 * @property {'manual'|'automatic'|'auto_reverify'} source
 * @property {ReverifyBasis} [reverify]
 * @property {string} [reverify_base_sha]
 * @property {number} granted_at
 * @property {number} [clicked_at] - When the `[머지]` click that last asked for
 * this authority ARRIVED, before its identity probe ran (UI-6i6ws). A failed
 * pre-merge verify that ended before it is the one the person could see, so
 * it alone is re-run; a re-click on the same authority moves it.
 * @property {string} requested_head_sha
 * @property {string} target_base
 * @property {'lane'} [via] - PROVENANCE only (UI-jaua §5.4): which non-click
 * path asked for this manual authority. `manual` stays the one source — the
 * continuation judgment reads `source` and nothing else — so this field can
 * never change whether an item proceeds. Absent means the ordinary click, which
 * is what every legacy `queue.json` round-trips to.
 */
/**
 * One merge-gate hold (UI-d7fy §3.3).
 *
 * @typedef {Object} MergeHold
 * @property {string} reason - The gate verdict holding the item, verbatim
 * (`review_receipt_missing` / `review_receipt_stale` /
 * `review_receipt_undetermined`).
 * @property {string} head_sha - The head the verdict was taken on, or `''`
 * when the refusal carried none.
 * @property {number} since - When THIS reason started holding the item. A
 * refresh that reports the same reason keeps the original timestamp; a
 * different reason restarts it.
 * @property {'slot'|null} [auto_review_wait] - Why no automatic review session
 * was dispatched for this hold (2026-08-28 auto-review-dispatch spec §3.1):
 * `'slot'` is ADR 0015's workspace slot fence. Absent means nothing is waiting,
 * which is what every legacy hold round-trips to.
 * @property {string} [failure_class] - A GitHub hold's last failure class
 * (`network` / `rate_limit` / `auth` / `unknown`, UI-aui8 §3.3). Absent on
 * every review hold and every legacy hold.
 * @property {string} [wait_point] - A GitHub hold's last failure point
 * (`gate_read` / `verify_recheck` / `merge_command` / `merge_confirm` /
 * `resolution`, UI-aui8 §3.2).
 * @property {number} [notified_at] - When the hold's one Discord notification
 * was claimed (UI-aui8 §3.8) — written BEFORE the send, so a restart never
 * sends it twice.
 * @property {LostBaseUpdate} [base_update] - The base update whose answer was
 * lost (UI-aui8 §3.2), kept until an observation decides whether it applied.
 */
/**
 * The head and base a queue-owned base update was sent for when its answer
 * never came back (UI-aui8 §3.2).
 *
 * @typedef {Object} LostBaseUpdate
 * @property {string} head_sha
 * @property {string|null} base_ref
 */
/**
 * @typedef {'waiting'|'yielded'|'ready'} ResolutionWaitState
 */
/**
 * @typedef {Object} ResolutionWait
 * @property {string} attempt_id
 * @property {string} subject_bead_id
 * @property {number} deadline_at
 * @property {ResolutionWaitState} state
 * @property {number|null} yielded_at
 * @property {number|null} settled_at
 * @property {string} dispatch_head_sha - The PR head the queue APPROVED and
 * dispatched this resolution against (UI-p49g §3.1). Read back when the item
 * returns dirty, to tell a session that pushed nothing from one whose push was
 * overtaken by a base that moved. A legacy record reads `''`, which the charge
 * judgment treats as unreadable and therefore chargeable.
 * @property {string} base_ref - The PR base branch at dispatch.
 * @property {string} head_ref - The PR head branch at dispatch.
 */
/**
 * Canonical fail-closed marker for a persisted non-null resolution record that
 * cannot safely be interpreted as an attempt binding.
 *
 * @typedef {Object} InvalidResolutionWait
 * @property {'invalid'} state
 * @property {'resolution_wait_invalid'} reason
 */
/**
 * One auto-merge exclusion record (UI-yk55 §3.2).
 *
 * @typedef {Object} MergeSkip
 * @property {string} head_sha - The head SHA OBSERVED when the driver gave up.
 * The exclusion holds only while the branch still points there; a different head
 * means someone (a resolution session, a human) moved it, and the row becomes a
 * candidate again.
 * @property {string} reason - The driver's own skip vocabulary, so the row can
 * say WHY it is being passed over with the same words the failure badge uses.
 * @property {number} at - Epoch ms of the disposition.
 */
/**
 * One merge shelf record (UI-sd12 §3.1). The key's presence is the whole
 * fact; `at` only says when the person shelved the row.
 *
 * @typedef {Object} MergeShelf
 * @property {number} at - Epoch ms of the [보관] click.
 * @property {'merge_decision'} [source] - Written by the Worker because the
 * user still has to decide this merge (UI-yvny §3), and lifted by it once the
 * issue asks for no decision any more. Absent on a person's own shelf, which
 * only a person lifts. A server that predates the field reads every shelf as a
 * person's, so a rollback keeps the merge held.
 */
/**
 * A person's decision to leave one PR to automatic merge (UI-yvny §3). It
 * speaks for that PR whatever is pushed to it, and for no other.
 *
 * @typedef {Object} MergeRelease
 * @property {string} pr_url
 * @property {number} at
 */
/**
 * @typedef {'gating'|'holding'|'merging'|'cleaning'|'waiting_metadata'|'reviewing'|'retrying'|'waiting_followup'|'paused'|'needs_human'|'completed'} CompletionPhase
 */
/**
 * @typedef {Object} CompletionSubject
 * @property {'root'} role - The completion subject is always the root PR now
 * that the post-merge repair lane is retired (UI-8w4t §2); the field stays so
 * the `completion_status` projection keeps one stable shape.
 * @property {string} bead_id
 * @property {string|null} pr_url
 * @property {string|null} head_sha
 * @property {string|null} base_sha
 * @property {string|null} merged_sha
 */
/**
 * @typedef {Object} CompletionFailureKey
 * @property {string} stage
 * @property {string} reason
 * @property {string} subject_sha
 * @property {string} base_sha
 * @property {string} result_digest
 */
/**
 * @typedef {Object} CompletionOperation
 * @property {string} op_id
 * @property {'merge_subject'|'retry_cleanup'} kind
 * @property {CompletionFailureKey} failure_key
 * @property {string|null} attempt_id
 * @property {'prepared'|'dispatched'|'observed'|'consumed'} status
 */
/**
 * @typedef {Object} CompletionTerminal
 * @property {string} reason
 * @property {string} stage
 * @property {CompletionFailureKey|null} failure_key
 * @property {string|null} evidence
 * @property {string|null} log_path
 * @property {string|null} op_id - The RepoOperation this failure belongs to,
 * or null when the stop happened before any operation ran (UI-8w4t §4).
 * @property {number|null} comment_at - Epoch ms the Bead failure comment was
 * claimed for this `(op_id, failure_key)`. Durable BEFORE the comment goes out,
 * so a lost call is never rewritten and a re-click never duplicates it.
 * @property {number} at
 */
/**
 * @typedef {CompletionTerminal & { resumed_at: number }} CompletionResumedTerminal
 */
/**
 * What a CALLER hands {@link createQueueStore} — the two UI-8w4t fields are
 * optional on the way in and always present on the durable record, so a writer
 * with no operation and no comment claim does not have to say so twice.
 *
 * @typedef {Omit<CompletionTerminal, 'op_id'|'comment_at'> & { op_id?: string|null, comment_at?: number|null }} CompletionTerminalInput
 */
/**
 * The durable inputs one automatic resolution attempt re-runs its original
 * effect with (UI-hk74 §3 second table). Every field is nullable because the
 * five retry families need different subsets and a class that needs none still
 * carries the record: an absent key and a null key must not read differently
 * after a restart.
 *
 * @typedef {Object} CompletionAutoResolutionOp
 * @property {string|null} completion_op_id - `op_id` of the operation that
 * failed, preserved because {@link CompletionIntent.active_op} may settle
 * independently.
 * @property {CompletionFailureKey|null} failure_key
 * @property {{ continuation: 'prior_session'|'fresh_current', decision_token: string }|null} continuation
 * @property {string|null} continuation_mismatch
 * @property {string|null} operation_id - RepoOperation superseded by a verify
 * re-run.
 * @property {string|null} head_sha
 * @property {string|null} base_sha
 * @property {string|null} merged_sha
 * @property {string|null} cleanup_cursor
 */
/**
 * Non-terminal automatic resolution state (UI-hk74 §4). Present ONLY while the
 * intent sits in the phase its `class` names; every other phase drops it, so a
 * stale record can never grant a second budget.
 *
 * @typedef {Object} CompletionAutoResolution
 * @property {'metadata_watch'|'auto_review'|'retry'|'base_red_followup'} class
 * @property {string} origin_reason - The full terminal reason string that would
 * have been recorded had the failure terminalized.
 * @property {string} origin_stage
 * @property {CompletionPhase} return_phase - Where a successful resolution
 * returns the saga.
 * @property {number} attempts
 * @property {number|null} next_at - `retry` only.
 * @property {string|null} last_error
 * @property {CompletionAutoResolutionOp} op
 */
/**
 * @typedef {Object} CompletionHold
 * @property {'pre_merge_hold'} class
 * @property {'verify_failure'} cause
 * @property {string} reason
 * @property {string|null} summary
 * @property {string|null} operation_id
 * @property {string|null} log_path
 * @property {string|null} head_sha
 * @property {string|null} base_sha
 * @property {number} at
 * @property {number|null} comment_at
 * @property {string} [verify_repair] - Unattended repair outcome shown with the hold.
 */
/**
 * One pre-merge verify wait on a red base (UI-ty6k §4, contract
 * `failure_classes.pre_merge_wait`). `stage` is `base_verifying` while the
 * PR-less base verify runs and `waiting` once the base failed too; `outcome`
 * is `base_moved` only after the linked follow-ups settled on a moved base, so
 * the one re-verify's hold can name why it failed.
 *
 * @typedef {Object} CompletionFollowupWait
 * @property {string} head_sha
 * @property {string} base_sha - The base the PR and the base-only verify failed on.
 * @property {string[]} links - The live same-rig follow-up Bead ids waited on.
 * @property {string|null} base_op_id - The base-only verify RepoOperation.
 * @property {number} at
 * @property {number|null} deadline_at - Null until the base-only verify failed.
 * @property {'base_verifying'|'waiting'} stage
 * @property {'base_moved'|null} outcome
 * @property {true} [declared] - A manual link was present when this wait began.
 * @property {{repo_id:string,pr_number:number,authority_id:string,operation_id:string|null,duplicate?:string}} [recheck]
 * @property {ReverifyPair} [reverify_pair] - The auto-reverify item that
 * entered `base_verifying` before its merge-queue slot was released.
 * @property {true} [from_hold] - Entered from a verify-failure hold through a
 * linked follow-up (UI-nqbx §4.1); absent for the pre-hold wait.
 */
/**
 * A spent red-base wait pair. `links` is kept only for a wait entered from a
 * hold, so a result line naming one of them stays acceptable after the wait
 * ended (UI-nqbx §4.2).
 *
 * @typedef {Object} CompletionFollowupWaitPair
 * @property {string|null} pr_url
 * @property {string} head_sha
 * @property {string[]} [links]
 * @property {number} [returned_wait_at] - The original wait's timestamp, independent of job ids.
 */
/**
 * A pending hold-return conversation request (UI-nqbx §4.3): the wait entered
 * from a hold ended in a hold again, and the return conversation launches once
 * the row's earlier conversation window is gone.
 *
 * @typedef {Object} CompletionHoldReturn
 * @property {string|null} pr_url
 * @property {string} head_sha
 * @property {number} requested_at
 * @property {true} [entry] - First conversation for this held PR/head.
 */
/**
 * The last post-merge cleanup stop of this root. `cleanup_failed` is dropped
 * when the row lands and never covers an external PR the lane does not hold;
 * this record outlives both, so a late landing can still be explained.
 *
 * @typedef {Object} CompletionCleanupFailure
 * @property {string} step
 * @property {string} reason
 * @property {string|null} detail - The error text behind `reason`.
 * @property {number} at
 */
/**
 * @typedef {Object} CompletionIntent
 * @property {Record<string,any>} [worker_decision]
 * @property {Record<string,any>[]} [verification_progress]
 * @property {string} target_base
 * @property {CompletionPhase} phase
 * @property {CompletionSubject} subject
 * @property {CompletionOperation|null} active_op
 * @property {string} [merge_head_sha] - The head pinned immediately before the merge effect.
 * @property {CompletionHold|null} hold
 * @property {Array<{ pr_url: string|null, head_sha: string }>} [hold_launches] -
 * The (PR, held head) pairs a verify-failure hold already opened its automatic
 * conversation for (UI-gske §3.5). Kept apart from `hold`, which a subject
 * change clears, so a head that comes back (A→B→A) or a restart never opens a
 * second one; absent until the first launch.
 * @property {CompletionFollowupWait} [followup_wait] - The red-base wait of the
 * current head; absent outside it.
 * @property {ReverifyUse[]} [reverify_uses]
 * @property {ReverifyResult[]} [reverify_results]
 * @property {CompletionFollowupWaitPair[]} [followup_waits] -
 * The (PR, head) pairs that already entered a red-base wait (contract
 * `once_per: [pr, head_sha]`). Kept apart from `followup_wait`, which a hold or
 * a new head clears; absent until the first wait.
 * @property {Array<{ pr_url: string|null, head_sha: string }>} [hold_exit_notices] -
 * The (PR, head) pairs whose hold-entered wait already announced its return to
 * the hold (UI-nqbx §4.3); counted apart from the hold entry itself.
 * @property {CompletionHoldReturn} [hold_return] - The return conversation
 * still owed; absent when none is pending.
 * @property {true} [session_pr] - Root delivered by a session without a source attempt.
 * @property {CompletionCleanupFailure} [cleanup_failure] - Absent until a
 * cleanup of this root stops; evidence only, no decision reads it.
 * @property {CompletionTerminal|null} terminal_reason
 * @property {CompletionAutoResolution|null} auto_resolution
 * @property {CompletionAutoResolution|null} paused_resolution - The resolution
 * parked by an `auto_merge` OFF boundary, restored verbatim on resume so a
 * pause never refunds the retry budget.
 * @property {CompletionResumedTerminal} [resumed_terminal]
 * @property {ConflictRecovery[]} [conflict_recoveries]
 * @property {MergeRetry} [merge_retry] - Absent until a merge of this root was
 * refused before its command was sent.
 */
/**
 * The one deadline of the merge refusals a root met before any command was
 * sent (UI-yvny §4). It belongs to one commit, starts at the first refusal and
 * outlives a restart. `spent_ms` holds what earlier stretches used up; `since`
 * is null while the root waits by a rule of its own.
 *
 * @typedef {Object} MergeRetry
 * @property {string} head_sha
 * @property {string} reason - The last refusal.
 * @property {number} spent_ms
 * @property {number|null} since
 * @property {number} next_at - When the next round may start.
 */
/**
 * @typedef {{origin_attempt_id:string, head_sha:string, base_sha:string, at:number, hold:CompletionHold|null, op:CompletionOperation|null}} ConflictRecovery
 */
/**
 * @typedef {Object} QueueOpResult
 * @property {{removed:string[], skipped:string[], remaining:number}} [batch]
 * @property {boolean} ok - True when the mutation was applied.
 * @property {boolean} conflict - True when rejected by a revision mismatch.
 * @property {Queue} queue - Current snapshot (new on success, unchanged else).
 * @property {string} [reason] - Why a non-conflict rejection happened, for the
 * ops that distinguish causes; absent when there is nothing to distinguish.
 * @property {string[]} [cancelled_attempt_ids] - Sessions the same write
 * settled, for the caller that still owes their processes a stop (UI-d7fy
 * §5.6).
 * @property {boolean} [noticed] - The hold write also claimed the one return
 * notice of a hold-entered wait (UI-nqbx §4.3).
 */
import nodeCrypto from 'node:crypto';
import nodeFs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  isImplementationAttempt,
  isWithdrawnAttempt
} from '../../app/utils/active-attempts.js';
import { SEAT_WAIT_EXPIRED } from '../../app/utils/failure-sentences.js';
import {
  GITHUB_FAILURE_CLASS_LABELS,
  GITHUB_WAIT_POINT_LABELS,
  isGithubHold
} from '../../app/utils/github-wait.js';
import { waitingOrders } from '../../app/utils/placement/relocation.js';
import {
  defaultProviderLimitPolicy,
  mergeSwitchPolicyPatch,
  normalizeProviderLimitPolicyEntry,
  providerLimitPolicyPatchError
} from '../limit-policy-settings.js';
import { debug } from '../logging.js';
import { isPlacementStrategy, placementStrategy } from '../placement/wire.js';
import { createUnhandledFailurePredicate } from './attempt-failure.js';
import { writeAttemptPrompts } from './attempt-prompts.js';
import {
  AUTHORING_VERSION,
  RESOLVE_VERSION,
  authoringId,
  authoringOpening,
  authoringOrigin,
  authoringVerification,
  isNoProgressStop,
  resolveOpening
} from './authoring-evidence.js';
/** @import { AuthoringOpening, AuthoringOrigin, AuthoringVerification, ResolveOpening } from './authoring-evidence.js' */
import {
  isProviderUsageLimitCause,
  isProviderUsageLimitDetail
} from './claude-hub-continuation.js';
import { normalizeCodexChildren } from './codex-children/normalize.js';
import { observeCodexChildren } from './codex-children/reader.js';
import { executionKey, roleEvidence } from './compare-evidence-store.js';
// The `needs_human` vocabulary is the KERNEL's (UI-5ym8 §7), so the store
// consumes it rather than re-stating it. This is a module cycle —
// `completion-intent.js` imports two constants back from here — and it is safe
// only because neither side touches the other's bindings at module-evaluation
// time. Nothing here may move a use of this import to the top level.
import { migrateStoredNeedsHumanReason } from './completion-intent.js';
import {
  AUTO_REVIEW_HOLD_REASONS,
  REVIEW_HOLD_REASONS,
  completionReviewWaitReason
} from './completion-wait-reason.js';
import { recoveredSharedRefusal } from './continuation-refusal.js';
import { TRANSIENT_ADMISSION_REASONS } from './continuation-refusal.js';
import {
  finalizeDelegationSessions,
  normalizeDelegationSessions,
  readAttemptDelegationStreams
} from './delegation-monitor.js';
import { discardOperationActive } from './discard-phase.js';
import { errorDetail } from './error-detail.js';
import {
  BEAD_APPLY_KEYS,
  ORCHESTRATION_KEYS,
  QUICK_FIX_ORCHESTRATION_KEYS,
  execSettingEnums,
  normalizeAppliesTo,
  validateExecSpeeds
} from './exec-enums.js';
import {
  ATTEMPT_FAILURE_RESUME_MAX,
  failedEventWords,
  failedFiles
} from './failure-class.js';
import { forcedForAnotherMerge, provenSuccess } from './force/forced-links.js';
import { applyForcePatch } from './force/patch.js';
import {
  droppedPrMatches,
  forcedRunId,
  normalizeDroppedPrs,
  normalizeForcePatches,
  normalizeForceRequests,
  normalizeForcedResult,
  normalizeForcedSubjects,
  normalizeProcessUnconfirmed,
  normalizeReviewWaivers,
  normalizeUnconfirmedAcceptances,
  pruneForceRequests
} from './force/records.js';
import { isWaivableReviewHold } from './force/review-waiver.js';
import { foreignHandoffRearmCause } from './foreign-handoff.js';
import { hubWindowPending } from './hub-attempt.js';
import { correctHubRetryHistory } from './hub-retry-history.js';
import {
  isImplementationSource,
  latestImplementationSources
} from './implementation-attempt.js';
import { mutualWait, orderLaneByBlocks, settleSeats } from './lane-order.js';
import { normalizeNotices } from './manual-deploy-notifications.js';
import { samePullRequest } from './merge-gate.js';
import { matchingRepairHandoffs } from './operation-recovery.js';
import { ORCHESTRATION_MODEL_FALLBACK } from './policy.js';
import { cleanupSkip, isFailureSkip } from './pr-failure-skip.js';
import {
  createProviderHoldStore,
  effectiveProviderHolds,
  providerTargetScope
} from './provider-holds.js';
import {
  createActionHistory,
  mergeRevocationKeys,
  targetKeys
} from './queue-actions.js';
import {
  RETRY_MAX,
  normalizeRetryState,
  reduceRetryState
} from './queue-hold.js';
import {
  cancelBatchTarget,
  readBatchJournal,
  reconcileBatchChanges
} from './queue-placement-batch-records.js';
import {
  captureLinks,
  finishResolution,
  normalizeResolutions,
  resolutionMatches,
  threadEvent
} from './repo-resolution.js';
import {
  normalizeRequestOrigin,
  pendingRequestIds,
  validRequestRef
} from './request-origin.js';
import {
  CODEX_FAMILIES,
  isCodexPinnedName,
  modelRunner
} from './runner-catalog.js';
import { runtimeCatalog } from './runner/index.js';
import { normalizeModelObservations } from './runner/model-observation.js';
import {
  INQUIRY_TRANSITIONS,
  isOpenInquiry,
  normalizeSessionInquiries
} from './session-inquiry/contract.js';
import {
  hasSessionObservation,
  readTerminalObservation
} from './session-observation.js';
import { sharedAcceptanceBound } from './shared-design.js';
import { normalizeStartupWait } from './startup-wait.js';
import {
  attemptRecordPath,
  beadsRootDir,
  queueFilePath
} from './state-paths.js';
import { recoverConversationOpening } from './tmux-launcher.js';
import {
  consumeUsageReceiptFiles,
  normalizeUsageLegs,
  readAttemptUsageReceipts
} from './usage-receipts.js';
import {
  reservedProgress,
  verificationProgress
} from './verification-progress.js';
import { WAIT_LIMIT_MS, pressureWait } from './verification-records.js';
import { isWorkerClaimActor, owesClaimRelease } from './worker-claim.js';

/**
 * @typedef {{ pr_url: string, head_sha: string, operation_id?: string, related_sha256?:string }} ReverifyPair
 * @typedef {ReverifyPair & { operation_id: string, script_path: string, script_blob_sha: string, comparisons: string[] }} ReverifyBasis
 * @typedef {ReverifyPair & { used_at: number, line: string }} ReverifyUse
 * @typedef {ReverifyPair & { outcome: 'held'|'cancelled'|'merged', at: number }} ReverifyResult
 */

export const AUTO_REVERIFY = 'auto_reverify';
export const AUTO_REVERIFY_CANCELLED = '자동 재검증 취소';

/**
 * @param {{ pr_url: string|null, head_sha: string|null }} left
 * @param {ReverifyPair} right
 */
export function sameReverifyPair(left, right) {
  return left.pr_url === right.pr_url && left.head_sha === right.head_sha;
}

/**
 * @param {ReverifyPair} item
 * @param {ReverifyPair} basis
 */
export function sameReverifyRound(item, basis) {
  return (
    sameReverifyPair(item, basis) &&
    (!basis.related_sha256 ||
      (item.operation_id === basis.operation_id &&
        item.related_sha256 === basis.related_sha256))
  );
}

/** @param {ReverifyPair} basis */
function reverifyKey(basis) {
  return {
    pr_url: basis.pr_url,
    head_sha: basis.head_sha,
    ...(basis.related_sha256
      ? {
          operation_id: basis.operation_id,
          related_sha256: basis.related_sha256
        }
      : {})
  };
}

/**
 * @param {CompletionIntent|undefined} intent
 * @param {ReverifyBasis} basis
 */
export function reverifyHoldMatches(intent, basis) {
  return (
    intent?.phase === 'holding' &&
    intent.subject.role === 'root' &&
    sameReverifyPair(intent.subject, basis) &&
    intent.hold?.head_sha === basis.head_sha &&
    intent.hold.cause === 'verify_failure' &&
    intent.hold.operation_id === basis.operation_id
  );
}

/**
 * @param {Queue} queue
 * @param {string} bead_id
 */
export function reverifyAuthority(queue, bead_id) {
  const authority = queue.merge_queue.find(
    (entry) => entry.bead_id === bead_id
  )?.authority;
  return authority?.source === AUTO_REVERIFY && authority.reverify
    ? { ...authority, reverify: authority.reverify }
    : null;
}

/**
 * @param {Queue} queue
 * @param {string} bead_id
 * @param {ReverifyBasis} basis
 * @param {string} target_base
 * @param {number} granted_at
 * @param {string} authority_id
 * @param {string} [base_sha]
 */
function insertAutoReverify(
  queue,
  bead_id,
  basis,
  target_base,
  granted_at,
  authority_id,
  base_sha
) {
  return insertRunnableMergeEntry(queue, {
    bead_id,
    resolution_rounds: 0,
    rebase_rounds: 0,
    resolution: null,
    authority: {
      id: authority_id,
      source: AUTO_REVERIFY,
      granted_at,
      requested_head_sha: basis.head_sha,
      target_base,
      ...(base_sha ? { reverify_base_sha: base_sha } : {}),
      reverify: basis
    }
  });
}

/**
 * A queued duplicate is eligible only until the first attempt or handoff.
 *
 * @param {Queue} queue
 * @param {string} id
 */
export function untouchedFollowup(queue, id) {
  return (
    queue.queue.some((row) => row.bead_id === id) &&
    !queue.admission[id] &&
    !queue.completion_intents[id] &&
    !queue.lineages.some((row) => row.bead_id === id) &&
    !queue.followup_requests[id] &&
    !queue.merge_shelved[id] &&
    !queue.pr_wait.some((row) => row.bead_id === id) &&
    !queue.done.some((row) => row.bead_id === id) &&
    !queue.merge_queue.some((row) => row.bead_id === id) &&
    !Object.values(queue.attempts).some((attempt) => attempt.bead_id === id) &&
    !Object.values(queue.interactive_sessions).some(
      (session) => session.bead_id === id
    ) &&
    !Object.values(queue.discard_operations).some((item) => item.bead_id === id)
  );
}

/**
 * @param {Queue} queue
 * @param {string} id
 */
function permitsWaitReturn(queue, id) {
  const intent = queue.completion_intents[id];
  return (
    queue.auto_merge &&
    !queue.repo_ops_opt_out.verify &&
    !isMergeShelved(queue, id) &&
    !hasActiveDiscardOperation(queue, id) &&
    !queue.auto_merge_skips[id] &&
    !queue.pr_wait.some(
      (row) => row.bead_id === id && (row.merge_sha || row.cleanup_cursor)
    ) &&
    !Object.values(queue.attempts).some(
      (row) =>
        row.bead_id === id && !TERMINAL_ATTEMPT_STATUSES.has(String(row.status))
    ) &&
    !queue.cleanup_failed[id] &&
    !queue.verify_repairs[intent.subject.pr_url || '']?.reservation &&
    intent.subject.merged_sha === null &&
    enqueueMember(queue, id, intent.session_pr === true)
  );
}

/**
 * The follow-up return uses the merge gate's pinned reverify authority, but
 * never spends the separate same-commit flaky-failure allowance.
 *
 * @param {Queue} queue
 * @param {string} id
 * @param {number} at
 */
export function activeFollowupRecheck(queue, id, at) {
  const intent = queue.completion_intents[id];
  const wait = intent?.followup_wait;
  const claim = wait?.recheck;
  const authority = reverifyAuthority(queue, id);
  if (
    !claim ||
    !authority ||
    authority.id !== claim.authority_id ||
    wait.outcome !== 'base_moved' ||
    wait.stage !== 'waiting' ||
    wait.deadline_at === null ||
    at >= wait.deadline_at ||
    (intent.phase !== 'gating' && intent.phase !== 'merging') ||
    !permitsWaitReturn(queue, id) ||
    (claim.duplicate && !untouchedFollowup(queue, claim.duplicate)) ||
    authority.target_base !== intent.target_base ||
    authority.reverify_base_sha !== intent.subject.base_sha ||
    authority.reverify_base_sha === wait.base_sha ||
    authority.requested_head_sha !== wait.head_sha ||
    !sameReverifyPair(intent.subject, authority.reverify)
  ) {
    return null;
  }
  return { claim, authority };
}

/**
 * @param {Queue} queue
 * @param {string} id
 * @param {string|null|undefined} operation_id
 * @param {number} at
 */
export function followupRecheckPassed(queue, id, operation_id, at) {
  const active = activeFollowupRecheck(queue, id, at);
  if (!active || !operation_id || active.claim.operation_id !== operation_id) {
    return false;
  }
  const { claim, authority } = active;
  const op = queue.repo_operations[operation_id];
  const binding = op?.pr_verifications?.[id];
  return (
    !!binding &&
    binding.pr_url === authority.reverify.pr_url &&
    binding.pr_number === claim.pr_number &&
    binding.head_sha === authority.requested_head_sha &&
    op.repo_id === claim.repo_id &&
    op.source === 'automatic' &&
    op.kind === 'verify' &&
    op.verify_stage === 'pre_merge' &&
    !op.target &&
    op.target_base === authority.target_base &&
    op.effective_base_sha === authority.reverify_base_sha &&
    op.verify_head_shas.includes(binding.head_sha) &&
    isSha(op.target_tree) &&
    op.script_path === authority.reverify.script_path &&
    op.script_blob_sha === authority.reverify.script_blob_sha &&
    op.script_object_type === 'blob' &&
    op.script_mode === '100755' &&
    op.requested_at >= authority.granted_at &&
    op.started_at !== null &&
    op.finished_at !== null &&
    op.state === 'succeeded' &&
    op.exit_code === 0 &&
    !op.failure &&
    !op.signal &&
    !op.cancel_request &&
    !op.execution_hold &&
    !op.superseded_by
  );
}

/**
 * @param {unknown} value
 * @returns {ReverifyBasis|null}
 */
function normalizeReverifyBasis(value) {
  if (
    !isRecord(value) ||
    typeof value.pr_url !== 'string' ||
    !value.pr_url ||
    !isSha(value.head_sha) ||
    !isSha(value.script_blob_sha) ||
    typeof value.script_path !== 'string' ||
    !value.script_path ||
    typeof value.operation_id !== 'string' ||
    !value.operation_id ||
    !Array.isArray(value.comparisons) ||
    (value.related_sha256 === undefined
      ? !value.comparisons.length
      : typeof value.related_sha256 !== 'string' ||
        !/^[a-f0-9]{64}$/.test(value.related_sha256)) ||
    !value.comparisons.every((id) => typeof id === 'string' && id.length > 0)
  ) {
    return null;
  }
  return {
    pr_url: value.pr_url,
    head_sha: value.head_sha.toLowerCase(),
    operation_id: value.operation_id,
    ...(typeof value.related_sha256 === 'string'
      ? { related_sha256: value.related_sha256 }
      : {}),
    script_path: value.script_path,
    script_blob_sha: value.script_blob_sha.toLowerCase(),
    comparisons: value.comparisons.slice(0, 10)
  };
}

/**
 * @param {unknown} value
 * @returns {ReverifyPair|null}
 */
function normalizeReverifyPair(value) {
  return isRecord(value) &&
    typeof value.pr_url === 'string' &&
    value.pr_url &&
    isSha(value.head_sha)
    ? reverifyKey({
        pr_url: value.pr_url,
        head_sha: value.head_sha.toLowerCase(),
        ...(typeof value.operation_id === 'string' &&
        typeof value.related_sha256 === 'string' &&
        /^[a-f0-9]{64}$/.test(value.related_sha256)
          ? {
              operation_id: value.operation_id,
              related_sha256: value.related_sha256
            }
          : {})
      })
    : null;
}

/**
 * @param {unknown} value
 * @returns {ReverifyUse[]}
 */
function normalizeReverifyUses(value) {
  return Array.isArray(value)
    ? value.flatMap((item) => {
        const pair = normalizeReverifyPair(item);
        const at = finiteOrNull(item?.used_at);
        return pair && at !== null && typeof item.line === 'string'
          ? [{ ...pair, used_at: at, line: item.line }]
          : [];
      })
    : [];
}

/**
 * @param {unknown} value
 * @returns {ReverifyResult[]}
 */
function normalizeReverifyResults(value) {
  return Array.isArray(value)
    ? value.flatMap((item) => {
        const pair = normalizeReverifyPair(item);
        const at = finiteOrNull(item?.at);
        const outcome = item?.outcome;
        return pair &&
          at !== null &&
          (outcome === 'held' ||
            outcome === 'cancelled' ||
            outcome === 'merged')
          ? [{ ...pair, at, outcome }]
          : [];
      })
    : [];
}

const log = debug('worker:queue-store');

// 정렬 규칙은 하나다 (UI-jaua §4). 함수는 브라우저도 쓸 수 있게 `lane-order.js`가
// 소유하고, 이 모듈은 기존 소비자를 위해 같은 이름으로 다시 내보낸다.
export { orderLaneByBlocks };

/**
 * Default concurrency cap when a queue carries no (or an unusable) `slots`
 * value — worker-phase2 §3/§9.
 *
 * @type {number}
 */
export const DEFAULT_SLOTS = 2;

/**
 * Schema version of the spec §F session-defaults migration. Stored in the
 * per-workspace completion marker so a future migration revision can re-run
 * against a workspace this one already finished.
 *
 * @type {number}
 */
export const SESSION_DEFAULTS_MIGRATION_VERSION = 1;

/**
 * Lower bound on the concurrency cap. 1 is the retired serial lane: exactly one
 * session at a time.
 *
 * @type {number}
 */
export const MIN_SLOTS = 1;

/** @type {CompletionPhase[]} */
export const COMPLETION_PHASES = [
  'gating',
  'holding',
  'merging',
  'cleaning',
  'waiting_metadata',
  'reviewing',
  'retrying',
  'waiting_followup',
  'paused',
  'needs_human',
  'completed'
];

/**
 * The one binding between an automatic resolution class and the phase that
 * holds it (UI-hk74 §4). Both directions are invariants the normalizer
 * enforces: a class in the wrong phase is a corrupt record, not a hint.
 *
 * `base_red_followup` is the dotfiles contract's `failure_classes.
 * pre_merge_wait` cause (UI-ty6k §3 결정 1, ADR UI-u6ud-2 replica): a verify
 * failure the base reproduces, waiting on linked follow-ups.
 *
 * @type {Readonly<Record<CompletionAutoResolution['class'], CompletionPhase>>}
 */
export const COMPLETION_AUTO_RESOLUTION_PHASE = Object.freeze({
  metadata_watch: /** @type {CompletionPhase} */ ('waiting_metadata'),
  auto_review: /** @type {CompletionPhase} */ ('reviewing'),
  retry: /** @type {CompletionPhase} */ ('retrying'),
  base_red_followup: /** @type {CompletionPhase} */ ('waiting_followup')
});

/** @type {Set<CompletionPhase>} */
const COMPLETION_AUTO_RESOLUTION_PHASES = new Set(
  Object.values(COMPLETION_AUTO_RESOLUTION_PHASE)
);

/**
 * Phases a resolution may return to on success (UI-hk74 §3). Deliberately
 * excludes every terminal, paused, and auto-resolution phase: returning into
 * another wait would make "success" mean nothing.
 *
 * @type {Set<CompletionPhase>}
 */
const COMPLETION_RETURN_PHASES = new Set(
  /** @type {CompletionPhase[]} */ (['gating', 'merging', 'cleaning'])
);

/**
 * Delayed-retry budget (UI-hk74 §3). Shared by the durable bound here and the
 * coordinator's own ladder, which must agree or `retry_exhausted` would fire at
 * two different counts.
 *
 * @type {number}
 */
export const COMPLETION_RETRY_MAX = 3;

/**
 * Phases that must NOT start a pre-merge verify run (UI-hk74 §8). `reviewing`
 * is absent on purpose: the gate demands a verify receipt immediately after an
 * approval, so suppressing it there would only add one verify's latency.
 * `waiting_followup` runs exactly two verifies of its own — the base-only one
 * and the one re-verify on a moved base (UI-ty6k §4.1 4단계) — so a base move
 * while it waits draws none. That suppression is for the wait's own head only
 * ({@link followupWaitStands}): a new head's verify is what brings its row
 * back to the merge queue, where the stale rule ends the wait (§4.2).
 *
 * @type {Set<string>}
 */
export const COMPLETION_VERIFY_SUPPRESSED_PHASES = new Set([
  'needs_human',
  'waiting_metadata',
  'retrying',
  'waiting_followup'
]);

/** @type {NonNullable<Attempt['kind']>[]} */
const ATTEMPT_KINDS = ['implementation', 'review_session', 'retired_kind'];

/*
 * The closed vocabularies the normalizers below read. They are exported so the
 * force exit table (`force/exits.js`) is checked against the owner's own list:
 * a value added here without an exit there fails the suite.
 */

/** @type {ReadonlyArray<RepoOperation['kind']>} */
export const REPO_OPERATION_KINDS = Object.freeze(['verify', 'deploy', 'job']);

/** @type {ReadonlyArray<RepoOperation['state']>} */
export const REPO_OPERATION_STATES = Object.freeze([
  'queued',
  'running',
  'succeeded',
  'failed',
  'retry_pending',
  'cancelled'
]);

/** @type {ReadonlyArray<NonNullable<RepoOperation['execution_hold']>>} */
export const REPO_OPERATION_HOLDS = Object.freeze([
  'cleanup_unconfirmed',
  'deployment_unconfirmed'
]);

/** @type {ReadonlyArray<NonNullable<RepoOperation['cancellation_reason']>>} */
export const REPO_OPERATION_CANCELLATIONS = Object.freeze([
  'user_request',
  'deploy_skipped',
  'newer_verify',
  'forced_interrupt',
  SEAT_WAIT_EXPIRED
]);

/** @type {ReadonlyArray<InteractiveSession['kind']>} */
export const INTERACTIVE_SESSION_KINDS = Object.freeze([
  'resolve',
  'inquiry',
  'external_resume',
  'session_lane',
  'spec_authoring'
]);

/** @type {CompletionOperation['kind'][]} */
const COMPLETION_OP_KINDS = ['merge_subject', 'retry_cleanup'];

/** @type {CompletionOperation['status'][]} */
const COMPLETION_OP_STATUSES = [
  'prepared',
  'dispatched',
  'observed',
  'consumed'
];

const COMPLETION_EVIDENCE_MAX = 4_000;

const COMPLETION_LOG_PATH_MAX = 1_000;

const COMPLETION_REASON_MAX = 500;

const ATTEMPT_CONTROL_TRANSITIONS = {
  requested: new Set(['signaled', 'failed']),
  signaled: new Set(['terminated', 'failed']),
  terminated: new Set(['done', 'failed']),
  done: new Set(),
  failed: new Set()
};

/**
 * @param {unknown} value
 * @returns {value is string}
 */
function isSha(value) {
  return typeof value === 'string' && /^[0-9a-f]{40}$/i.test(value);
}

/**
 * @param {unknown} value
 * @returns {value is string}
 */
function isDigest(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value);
}

/**
 * @param {unknown} value
 * @param {string} root_bead_id
 * @returns {CompletionSubject|null}
 */
function normalizeCompletionSubject(value, root_bead_id) {
  if (!isRecord(value)) {
    return null;
  }
  const role = value.role;
  const bead_id = value.bead_id;
  if (
    role !== 'root' ||
    typeof bead_id !== 'string' ||
    bead_id.length === 0 ||
    bead_id !== root_bead_id ||
    typeof value.pr_url !== 'string' ||
    value.pr_url.length === 0 ||
    !isSha(value.head_sha) ||
    !isSha(value.base_sha) ||
    (value.merged_sha !== null && !isSha(value.merged_sha))
  ) {
    return null;
  }
  return {
    role,
    bead_id,
    pr_url: value.pr_url,
    head_sha: value.head_sha,
    base_sha: value.base_sha,
    merged_sha: value.merged_sha
  };
}

/**
 * @param {unknown} value
 * @returns {CompletionFailureKey|null}
 */
function normalizeCompletionFailureKey(value) {
  if (
    !isRecord(value) ||
    typeof value.stage !== 'string' ||
    value.stage.length === 0 ||
    typeof value.reason !== 'string' ||
    value.reason.length === 0 ||
    !isSha(value.subject_sha) ||
    !isSha(value.base_sha) ||
    !isDigest(value.result_digest)
  ) {
    return null;
  }
  return {
    stage: value.stage,
    reason: value.reason,
    subject_sha: value.subject_sha,
    base_sha: value.base_sha,
    result_digest: value.result_digest
  };
}

/**
 * @param {unknown} value
 * @returns {CompletionOperation|null}
 */
function normalizeCompletionOperation(value) {
  if (!isRecord(value)) {
    return null;
  }
  const kind = value.kind;
  const status = value.status;
  const failure_key = normalizeCompletionFailureKey(value.failure_key);
  if (
    typeof value.op_id !== 'string' ||
    value.op_id.length === 0 ||
    typeof kind !== 'string' ||
    !COMPLETION_OP_KINDS.includes(
      /** @type {CompletionOperation['kind']} */ (kind)
    ) ||
    typeof status !== 'string' ||
    !COMPLETION_OP_STATUSES.includes(
      /** @type {CompletionOperation['status']} */ (status)
    ) ||
    !failure_key ||
    value.attempt_id !== null
  ) {
    return null;
  }
  return {
    op_id: value.op_id,
    kind: /** @type {CompletionOperation['kind']} */ (kind),
    failure_key,
    attempt_id: null,
    status: /** @type {CompletionOperation['status']} */ (status)
  };
}

/**
 * @param {unknown} value
 * @returns {CompletionTerminal|null}
 */
function normalizeCompletionTerminal(value) {
  if (!isRecord(value)) {
    return null;
  }
  const failure_key =
    value.failure_key === null
      ? null
      : normalizeCompletionFailureKey(value.failure_key);
  if (
    typeof value.reason !== 'string' ||
    value.reason.length === 0 ||
    typeof value.stage !== 'string' ||
    value.stage.length === 0 ||
    (value.failure_key !== null && !failure_key)
  ) {
    return null;
  }
  return {
    reason: value.reason,
    stage: value.stage,
    failure_key,
    evidence:
      typeof value.evidence === 'string'
        ? value.evidence.slice(-COMPLETION_EVIDENCE_MAX)
        : null,
    log_path:
      typeof value.log_path === 'string'
        ? value.log_path.slice(0, COMPLETION_LOG_PATH_MAX)
        : null,
    op_id:
      typeof value.op_id === 'string' && value.op_id.length > 0
        ? value.op_id
        : null,
    comment_at:
      typeof value.comment_at === 'number' && Number.isFinite(value.comment_at)
        ? value.comment_at
        : null,
    at: typeof value.at === 'number' && Number.isFinite(value.at) ? value.at : 0
  };
}

/**
 * @param {unknown} value
 * @returns {CompletionResumedTerminal|null}
 */
function normalizeCompletionResumedTerminal(value) {
  const terminal = normalizeCompletionTerminal(value);
  if (
    !terminal ||
    !isRecord(value) ||
    typeof value.resumed_at !== 'number' ||
    !Number.isFinite(value.resumed_at)
  ) {
    return null;
  }
  return { ...terminal, resumed_at: value.resumed_at };
}

/**
 * @param {unknown} value
 * @returns {CompletionAutoResolutionOp}
 */
function normalizeCompletionAutoResolutionOp(value) {
  const raw = isRecord(value) ? value : {};
  /**
   * @param {unknown} field
   * @returns {string|null}
   */
  const text = (field) =>
    typeof field === 'string' && field.length > 0
      ? field.slice(0, COMPLETION_LOG_PATH_MAX)
      : null;
  const continuation = isRecord(raw.continuation) ? raw.continuation : {};
  const continuation_kind = continuation.continuation;
  return {
    completion_op_id: text(raw.completion_op_id),
    failure_key: normalizeCompletionFailureKey(raw.failure_key),
    continuation:
      (continuation_kind === 'prior_session' ||
        continuation_kind === 'fresh_current') &&
      typeof continuation.decision_token === 'string' &&
      continuation.decision_token.length > 0
        ? {
            continuation: continuation_kind,
            decision_token: continuation.decision_token
          }
        : null,
    continuation_mismatch: text(raw.continuation_mismatch),
    operation_id: text(raw.operation_id),
    head_sha: isSha(raw.head_sha) ? raw.head_sha : null,
    base_sha: isSha(raw.base_sha) ? raw.base_sha : null,
    merged_sha: isSha(raw.merged_sha) ? raw.merged_sha : null,
    cleanup_cursor: text(raw.cleanup_cursor)
  };
}

/**
 * Read one automatic resolution record. Fail-closed (UI-hk74 §10): anything the
 * shape cannot vouch for returns null, and the caller turns that into
 * `needs_human` rather than resuming automation on a guess.
 *
 * @param {unknown} value
 * @returns {CompletionAutoResolution|null}
 */
function normalizeCompletionAutoResolution(value) {
  if (!isRecord(value)) {
    return null;
  }
  const resolution_class = value.class;
  const return_phase = value.return_phase;
  const next_at = value.next_at;
  if (
    typeof resolution_class !== 'string' ||
    !Object.hasOwn(COMPLETION_AUTO_RESOLUTION_PHASE, resolution_class) ||
    typeof value.origin_reason !== 'string' ||
    value.origin_reason.length === 0 ||
    typeof value.origin_stage !== 'string' ||
    value.origin_stage.length === 0 ||
    typeof return_phase !== 'string' ||
    !COMPLETION_RETURN_PHASES.has(
      /** @type {CompletionPhase} */ (return_phase)
    ) ||
    typeof value.attempts !== 'number' ||
    !Number.isInteger(value.attempts) ||
    value.attempts < 0 ||
    value.attempts > COMPLETION_RETRY_MAX ||
    (next_at !== null &&
      (typeof next_at !== 'number' ||
        !Number.isFinite(next_at) ||
        resolution_class !== 'retry')) ||
    (value.last_error !== null &&
      value.last_error !== undefined &&
      typeof value.last_error !== 'string')
  ) {
    return null;
  }
  return {
    class: /** @type {CompletionAutoResolution['class']} */ (resolution_class),
    origin_reason: value.origin_reason.slice(0, COMPLETION_REASON_MAX),
    origin_stage: value.origin_stage,
    return_phase: /** @type {CompletionPhase} */ (return_phase),
    attempts: value.attempts,
    next_at: typeof next_at === 'number' ? next_at : null,
    last_error:
      typeof value.last_error === 'string'
        ? value.last_error.slice(-COMPLETION_EVIDENCE_MAX)
        : null,
    op: normalizeCompletionAutoResolutionOp(value.op)
  };
}

/**
 * Move an intent to `phase` under the auto-resolution invariants of UI-hk74 §4.
 * Every mutator that assigns a phase goes through here.
 *
 * A live resolution HOLDS the phase (UI-hk74 review F1). The re-run of a
 * failed effect goes through the ordinary owners, and those owners assign
 * `return_phase` — `prepareCompletionOp(phase:'cleaning')` is the plain case.
 * Letting that assignment through produced an intent in its return phase still
 * carrying `auto_resolution`, which the normalizer drops on the next cold
 * load: the whole retry budget vanished across a restart and the next failure
 * started again at `attempts = 0`, so the 3-attempt cap bounded nothing. The
 * record and its phase therefore travel together, and BOTH are released at the
 * one moment the §3 success condition reads back — `clearCompletionAutoResolution`,
 * a consumed operation, terminalization, or a human click. `paused` parks
 * instead of clearing.
 *
 * @param {CompletionIntent} intent
 * @param {CompletionPhase} phase
 * @returns {boolean} False when the phase would contradict the record.
 */
function applyCompletionPhase(intent, phase) {
  if (
    COMPLETION_AUTO_RESOLUTION_PHASES.has(phase) &&
    (!intent.auto_resolution ||
      COMPLETION_AUTO_RESOLUTION_PHASE[intent.auto_resolution.class] !== phase)
  ) {
    return false;
  }
  if (phase === 'paused' && intent.auto_resolution) {
    intent.paused_resolution = intent.auto_resolution;
    intent.auto_resolution = null;
    intent.phase = phase;
    return true;
  }
  if (intent.auto_resolution && !COMPLETION_AUTO_RESOLUTION_PHASES.has(phase)) {
    // Held, not refused: the caller's own effect (the journalled operation it
    // is opening) must still land, and only the resolution's success may move
    // the saga out of its waiting phase.
    return true;
  }
  intent.phase = phase;
  return true;
}

/**
 * Preserve a malformed record as a terminal saga instead of dropping it and
 * letting the next intake re-enter it as a fresh root.
 *
 * @param {string} root_bead_id
 * @param {unknown} value
 * @returns {CompletionIntent}
 */
function invalidCompletionIntent(root_bead_id, value) {
  const raw = isRecord(value) ? value : {};
  const raw_subject = isRecord(raw.subject) ? raw.subject : {};
  const hold_launches = normalizeCompletionHoldLaunches(raw.hold_launches);
  // Carried like `hold_launches`: a malformed record must not refund the
  // once-per-(PR, head) wait the contract grants.
  const followup_waits = normalizeCompletionFollowupWaits(raw.followup_waits);
  const hold_exit_notices = normalizeCompletionHoldLaunches(
    raw.hold_exit_notices
  );
  return {
    target_base: typeof raw.target_base === 'string' ? raw.target_base : '',
    phase: 'needs_human',
    subject: {
      role: 'root',
      bead_id: root_bead_id,
      pr_url:
        typeof raw_subject.pr_url === 'string' ? raw_subject.pr_url : null,
      head_sha: isSha(raw_subject.head_sha) ? raw_subject.head_sha : null,
      base_sha: isSha(raw_subject.base_sha) ? raw_subject.base_sha : null,
      merged_sha: isSha(raw_subject.merged_sha) ? raw_subject.merged_sha : null
    },
    active_op: null,
    auto_resolution: null,
    paused_resolution: null,
    hold: null,
    ...(hold_launches.length > 0 ? { hold_launches } : {}),
    ...(followup_waits.length > 0 ? { followup_waits } : {}),
    ...(hold_exit_notices.length > 0 ? { hold_exit_notices } : {}),
    terminal_reason: {
      reason: 'intent_state_invalid',
      stage: 'state',
      failure_key: null,
      evidence: 'completion_intent_malformed',
      log_path: null,
      op_id: null,
      comment_at: null,
      at: 0
    }
  };
}

/**
 * @param {string} root_bead_id
 * @param {unknown} value
 * @returns {CompletionIntent}
 */
function normalizeCompletionIntent(root_bead_id, value) {
  if (!isRecord(value)) {
    return invalidCompletionIntent(root_bead_id, value);
  }
  const subject = normalizeCompletionSubject(value.subject, root_bead_id);
  const phase = value.phase;
  const active_op =
    value.active_op === null
      ? null
      : normalizeCompletionOperation(value.active_op);
  const terminal_reason =
    value.terminal_reason === null
      ? null
      : normalizeCompletionTerminal(value.terminal_reason);
  const resumed_terminal = normalizeCompletionResumedTerminal(
    value.resumed_terminal
  );
  const in_auto_phase = COMPLETION_AUTO_RESOLUTION_PHASES.has(
    /** @type {CompletionPhase} */ (phase)
  );
  const auto_resolution = in_auto_phase
    ? normalizeCompletionAutoResolution(value.auto_resolution)
    : null;
  const paused_resolution =
    phase === 'paused'
      ? normalizeCompletionAutoResolution(value.paused_resolution)
      : null;
  const hold_launches = normalizeCompletionHoldLaunches(value.hold_launches);
  const followup_wait = normalizeCompletionFollowupWait(value.followup_wait);
  const followup_waits = normalizeCompletionFollowupWaits(value.followup_waits);
  const hold_exit_notices = normalizeCompletionHoldLaunches(
    value.hold_exit_notices
  );
  const hold_return = normalizeCompletionHoldReturn(value.hold_return);
  const cleanup_failure = normalizeCompletionCleanupFailure(
    value.cleanup_failure
  );
  const merge_retry = normalizeMergeRetry(value.merge_retry);
  /** @type {ConflictRecovery[]} */
  const recoveries = [];
  for (const item of Array.isArray(value.conflict_recoveries)
    ? value.conflict_recoveries
    : []) {
    if (
      isRecord(item) &&
      typeof item.origin_attempt_id === 'string' &&
      isSha(item.head_sha) &&
      isSha(item.base_sha) &&
      typeof item.at === 'number'
    ) {
      recoveries.push({
        origin_attempt_id: item.origin_attempt_id,
        head_sha: item.head_sha,
        base_sha: item.base_sha,
        at: item.at,
        hold: normalizeCompletionHold(item.hold),
        op: normalizeCompletionOperation(item.op)
      });
    }
  }
  if (
    typeof value.target_base !== 'string' ||
    value.target_base.length === 0 ||
    typeof phase !== 'string' ||
    !COMPLETION_PHASES.includes(/** @type {CompletionPhase} */ (phase)) ||
    !subject ||
    (value.active_op !== null && !active_op) ||
    (value.terminal_reason !== null && !terminal_reason) ||
    (phase === 'needs_human' && !terminal_reason) ||
    (phase !== 'needs_human' && terminal_reason) ||
    (in_auto_phase &&
      (!auto_resolution ||
        COMPLETION_AUTO_RESOLUTION_PHASE[auto_resolution.class] !== phase)) ||
    // A wait with nothing to observe would never end on its own.
    (phase === 'waiting_followup' && !followup_wait) ||
    (isRecord(value.followup_wait) &&
      value.followup_wait.recheck !== undefined &&
      !followup_wait?.recheck)
  ) {
    return invalidCompletionIntent(root_bead_id, value);
  }
  const normalized = {
    target_base: value.target_base,
    ...(isRecord(value.worker_decision)
      ? { worker_decision: value.worker_decision }
      : {}),
    ...(Array.isArray(value.verification_progress)
      ? { verification_progress: value.verification_progress }
      : {}),
    phase: /** @type {CompletionPhase} */ (phase),
    subject,
    active_op,
    ...(typeof value.merge_head_sha === 'string' &&
    /^[0-9a-f]{40,64}$/i.test(value.merge_head_sha)
      ? { merge_head_sha: value.merge_head_sha }
      : {}),
    auto_resolution,
    paused_resolution,
    hold: normalizeCompletionHold(value.hold),
    ...(hold_launches.length > 0 ? { hold_launches } : {}),
    ...(followup_wait ? { followup_wait } : {}),
    reverify_uses: normalizeReverifyUses(value.reverify_uses),
    reverify_results: normalizeReverifyResults(value.reverify_results),
    ...(followup_waits.length > 0 ? { followup_waits } : {}),
    ...(hold_exit_notices.length > 0 ? { hold_exit_notices } : {}),
    ...(hold_return ? { hold_return } : {}),
    ...(cleanup_failure ? { cleanup_failure } : {}),
    ...(recoveries.length ? { conflict_recoveries: recoveries } : {}),
    ...(merge_retry ? { merge_retry } : {}),
    ...(value.session_pr === true
      ? { session_pr: /** @type {const} */ (true) }
      : {}),
    terminal_reason
  };
  return resumed_terminal ? { ...normalized, resumed_terminal } : normalized;
}

/**
 * @param {unknown} value
 * @returns {Array<{ pr_url: string|null, head_sha: string }>}
 */
function normalizeCompletionHoldLaunches(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  /** @type {Array<{ pr_url: string|null, head_sha: string }>} */
  const launches = [];
  for (const item of value) {
    if (isRecord(item) && typeof item.head_sha === 'string') {
      launches.push({
        pr_url: typeof item.pr_url === 'string' ? item.pr_url : null,
        head_sha: item.head_sha
      });
    }
  }
  return launches;
}

/**
 * @param {unknown} value
 * @returns {CompletionFollowupWait|null}
 */
function normalizeCompletionFollowupWait(value) {
  if (
    !isRecord(value) ||
    !isSha(value.head_sha) ||
    !isSha(value.base_sha) ||
    (value.stage !== 'base_verifying' && value.stage !== 'waiting') ||
    typeof value.at !== 'number' ||
    !Number.isFinite(value.at)
  ) {
    return null;
  }
  const links = normalizeCompletionWaitLinks(value.links);
  const claim = value.recheck;
  const recheck =
    isRecord(claim) &&
    typeof claim.authority_id === 'string' &&
    claim.authority_id &&
    typeof claim.repo_id === 'string' &&
    claim.repo_id &&
    typeof claim.pr_number === 'number' &&
    Number.isSafeInteger(claim.pr_number) &&
    claim.pr_number > 0 &&
    (claim.duplicate === undefined ||
      (typeof claim.duplicate === 'string' &&
        links.includes(claim.duplicate))) &&
    (claim.operation_id === null ||
      (typeof claim.operation_id === 'string' && claim.operation_id))
      ? {
          repo_id: claim.repo_id,
          pr_number: claim.pr_number,
          authority_id: claim.authority_id,
          operation_id: claim.operation_id,
          ...(claim.duplicate ? { duplicate: claim.duplicate } : {})
        }
      : null;
  const reverify_pair =
    value.stage === 'base_verifying'
      ? normalizeReverifyPair(value.reverify_pair)
      : null;
  return {
    head_sha: value.head_sha,
    base_sha: value.base_sha,
    links,
    base_op_id:
      typeof value.base_op_id === 'string' && value.base_op_id.length > 0
        ? value.base_op_id
        : null,
    at: value.at,
    deadline_at:
      typeof value.deadline_at === 'number' &&
      Number.isFinite(value.deadline_at)
        ? value.deadline_at
        : null,
    stage: value.stage,
    outcome: value.outcome === 'base_moved' ? 'base_moved' : null,
    ...(value.declared === true ? { declared: true } : {}),
    ...(recheck ? { recheck } : {}),
    ...(reverify_pair?.head_sha === value.head_sha ? { reverify_pair } : {}),
    ...(value.from_hold === true
      ? { from_hold: /** @type {true} */ (true) }
      : {})
  };
}

/**
 * @param {unknown} value
 * @returns {string[]}
 */
function normalizeCompletionWaitLinks(value) {
  /** @type {string[]} */
  const links = [];
  for (const link of Array.isArray(value) ? value : []) {
    if (
      typeof link === 'string' &&
      link.length > 0 &&
      link.length <= COMPLETION_REASON_MAX &&
      !links.includes(link)
    ) {
      links.push(link);
    }
  }
  return links;
}

/**
 * @param {unknown} value
 * @returns {CompletionFollowupWaitPair[]}
 */
function normalizeCompletionFollowupWaits(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  /** @type {CompletionFollowupWaitPair[]} */
  const pairs = [];
  for (const item of value) {
    if (isRecord(item) && typeof item.head_sha === 'string') {
      const links = normalizeCompletionWaitLinks(item.links);
      pairs.push({
        pr_url: typeof item.pr_url === 'string' ? item.pr_url : null,
        head_sha: item.head_sha,
        ...(typeof item.returned_wait_at === 'number' &&
        Number.isFinite(item.returned_wait_at)
          ? { returned_wait_at: item.returned_wait_at }
          : {}),
        ...(links.length > 0 ? { links } : {})
      });
    }
  }
  return pairs;
}

/**
 * @param {unknown} value
 * @returns {CompletionHoldReturn|null}
 */
function normalizeCompletionHoldReturn(value) {
  if (
    !isRecord(value) ||
    typeof value.head_sha !== 'string' ||
    value.head_sha.length === 0 ||
    typeof value.requested_at !== 'number' ||
    !Number.isFinite(value.requested_at)
  ) {
    return null;
  }
  return {
    pr_url: typeof value.pr_url === 'string' ? value.pr_url : null,
    head_sha: value.head_sha,
    requested_at: value.requested_at,
    ...(value.entry === true ? { entry: /** @type {const} */ (true) } : {})
  };
}

/**
 * @param {unknown} value
 * @returns {CompletionCleanupFailure|null}
 */
function normalizeCompletionCleanupFailure(value) {
  if (
    !isRecord(value) ||
    typeof value.step !== 'string' ||
    typeof value.reason !== 'string' ||
    value.reason.length === 0 ||
    typeof value.at !== 'number' ||
    !Number.isFinite(value.at)
  ) {
    return null;
  }
  return {
    step: value.step,
    reason: value.reason,
    detail:
      typeof value.detail === 'string' && value.detail.length > 0
        ? value.detail
        : null,
    at: value.at
  };
}

/**
 * @param {unknown} value
 * @returns {MergeRetry|null}
 */
function normalizeMergeRetry(value) {
  if (
    !isRecord(value) ||
    typeof value.head_sha !== 'string' ||
    typeof value.reason !== 'string' ||
    finiteOrNull(value.spent_ms) === null ||
    finiteOrNull(value.next_at) === null
  ) {
    return null;
  }
  return {
    head_sha: value.head_sha,
    reason: value.reason,
    spent_ms: Number(value.spent_ms),
    since: finiteOrNull(value.since),
    next_at: Number(value.next_at)
  };
}

/**
 * Keep the last cleanup stop on the root's own completion intent, when it has
 * one that is still open.
 *
 * @param {Queue} next
 * @param {string} bead_id
 * @param {unknown} failure
 * @returns {boolean}
 */
function noteIntentCleanupFailure(next, bead_id, failure) {
  const intent = next.completion_intents[bead_id];
  const cleanup_failure = normalizeCompletionCleanupFailure(failure);
  if (!intent || intent.phase === 'completed' || !cleanup_failure) {
    return false;
  }
  intent.cleanup_failure = cleanup_failure;
  return true;
}

/**
 * @param {unknown} value
 * @returns {CompletionHold|null}
 */
function normalizeCompletionHold(value) {
  if (!isRecord(value)) {
    return null;
  }
  return {
    class: 'pre_merge_hold',
    cause: 'verify_failure',
    reason: typeof value.reason === 'string' ? value.reason : '',
    summary: typeof value.summary === 'string' ? value.summary : null,
    operation_id:
      typeof value.operation_id === 'string' ? value.operation_id : null,
    log_path: typeof value.log_path === 'string' ? value.log_path : null,
    ...(typeof value.verify_repair === 'string'
      ? { verify_repair: value.verify_repair }
      : {}),
    head_sha: typeof value.head_sha === 'string' ? value.head_sha : null,
    base_sha: typeof value.base_sha === 'string' ? value.base_sha : null,
    at:
      typeof value.at === 'number' && Number.isFinite(value.at) ? value.at : 0,
    comment_at:
      typeof value.comment_at === 'number' && Number.isFinite(value.comment_at)
        ? value.comment_at
        : null
  };
}

/* UI-8w4t legacy-read:begin — the ONE region allowed to name the retired
   repair-lane keys, because retiring a persisted saga means reading them once.
   The identifier grep gate (`queue-store.repair-lane-retired.test.js`) strips
   exactly this region and fails on a match anywhere else. */
/**
 * The two phases the retired post-merge automatic repair lane owned (UI-8w4t
 * §2). A record loaded in one of them is NOT malformed — it is a live saga
 * whose lane no longer exists, and retiring it is ORDERED: the detached repair
 * session survives a server restart, so its process must die and its attempt
 * must reach a terminal status BEFORE the keys that identify them are dropped.
 *
 * @type {Set<string>}
 */
const RETIRED_REPAIR_PHASES = new Set(['repairing', 'waiting_repair_pr']);

/**
 * One withheld repair-lane saga, computed from the RAW record at cold load and
 * held in memory only. Never persisted: the durable rewrite is the retirement
 * write itself, so a crash before it simply replans from the same file.
 *
 * @typedef {Object} RepairLaneRetirement
 * @property {string} root_bead_id
 * @property {string} phase - The retired phase the record was loaded in, which
 * becomes the terminal `stage`.
 * @property {string[]} attempt_ids - Sessions the lane still owns, identified
 * through `active_op`, `repair_operation_id`, `completion_mode`, and
 * `repair_bead_ids` while those keys are still readable.
 * @property {CompletionFailureKey|null} failure_key
 * @property {string|null} log_path
 * @property {string|null} op_id
 * @property {CompletionIntent} intent - The retired record, already free of
 * every `repair_*`/`subject_stack`/`completion_mode` key, awaiting its
 * terminal timestamp.
 * @property {unknown} raw_intent - The record EXACTLY as the cold load read it
 * from disk. Withholding the intent keeps it out of the in-memory snapshot,
 * but every ordinary queue write persists that snapshot — so without this the
 * first unrelated write would erase the only keys naming the session, and a
 * crash after it would leave a live repair process nothing could identify.
 * {@link persist} re-inserts it until the retirement write replaces it.
 */

/**
 * Withhold every repair-lane saga in a raw queue payload and describe what its
 * retirement has to stop first.
 *
 * @param {unknown} parsed - The raw parsed queue file.
 * @returns {RepairLaneRetirement[]}
 */
function planRepairLaneRetirements(parsed) {
  /** @type {RepairLaneRetirement[]} */
  const out = [];
  if (!isRecord(parsed) || !isRecord(parsed.completion_intents)) {
    return out;
  }
  const attempts = isRecord(parsed.attempts) ? parsed.attempts : {};
  for (const [root_bead_id, value] of Object.entries(
    parsed.completion_intents
  )) {
    if (
      root_bead_id.length === 0 ||
      !isRecord(value) ||
      !RETIRED_REPAIR_PHASES.has(String(value.phase))
    ) {
      continue;
    }
    const active_op = isRecord(value.active_op) ? value.active_op : null;
    const repair_bead_ids = Array.isArray(value.repair_bead_ids)
      ? value.repair_bead_ids.filter((id) => typeof id === 'string')
      : [];
    /** @type {Set<string>} */
    const attempt_ids = new Set();
    if (typeof active_op?.attempt_id === 'string') {
      attempt_ids.add(active_op.attempt_id);
    }
    for (const [attempt_id, raw_attempt] of Object.entries(attempts)) {
      if (!isRecord(raw_attempt)) {
        continue;
      }
      const owned = raw_attempt.completion_root_id === root_bead_id;
      if (
        (owned &&
          (raw_attempt.completion_mode != null ||
            raw_attempt.repair_operation_id != null)) ||
        (typeof raw_attempt.bead_id === 'string' &&
          repair_bead_ids.includes(raw_attempt.bead_id))
      ) {
        attempt_ids.add(attempt_id);
      }
    }
    let log_path = null;
    for (const attempt_id of attempt_ids) {
      const raw_attempt = attempts[attempt_id];
      if (isRecord(raw_attempt) && typeof raw_attempt.log_path === 'string') {
        log_path = raw_attempt.log_path.slice(0, COMPLETION_LOG_PATH_MAX);
        break;
      }
    }
    const base = invalidCompletionIntent(root_bead_id, value);
    out.push({
      root_bead_id,
      phase: String(value.phase),
      attempt_ids: [...attempt_ids],
      failure_key: normalizeCompletionFailureKey(active_op?.failure_key),
      log_path,
      op_id:
        typeof active_op?.op_id === 'string' && active_op.op_id.length > 0
          ? active_op.op_id
          : null,
      intent: { ...base, terminal_reason: null },
      raw_intent: value
    });
  }
  return out;
}

/* UI-8w4t legacy-read:end */

/**
 * Cold load of every durable completion saga.
 *
 * This is also where a terminal cause left by a RETIRED lane is migrated into
 * the five-family vocabulary the kernel now stops on (`completion-intent.js`
 * `migrateStoredNeedsHumanReason`). It is deliberately narrow — see that
 * function for why renaming every stored cause here would strand the sagas the
 * migration exists to carry forward.
 *
 * @param {unknown} raw
 * @returns {Record<string, CompletionIntent>}
 */
function normalizeCompletionIntents(raw) {
  /** @type {Record<string, CompletionIntent>} */
  const out = {};
  if (!isRecord(raw)) {
    return out;
  }
  for (const [root_bead_id, value] of Object.entries(raw)) {
    if (root_bead_id.length === 0) {
      continue;
    }
    // Withheld, not normalized (UI-8w4t §2): normalizing here would drop the
    // `repair_*` keys the retirement still has to read to find the session
    // process it must stop, and would stamp `intent_state_invalid` over the
    // reason a human needs to see.
    if (isRecord(value) && RETIRED_REPAIR_PHASES.has(String(value.phase))) {
      continue;
    }
    const intent = normalizeCompletionIntent(root_bead_id, value);
    const terminal = intent.terminal_reason;
    const migrated = terminal
      ? migrateStoredNeedsHumanReason(terminal.reason)
      : '';
    out[root_bead_id] =
      terminal && migrated !== terminal.reason
        ? { ...intent, terminal_reason: { ...terminal, reason: migrated } }
        : intent;
  }
  return out;
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Keep the versioned stale-work payload bounded and fail-quiet. `identity` is
 * server-only authority state; the WebSocket projection removes it.
 *
 * @param {unknown} value
 * @returns {StaleWorkAdmission|null}
 */
function normalizeStaleWork(value) {
  if (
    !isRecord(value) ||
    value.schema !== 1 ||
    (value.state !== 'unique' && value.state !== 'unknown') ||
    typeof value.cause !== 'string' ||
    !isRecord(value.summary) ||
    typeof value.identity_digest !== 'string' ||
    typeof value.action_id !== 'string'
  ) {
    return null;
  }
  /** @type {Partial<StaleWorkSummary>} */
  const summary = {};
  for (const key of /** @type {(keyof StaleWorkSummary)[]} */ ([
    'staged_count',
    'unstaged_count',
    'untracked_count',
    'branch_ahead',
    'head_ahead'
  ])) {
    const count = value.summary[key];
    if (!Number.isInteger(count) || Number(count) < 0) {
      return null;
    }
    summary[key] = Number(count);
  }
  /** @type {Omit<StaleWorkAdmission, 'identity'>} */
  const normalized = {
    schema: 1,
    residue: value.residue === 'branch' ? 'branch' : 'worktree',
    state: value.state,
    cause: value.cause,
    summary: /** @type {StaleWorkSummary} */ (summary),
    identity_digest: value.identity_digest,
    action_id: value.action_id,
    can_resume: value.can_resume === true,
    can_continue: value.can_continue === true,
    can_backup_fresh: value.can_backup_fresh === true,
    can_recheck: value.can_recheck === true
  };
  if (isRecord(value.identity)) {
    const identity = {
      worktree_realpath:
        typeof value.identity.worktree_realpath === 'string'
          ? value.identity.worktree_realpath
          : null,
      branch:
        typeof value.identity.branch === 'string'
          ? value.identity.branch
          : null,
      head_sha:
        typeof value.identity.head_sha === 'string'
          ? value.identity.head_sha
          : null,
      branch_head_sha:
        typeof value.identity.branch_head_sha === 'string'
          ? value.identity.branch_head_sha
          : null,
      base_oid:
        typeof value.identity.base_oid === 'string'
          ? value.identity.base_oid
          : null,
      status_digest:
        typeof value.identity.status_digest === 'string'
          ? value.identity.status_digest
          : null
    };
    return { ...normalized, identity };
  }
  return normalized;
}

/**
 * The unmet `blocks` prerequisites a `prerequisite_unmet` admission carries
 * (UI-d3i1 §5.1), or null when the payload is not a well-formed list. A single
 * malformed element drops the whole field: the diagnosis is the list, and a
 * partial list would name the wrong thing to wait for.
 *
 * @param {unknown} value
 * @returns {AdmissionBlocker[]|null}
 */
function normalizeAdmissionBlockers(value) {
  if (!Array.isArray(value)) {
    return null;
  }
  /** @type {AdmissionBlocker[]} */
  const blockers = [];
  for (const item of value) {
    if (
      !isRecord(item) ||
      typeof item.id !== 'string' ||
      item.id.length === 0 ||
      !(typeof item.rig === 'string' || item.rig === null) ||
      typeof item.status !== 'string'
    ) {
      return null;
    }
    blockers.push({
      id: item.id,
      rig: /** @type {string|null} */ (item.rig),
      status: item.status
    });
  }
  return blockers;
}

/**
 * Preserve a complete provider-gate verdict or drop the field atomically.
 *
 * @param {unknown} value
 * @returns {ProviderGateAdmission|null}
 */
function normalizeAdmissionGate(value) {
  if (
    !isRecord(value) ||
    typeof value.runner !== 'string' ||
    value.runner.length === 0 ||
    (value.kind !== 'outage' && value.kind !== 'usage_limit') ||
    !(typeof value.account === 'string' || value.account === null) ||
    typeof value.unresolved !== 'boolean'
  ) {
    return null;
  }
  return {
    runner: value.runner,
    kind: value.kind,
    account: value.account,
    unresolved: value.unresolved
  };
}

/** @param {Record<string, unknown>} value */
function normalizeWindowObservation(value) {
  return {
    ...(typeof value.pane_id === 'string' && value.pane_id
      ? { pane_id: value.pane_id }
      : {}),
    ...(typeof value.window_name === 'string' && value.window_name
      ? { window_name: value.window_name }
      : {}),
    ...(Array.isArray(value.missing)
      ? {
          missing: value.missing.filter(
            (item) => typeof item === 'string' && item.length > 0
          )
        }
      : {})
  };
}

/** @param {unknown} value */
function normalizePriorWindow(value) {
  if (!isRecord(value) || typeof value.cause !== 'string' || !value.cause) {
    return null;
  }
  return { cause: value.cause, ...normalizeWindowObservation(value) };
}

/** @param {unknown} value */
function normalizeHubCloseHold(value) {
  if (
    !isRecord(value) ||
    typeof value.reason !== 'string' ||
    !value.reason ||
    typeof value.at !== 'number' ||
    !Number.isFinite(value.at)
  ) {
    return null;
  }
  return {
    reason: value.reason,
    ...normalizeWindowObservation(value),
    at: value.at
  };
}

/**
 * Coerce a candidate `slots` value to a usable cap, or null when it is not one.
 * A non-number, a non-integer, and anything below {@link MIN_SLOTS} are all
 * unusable — `setSlots` REJECTS those without a write (the stored value is never
 * corrupted, and the client learns its input was refused), while `normalize`
 * falls back to {@link DEFAULT_SLOTS} (a queue.json must always load).
 *
 * @param {unknown} value
 * @returns {number|null}
 */
function normalizeSlots(value) {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    return null;
  }
  return value >= MIN_SLOTS ? value : null;
}

/**
 * Attempt statuses that no longer own their bead. Mirrors the scheduler's set;
 * kept here because the submit path must judge "is this bead free to move"
 * inside the same mutation that moves it.
 *
 * Exported so a read-only projection asks THIS set rather than keeping a copy:
 * a copy that drifted would silently drop whole attempts from what it shows,
 * with no test able to see the difference.
 *
 * @type {Set<string>}
 */
export const TERMINAL_ATTEMPT_STATUSES = new Set([
  'done',
  'failed',
  'orphaned',
  'stopped',
  'discarded',
  // 2026-08-28 worker-failure-tiers spec §6. All three END an attempt: a
  // `parked` session exited 0, a `retry_wait` rung is waiting for a NEW attempt
  // rather than running, and `superseded` is a rung the retry already replaced.
  // Leaving them outside this set would make the bead read as still-active and
  // fence its own retry and resume out of every dispatch.
  'parked',
  'retry_wait',
  'superseded',
  // 2026-08-28 worker-prerequisite-wait-tier spec §4.5. A `waiting` attempt
  // ended on an unmet prerequisite; leaving it outside would make the bead read
  // as still-active and keep it out of the dispatch that a closed blocker is
  // supposed to bring back.
  'waiting'
]);

/**
 * Statuses of an attempt that is not over: the launch has not spawned, it
 * runs, or a person paused it.
 *
 * @type {ReadonlySet<string>}
 */
export const OPEN_ATTEMPT_STATUSES = new Set(['pending', 'running', 'paused']);

/**
 * Statuses that RELEASE a serial lane (UI-04vo §2). Deliberately NARROWER than
 * {@link TERMINAL_ATTEMPT_STATUSES}: a `failed`/`orphaned` lineage keeps its
 * lane until it merges-and-cleans or is discarded, so those two are absent
 * here even though they are terminal for membership purposes.
 *
 * This is the ONLY copy. {@link attemptHoldsSerialLane} is its one reader for
 * the question "does this record hold a lane": `scheduler.js`
 * `activeLaneLineages` and {@link isTransferableRecord} both ask that predicate,
 * because the two answers have to agree or a transfer would free a lane
 * occupancy still believes in.
 *
 * @type {Set<string>}
 */
export const LANE_RELEASING_ATTEMPT_STATUSES = new Set([
  'done',
  'stopped',
  'discarded',
  // The prerequisite wait releases too (waiting-tier spec §4.5, D4): the
  // attempt is over, and a lane it kept would lock out the very sibling whose
  // landing closes the blocker this bead is waiting on.
  'waiting'
]);

/**
 * What {@link attemptHoldsSerialLane} needs to know about the whole queue,
 * computed once per judgment.
 *
 * @typedef {Object} LaneHoldFacts
 * @property {Set<string>} resumed_ids - Attempts some other attempt resumes
 * from: the records that are not leaves of their lineage.
 * @property {Map<string, any>} latest_implementation - bead id → that bead's
 * last implementation record in `q.attempts` INSERTION order.
 */

/**
 * @param {{ attempts?: Record<string, any> }} q
 * @returns {LaneHoldFacts}
 */
export function laneHoldFacts(q) {
  /** @type {Set<string>} */
  const resumed_ids = new Set();
  /** @type {Map<string, any>} */
  const latest_implementation = new Map();
  for (const attempt of Object.values(q.attempts || {})) {
    if (!attempt) {
      continue;
    }
    if (typeof attempt.resumed_from === 'string' && attempt.resumed_from) {
      resumed_ids.add(attempt.resumed_from);
    }
    if (isImplementationSource(attempt)) {
      latest_implementation.set(attempt.bead_id, attempt);
    }
  }
  return { resumed_ids, latest_implementation };
}

/**
 * Whether one attempt record holds the serial lane it carries (UI-ey6v §3.1) —
 * the one judgment occupancy and the transfer share.
 *
 * A non-withdrawn leaf outside the releasing set holds its lane. A terminal
 * implementation attempt holds only as its bead's latest. Letting older
 * terminal attempts hold a lane deadlocks a prerequisite parked behind them.
 * Non-terminal attempts and non-implementation records do not depend on
 * being the latest implementation attempt.
 *
 * "Latest" is the INSERTION order, not the timestamp order the 실행중 seat reads
 * (`latestImplementationAttempts`): the transfer keeps a suffix of each bead's
 * history, so the insertion-order latest cannot leave while anything older
 * stays, and a released record stays released after a partial transfer and a
 * reload. A timestamp order would resurrect an older failure there when the
 * clock had gone backwards.
 *
 * @param {any} attempt
 * @param {LaneHoldFacts} facts
 * @returns {boolean}
 */
export function attemptHoldsSerialLane(attempt, facts) {
  if (
    (attempt.continuity?.phase === 'waiting' &&
      attempt.continuity.reason === 'prerequisite') ||
    isWithdrawnAttempt(attempt) ||
    LANE_RELEASING_ATTEMPT_STATUSES.has(String(attempt.status)) ||
    facts.resumed_ids.has(attempt.attempt_id)
  ) {
    return false;
  }
  return !(
    isImplementationAttempt(attempt) &&
    TERMINAL_ATTEMPT_STATUSES.has(String(attempt.status)) &&
    facts.latest_implementation.get(attempt.bead_id) !== attempt
  );
}

/**
 * The lineage a serial-lane hold belongs to: the completion root that owns the
 * attempt, else the attempt's own bead.
 *
 * @param {any} attempt
 * @returns {string|null}
 */
export function serialLineageId(attempt) {
  if (!attempt || typeof attempt.bead_id !== 'string') {
    return null;
  }
  return typeof attempt.completion_root_id === 'string'
    ? attempt.completion_root_id
    : attempt.bead_id;
}

/**
 * One serial-lane hold: which lane, by which lineage, through which bead.
 *
 * @typedef {Object} LaneHold
 * @property {string} lane_id - `s1`..`s5`.
 * @property {string} lineage_id - {@link serialLineageId} of the holding record.
 * @property {string} bead_id - The bead whose record holds the lane.
 */

/**
 * Every serial-lane hold in a queue (UI-04vo §2), rebuilt from durable state
 * on every read so a restart reproduces it without a schema field. A lane is
 * held by a lineage while any of these holds for a record carrying its lane:
 *
 *   - an attempt for which {@link attemptHoldsSerialLane} says so — a
 *     non-withdrawn leaf outside the releasing set. A terminal implementation
 *     attempt must also be its bead's latest (UI-ey6v §3.1); `dismissed_at`
 *     is a UI hide, never a release;
 *   - the bead sits in durable `pr_wait` without a `merge_shelved` record (its
 *     terminal `done` attempt holds the lane until shelving or merge cleanup);
 *     the bead's last attempt's lane wins when it names one, else the entry's;
 *   - a discard operation for the lineage is still in flight.
 *
 * This is the ONE walk: {@link activeLaneLineages} folds it per lane and
 * {@link heldSerialLaneOf} reads it per bead (UI-blx2 §3.4, §3.5), so the
 * scheduler's fences and the store's placement checks cannot disagree.
 *
 * @param {{ attempts?: Record<string, any>, pr_wait?: Array<{ bead_id: string, serial_lane_id?: string|null }>, merge_shelved?: Record<string, unknown>, discard_operations?: Record<string, any> }} q
 * @returns {LaneHold[]}
 */
export function laneHolds(q) {
  const values = Object.values(q.attempts || {});
  const hold_facts = laneHoldFacts(q);
  /** @type {LaneHold[]} */
  const holds = [];
  /**
   * @param {unknown} lane
   * @param {string|null} lineage
   * @param {unknown} bead_id
   */
  function hold(lane, lineage, bead_id) {
    if (serialLaneIndex(lane) === null || !lineage) {
      return;
    }
    holds.push({
      lane_id: /** @type {string} */ (lane),
      lineage_id: lineage,
      bead_id: typeof bead_id === 'string' ? bead_id : lineage
    });
  }
  for (const attempt of values) {
    if (attempt && attemptHoldsSerialLane(attempt, hold_facts)) {
      hold(attempt.serial_lane_id, serialLineageId(attempt), attempt.bead_id);
    }
  }
  for (const entry of q.pr_wait || []) {
    if (Object.hasOwn(q.merge_shelved || {}, entry.bead_id)) {
      continue;
    }
    const attempt = [...values]
      .reverse()
      .find((item) => item?.bead_id === entry?.bead_id);
    if (attempt && serialLaneIndex(attempt.serial_lane_id) !== null) {
      hold(attempt.serial_lane_id, serialLineageId(attempt), entry.bead_id);
    } else {
      hold(entry.serial_lane_id, entry.bead_id, entry.bead_id);
    }
  }
  for (const operation of Object.values(q.discard_operations || {})) {
    if (!discardOperationActive(operation)) {
      continue;
    }
    const attempt =
      (typeof operation.attempt_id === 'string' &&
        q.attempts?.[operation.attempt_id]) ||
      [...values].reverse().find((item) => item?.bead_id === operation.bead_id);
    if (attempt) {
      hold(attempt.serial_lane_id, serialLineageId(attempt), operation.bead_id);
    }
  }
  return holds;
}

/**
 * Per-lane active lineage occupancy (UI-04vo §2): {@link laneHolds} folded by
 * lane. A lane may name more than one lineage; the launch fences read that as
 * "occupied by another" for each of them.
 *
 * @param {Parameters<typeof laneHolds>[0]} q
 * @returns {Map<string, Set<string>>} lane id → occupying lineage ids.
 */
export function activeLaneLineages(q) {
  /** @type {Map<string, Set<string>>} */
  const lanes = new Map();
  for (const entry of laneHolds(q)) {
    const set = lanes.get(entry.lane_id) || new Set();
    set.add(entry.lineage_id);
    lanes.set(entry.lane_id, set);
  }
  return lanes;
}

/**
 * Every serial lane's holders and waiting rows (UI-ua50), the shape the shared
 * wait rules judge. A holder counts under its bead and its lineage, because a
 * `blocks` edge can name either. An occupied lane beyond the configured count
 * has no rows.
 *
 * @param {Parameters<typeof laneHolds>[0] & { serial_lanes?: Array<{ id: string, entries: Array<{ bead_id: string }> }> }} q
 * @returns {import('../../app/utils/placement/lane-order.js').SerialSeats}
 */
export function serialSeats(q) {
  /** @type {import('../../app/utils/placement/lane-order.js').SerialSeats} */
  const seats = {};
  for (const lane of q.serial_lanes || []) {
    seats[lane.id] = {
      holders: [],
      rows: lane.entries.map((entry) => entry.bead_id)
    };
  }
  for (const { lane_id, bead_id, lineage_id } of laneHolds(q)) {
    const { holders } = (seats[lane_id] ||= { holders: [], rows: [] });
    for (const id of [bead_id, lineage_id]) {
      if (!holders.includes(id)) {
        holders.push(id);
      }
    }
  }
  return seats;
}

/**
 * The serial lane a bead's own records hold right now, or null (UI-blx2 §3.5).
 * Read off the same {@link laneHolds} walk occupancy is built from, so the
 * lane this returns is one {@link activeLaneLineages} counts the bead in.
 *
 * @param {Parameters<typeof laneHolds>[0]} q
 * @param {string} bead_id
 * @param {string} [lineage_id] - Count only holds of this lineage; every hold
 * of the bead when absent.
 * @returns {string|null}
 */
export function heldSerialLaneOf(q, bead_id, lineage_id) {
  return (
    laneHolds(q).find(
      (entry) =>
        entry.bead_id === bead_id &&
        (lineage_id === undefined || entry.lineage_id === lineage_id)
    )?.lane_id ?? null
  );
}

/** @type {number} */
const MIN_SERIAL_LANE_COUNT = 1;
/** @type {number} */
const MAX_SERIAL_LANE_COUNT = 5;
/** @type {number} */
const DEFAULT_SERIAL_LANE_COUNT = 1;

/**
 * Coerce a candidate serial-lane count, or null when it is not one. Mirrors
 * {@link normalizeSlots}: `setSerialLaneCount` REJECTS null without a write,
 * `normalize` falls back to {@link DEFAULT_SERIAL_LANE_COUNT}.
 *
 * @param {unknown} value
 * @returns {number|null}
 */
function normalizeSerialLaneCount(value) {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    return null;
  }
  return value >= MIN_SERIAL_LANE_COUNT && value <= MAX_SERIAL_LANE_COUNT
    ? value
    : null;
}

/**
 * Zero-based slot index of a serial lane id, or null for anything else.
 *
 * @param {unknown} id
 */
function serialLaneIndex(id) {
  if (typeof id !== 'string') {
    return null;
  }
  const match = /^s([1-5])$/.exec(id);
  return match ? Number(match[1]) - 1 : null;
}

/**
 * @typedef {{ id: string, name: string, revision: number, applied_at: number }} AppliedExecPreset
 * @typedef {{ id: string, name: string, revision: number, deviated_keys: string[] }} ExecPresetRecord
 */

/**
 * @param {unknown} value
 * @returns {value is { id: string, name: string, revision: number } & Record<string, unknown>}
 */
function isPresetIdentity(value) {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    typeof value.name === 'string' &&
    value.name.length > 0 &&
    Number.isInteger(value.revision) &&
    Number(value.revision) >= 0
  );
}

/**
 * @param {unknown} value
 * @returns {AppliedExecPreset|null}
 */
function normalizeAppliedExecPreset(value) {
  if (
    !isPresetIdentity(value) ||
    typeof value.applied_at !== 'number' ||
    !Number.isFinite(value.applied_at)
  ) {
    return null;
  }
  return {
    id: value.id,
    name: value.name,
    revision: value.revision,
    applied_at: value.applied_at
  };
}

/**
 * Queue field holding each profile's applied-preset record. Two independent
 * fields rather than one keyed object: the general record predates the split
 * and every stored queue already carries it under this exact name.
 *
 * @type {Readonly<Record<string, string>>}
 */
export const APPLIED_PRESET_FIELDS = Object.freeze({
  general: 'applied_exec_preset',
  quick_fix: 'applied_quick_fix_preset'
});

/**
 * Read one write's `applies_to` input as the list of records it targets. An
 * absent value means the general record alone, which is what every caller
 * written before the split meant.
 *
 * @param {unknown} applies_to
 * @returns {string[]}
 */
function appliedPresetFieldsFor(applies_to) {
  const requested = Array.isArray(applies_to)
    ? applies_to
    : [applies_to ?? 'general'];
  /** @type {string[]} */
  const fields = [];
  for (const profile of requested) {
    const field =
      APPLIED_PRESET_FIELDS[normalizeAppliesTo(profile)] ||
      APPLIED_PRESET_FIELDS.general;
    if (!fields.includes(field)) {
      fields.push(field);
    }
  }
  return fields;
}

/**
 * @param {unknown} value
 * @returns {ExecPresetRecord|null}
 */
function normalizeExecPresetRecord(value) {
  if (
    !isPresetIdentity(value) ||
    !Array.isArray(value.deviated_keys) ||
    !value.deviated_keys.every((key) => typeof key === 'string')
  ) {
    return null;
  }
  return {
    id: value.id,
    name: value.name,
    revision: value.revision,
    deviated_keys: [...value.deviated_keys]
  };
}

/**
 * Queue properties this module actively normalizes. Any other top-level field
 * is historical opaque data and must round-trip instead of being deleted by an
 * unrelated queue mutation.
 */
// `default_exec_preset_id` and `exec_defaults` are deliberately ABSENT: they are
// retired fields whose only remaining reader is the spec §F migration. Leaving
// them out of this set makes them round-trip as opaque legacy data, so a
// migration that stops part-way still finds its source on the next start. The
// migration deletes them itself once its completion marker is written.
const KNOWN_QUEUE_FIELDS = new Set([
  'placement_batches',
  'difficulty_policy',
  'request_origins',
  'followup_requests',
  'followup_invalid_through',
  'applied_exec_preset',
  'applied_quick_fix_preset',
  'wait_notified',
  'revision',
  'auto_advance',
  'auto_advance_restart_pending',
  'auto_advance_pause_reason',
  'hold',
  'lineages',
  'hold_history',
  'provider_hold',
  'provider_hold_members',
  // Legacy-drop key: the boolean the per-runner `provider_limit_policy`
  // replaced. Listed so it is read for migration and then DROPPED on load
  // instead of round-tripping as opaque data (spec §3.1).
  'provider_auto_switch',
  'provider_limit_policy',
  'auto_resume_pending',
  // Legacy-drop key: the merge-serial toggle retired by the serial-lane regime
  // (UI-04vo). Listed so it is DROPPED on load instead of round-tripping.
  'pr_wait_holds_slot',
  'serial_lanes',
  'serial_lane_count',
  'placement_strategy',
  'assignment_profiles',
  'orchestration_runtime',
  'quick_fix_orchestration_runtime',
  'orchestration_model',
  'orchestration_effort',
  'orchestration_speed',
  'quick_fix_orchestration_model',
  'quick_fix_orchestration_effort',
  'quick_fix_orchestration_speed',
  'session_defaults_migration',
  'slots',
  'queue',
  'serial',
  'parallel',
  'pr_wait',
  'done',
  // Retired transient field. Listed only so legacy values are dropped rather
  // than preserved as opaque top-level data.
  'disarmed_on_load',
  'attempts',
  'admission',
  'cleanup_failed',
  'merge_queue',
  'auto_merge',
  'auto_merge_skips',
  'verify_repairs',
  'attempt_failure_resumes',
  'codex_limit_requests',
  'direct_merges',
  'merge_sends',
  'merge_shelved',
  'merge_released',
  'merge_returns',
  'completion_intents',
  'discard_operations',
  'interactive_sessions',
  'fix_waits',
  'auto_proceed_used',
  'conversation_refusals',
  'external_wait_feedback',
  'spec_authoring_launches',
  'followup_spec_authoring_launches',
  'spec_authoring_auto_open',
  'direct_placement_notices',
  'authoring_openings',
  'resolve_openings',
  'repo_resolutions',
  'resolve_placements',
  'authoring_placements',
  'session_inquiries',
  'force_requests',
  'force_patches',
  'process_unconfirmed',
  'dropped_prs',
  'review_waivers',
  'unconfirmed_acceptances',
  'merge_policy',
  'drift_policy',
  'worker_runner',
  'review_model',
  'ship_failure',
  // Legacy-drop key: the workspace auto-repair toggle retired with the AI
  // repair lane (UI-s582 §1). Listed so a stored value is DROPPED on load
  // instead of round-tripping as opaque data.
  'auto_repair',
  'repo_ops_auto_resolve',
  'repo_ops_opt_out',
  'repo_operations',
  'post_merge_jobs',
  'manual_deploy_seq',
  'manual_deploy_requests',
  'repo_operation_migration'
]);

/**
 * @param {number} count
 * @returns {SerialLane[]}
 */
function emptySerialLanes(count) {
  /** @type {SerialLane[]} */
  const lanes = [];
  for (let i = 0; i < count; i += 1) {
    lanes.push({ id: `s${i + 1}`, entries: [] });
  }
  return lanes;
}

/**
 * Append empty serial lanes until `count` of them are active. Never removes a
 * lane, so standing entries and their order stay as they are.
 *
 * @param {Queue} q
 * @param {number} count
 */
function growSerialLanes(q, count) {
  while (q.serial_lanes.length < count) {
    q.serial_lanes.push({
      id: `s${q.serial_lanes.length + 1}`,
      entries: []
    });
  }
  q.serial_lane_count = Math.max(q.serial_lane_count, count);
}

/**
 * Open the serial lane an automatic placement asked for, with every lane
 * before it. An active, parallel or unknown lane changes nothing.
 *
 * @param {Queue} q
 * @param {unknown} lane
 */
function openRequestedLane(q, lane) {
  const index = serialLaneIndex(lane);
  if (index !== null) {
    growSerialLanes(q, index + 1);
  }
}

/**
 * @returns {Queue}
 */
function emptyQueue() {
  return {
    session_handoffs: {},
    request_origins: {},
    followup_requests: {},
    followup_invalid_through: {},
    applied_exec_preset: null,
    applied_quick_fix_preset: null,
    revision: 0,
    auto_advance: false,
    lineages: [],
    provider_hold: {},
    provider_hold_members: {},
    wait_notified: {},
    provider_limit_policy: emptyProviderLimitPolicy(),
    auto_resume_pending: [],
    orchestration_runtime: null,
    quick_fix_orchestration_runtime: null,
    orchestration_model: null,
    orchestration_effort: null,
    orchestration_speed: null,
    quick_fix_orchestration_model: null,
    quick_fix_orchestration_effort: null,
    quick_fix_orchestration_speed: null,
    session_defaults_migration: null,
    slots: DEFAULT_SLOTS,
    queue: [],
    serial_lanes: emptySerialLanes(DEFAULT_SERIAL_LANE_COUNT),
    serial_lane_count: DEFAULT_SERIAL_LANE_COUNT,
    placement_strategy: 'aggressive',
    pr_wait: [],
    done: [],
    attempts: {},
    admission: {},
    cleanup_failed: {},
    merge_queue: [],
    auto_merge: false,
    auto_merge_skips: {},
    verify_repairs: {},
    attempt_failure_resumes: {},
    codex_limit_requests: {},
    merge_shelved: {},
    completion_intents: {},
    discard_operations: {},
    interactive_sessions: {},
    fix_waits: {},
    auto_proceed_used: {},
    conversation_refusals: {},
    external_wait_feedback: {},
    spec_authoring_launches: {},
    followup_spec_authoring_launches: {},
    direct_placement_notices: {},
    authoring_openings: {},
    resolve_openings: {},
    repo_resolutions: {},
    resolve_placements: {},
    authoring_placements: {},
    session_inquiries: {},
    force_requests: {},
    force_patches: [],
    process_unconfirmed: {},
    dropped_prs: {},
    review_waivers: {},
    unconfirmed_acceptances: {},
    repo_ops_auto_resolve: false,
    repo_ops_opt_out: { verify: false, deploy: false },
    repo_operations: {},
    post_merge_jobs: {},
    manual_deploy_seq: 0,
    manual_deploy_requests: [],
    repo_operation_migration: null
  };
}

/**
 * Normalize the durable auto-merge exclusion map. A record missing the head SHA
 * it is pinned to is DROPPED rather than kept: the whole exclusion is "this head
 * already failed", and a record that cannot name a head would exclude the row
 * forever.
 *
 * @param {unknown} raw
 * @returns {Record<string, MergeSkip>}
 */
function normalizeMergeSkips(raw) {
  /** @type {Record<string, MergeSkip>} */
  const out = {};
  if (!isRecord(raw)) {
    return out;
  }
  for (const [bead_id, value] of Object.entries(raw)) {
    if (
      !isRecord(value) ||
      typeof value.head_sha !== 'string' ||
      value.head_sha.length === 0
    ) {
      continue;
    }
    out[bead_id] = {
      head_sha: value.head_sha,
      reason: typeof value.reason === 'string' ? value.reason : '',
      at:
        typeof value.at === 'number' && Number.isFinite(value.at) ? value.at : 0
    };
  }
  return out;
}

/**
 * @typedef {{ attempt_id: string, origin_attempt_id: string, repo: string|null, target_base: string|null, head_sha: string, head_ref: string, hold: CompletionHold, launched: boolean }} VerifyRepairReservation
 * @typedef {{ bead_id: string, count: number, reservation: VerifyRepairReservation|null, last_request?: VerifyRepairReservation }} VerifyRepair
 */

/** @param {unknown} saved */
function repairReservation(saved) {
  const hold = isRecord(saved) ? normalizeCompletionHold(saved.hold) : null;
  if (
    !isRecord(saved) ||
    !hold ||
    !isSha(saved.head_sha) ||
    typeof saved.attempt_id !== 'string' ||
    typeof saved.head_ref !== 'string'
  ) {
    return null;
  }
  return {
    attempt_id: saved.attempt_id,
    origin_attempt_id:
      stringOrNullValue(saved.origin_attempt_id) || saved.attempt_id,
    repo: stringOrNullValue(saved.repo),
    target_base: stringOrNullValue(saved.target_base),
    head_sha: saved.head_sha,
    head_ref: saved.head_ref,
    hold,
    launched: saved.launched === true
  };
}

/** @param {unknown} raw */
function normalizeVerifyRepairs(raw) {
  /** @type {Queue['verify_repairs']} */
  const repairs = {};
  if (!isRecord(raw)) {
    return repairs;
  }
  for (const [pr_url, record] of Object.entries(raw)) {
    if (
      !isRecord(record) ||
      typeof record.bead_id !== 'string' ||
      !pr_url.startsWith('https://')
    ) {
      continue;
    }
    const last_request = repairReservation(record.last_request);
    repairs[pr_url] = {
      bead_id: record.bead_id,
      count:
        typeof record.count === 'number' &&
        Number.isSafeInteger(record.count) &&
        record.count >= 0
          ? record.count
          : 0,
      reservation: repairReservation(record.reservation),
      ...(last_request ? { last_request } : {})
    };
  }
  return repairs;
}

/**
 * @param {Queue} queue
 * @param {string} bead_id
 */
function removeVerifyRepairs(queue, bead_id) {
  for (const [pr_url, repair] of Object.entries(queue.verify_repairs)) {
    if (repair.bead_id === bead_id) {
      delete queue.verify_repairs[pr_url];
    }
  }
}

/**
 * @typedef {{ failed_attempt_id: string, child_attempt_id: string, fingerprint: string, tier: 'env'|'individual', route: string|null }} AttemptFailureResumeReservation
 * @typedef {{ fingerprints: string[], reservation: AttemptFailureResumeReservation|null }} AttemptFailureResume
 */

/** @param {unknown} raw */
function normalizeAttemptFailureResumes(raw) {
  /** @type {Queue['attempt_failure_resumes']} */
  const resumes = {};
  if (!isRecord(raw)) {
    return resumes;
  }
  for (const [bead_id, record] of Object.entries(raw)) {
    if (!isRecord(record) || !Array.isArray(record.fingerprints)) {
      continue;
    }
    const fingerprints = [
      ...new Set(
        record.fingerprints.filter(
          (value) => typeof value === 'string' && value.length > 0
        )
      )
    ].slice(0, ATTEMPT_FAILURE_RESUME_MAX);
    if (fingerprints.length === 0) {
      continue;
    }
    const saved = record.reservation;
    resumes[bead_id] = {
      fingerprints,
      reservation:
        isRecord(saved) &&
        typeof saved.failed_attempt_id === 'string' &&
        typeof saved.child_attempt_id === 'string' &&
        typeof saved.fingerprint === 'string' &&
        fingerprints.includes(saved.fingerprint) &&
        (saved.tier === 'env' || saved.tier === 'individual')
          ? {
              failed_attempt_id: saved.failed_attempt_id,
              child_attempt_id: saved.child_attempt_id,
              fingerprint: saved.fingerprint,
              tier: saved.tier,
              route: typeof saved.route === 'string' ? saved.route : null
            }
          : null
    };
  }
  return resumes;
}

/**
 * @param {Queue} queue
 * @param {string} child_attempt_id
 */
export function hasFailureResumeLaunchEvidence(queue, child_attempt_id) {
  const child = queue.attempts[child_attempt_id];
  return (
    typeof child?.pid === 'number' ||
    child?.process_identity != null ||
    typeof child?.interactive?.pane_id === 'string' ||
    Object.values(queue.interactive_sessions).some(
      (record) => record.attempt_id === child_attempt_id && !!record.pane_id
    )
  );
}

/**
 * A reserved child is never its bead's latest attempt, so nothing could release
 * its claim once the record is gone. The failure it was to resume becomes the
 * latest again and takes the claim over, name included.
 *
 * @param {Attempt|undefined} child
 * @param {Attempt|undefined} failed
 */
function returnOwedClaim(child, failed) {
  if (!child || !failed || !owesClaimRelease(child)) {
    return;
  }
  // The names differ only on a child an older server claimed under its own. bd
  // took that claim, so nothing is left under the failure's name.
  failed.claim_actor = child.claim_actor ?? failed.claim_actor;
  // A person's name owes nothing as `pending`, and this claim is confirmed.
  failed.worker_claim = isWorkerClaimActor(child.bead_id, failed.claim_actor)
    ? 'pending'
    : child.worker_claim;
}

/**
 * @param {Queue} queue
 * @param {string} bead_id
 * @param {boolean} reset
 */
function clearFailureResume(queue, bead_id, reset) {
  const record = queue.attempt_failure_resumes[bead_id];
  if (!record) {
    return false;
  }
  const child = record.reservation?.child_attempt_id;
  if (child) {
    if (
      !hasFailureResumeLaunchEvidence(queue, child) &&
      !hubWindowPending(queue.attempts[child])
    ) {
      if (queue.attempts[child]?.hub_phase !== 'refused') {
        returnOwedClaim(
          queue.attempts[child],
          queue.attempts[record.reservation?.failed_attempt_id ?? '']
        );
        delete queue.attempts[child];
      }
    } else if (queue.attempts[child] && record.reservation) {
      const attempt = queue.attempts[child];
      if (
        hubWindowPending(attempt) &&
        !hasFailureResumeLaunchEvidence(queue, child)
      ) {
        attempt.hub_phase = 'closing';
        attempt.cause = 'failure_resume_cancelled';
      }
      attempt.resumed_from = record.reservation.failed_attempt_id;
      if (attempt.status === null) {
        attempt.status = 'running';
      }
      const pane = queue.interactive_sessions[`${bead_id}:session_lane`];
      if (!attempt.interactive && pane?.attempt_id === child && pane.pane_id) {
        attempt.interactive = normalizeSessionLaneWindow(pane) ?? undefined;
        attempt.started_at ??= pane.launched_at;
        attempt.session_id ??= pane.session_id;
      }
    }
  }
  if (reset) {
    delete queue.attempt_failure_resumes[bead_id];
  } else if (record.reservation) {
    record.reservation = null;
  } else {
    return false;
  }
  return true;
}

/**
 * Normalize the durable merge shelf map (UI-sd12 §3.1). Only a record-shaped
 * value is a shelf record; an unreadable `at` reads as 0 rather than dropping
 * the record, because the key's presence — not the timestamp — is what keeps
 * the bead out of the merge queue.
 *
 * @param {unknown} raw
 * @returns {Record<string, MergeShelf>}
 */
function normalizeMergeShelved(raw) {
  /** @type {Record<string, MergeShelf>} */
  const out = {};
  if (!isRecord(raw)) {
    return out;
  }
  for (const [bead_id, value] of Object.entries(raw)) {
    if (bead_id.length === 0 || !isRecord(value)) {
      continue;
    }
    out[bead_id] = {
      at:
        typeof value.at === 'number' && Number.isFinite(value.at)
          ? value.at
          : 0,
      ...(value.source === 'merge_decision'
        ? { source: /** @type {const} */ ('merge_decision') }
        : {})
    };
  }
  return out;
}

/**
 * Whether a bead carries a merge shelf record (UI-sd12 §3.1).
 *
 * @param {Queue} q
 * @param {string} bead_id
 * @returns {boolean}
 */
function isMergeShelved(q, bead_id) {
  return Object.hasOwn(q.merge_shelved, bead_id);
}

/**
 * Put a row on the shelf: its merge-queue entry leaves whatever its authority,
 * and the review sessions that entry dispatched are cancelled with it.
 *
 * @param {Queue} next
 * @param {string} bead_id
 * @param {MergeShelf} shelf
 * @returns {string[]} The cancelled sessions, whose processes the caller stops.
 */
function shelveMerge(next, bead_id, shelf) {
  next.merge_shelved[bead_id] = shelf;
  next.merge_queue = next.merge_queue.filter(
    (entry) => entry.bead_id !== bead_id
  );
  return cancelReviewSessions(next, [bead_id], shelf.at);
}

/**
 * How many authorities {@link Queue.merge_returns} keeps for a bead. The turn
 * takes over the newest one on every return, so only a PR held this often
 * without reaching its turn once would need an older one.
 */
const MERGE_RETURNS_KEPT = 20;

/**
 * Take the row of a held PR out of line (UI-yvny §1). Nothing ends with it: no
 * exclusion, hold or terminal is written, so enrollment brings the same commit
 * back, and the authority of the row is kept for the landing turn it may have
 * taken.
 *
 * A red-base return does end: its one-time authority leaves with the row, and a
 * claim left without that authority could only stop the root for a person. The
 * ordinary gate verifies the moved base on the way back.
 *
 * @param {Queue} next
 * @param {string} bead_id
 */
function standAside(next, bead_id) {
  const row = next.merge_queue.find((entry) => entry.bead_id === bead_id);
  const intent = next.completion_intents[bead_id];
  next.merge_queue = next.merge_queue.filter((entry) => entry !== row);
  if (intent?.followup_wait?.recheck) {
    delete intent.followup_wait;
    return;
  }
  if (!row || row.authority?.direct) {
    return;
  }
  // A commit verified again comes from its hold, and enrollment passes over a
  // held commit.
  if (intent?.phase === 'holding') {
    intent.phase = 'gating';
  }
  const { authority = null } = row;
  next.merge_returns ??= {};
  next.merge_returns[bead_id] = [
    ...(next.merge_returns[bead_id] ?? []).filter(
      (earlier) => earlier?.id !== authority?.id
    ),
    authority
  ].slice(-MERGE_RETURNS_KEPT);
}

/**
 * The grant to verify one commit again that a hold interrupted (UI-yvny §1), or
 * null once that had a result. It is given once, so the commit goes on under
 * the same grant rather than under a new authority.
 *
 * @param {Queue} next
 * @param {string} bead_id
 * @param {string} head_sha - The commit coming back.
 * @returns {MergeAuthority|null}
 */
function interruptedReverify(next, bead_id, head_sha) {
  const authority = next.merge_returns?.[bead_id]?.at(-1);
  const intent = next.completion_intents[bead_id];
  const basis = authority?.reverify;
  return basis &&
    basis.head_sha === head_sha.toLowerCase() &&
    basis.pr_url === intent?.subject.pr_url &&
    !intent.reverify_results?.some((item) => sameReverifyRound(item, basis))
    ? authority
    : null;
}

/**
 * @param {unknown} value
 * @returns {ResolutionWait|InvalidResolutionWait|null}
 */
function normalizeResolutionWait(value) {
  if (value === null || value === undefined) {
    return null;
  }
  if (!isRecord(value)) {
    return { state: 'invalid', reason: 'resolution_wait_invalid' };
  }
  const attempt_id = value.attempt_id;
  const subject_bead_id = value.subject_bead_id;
  const deadline_at = value.deadline_at;
  const state = value.state;
  const yielded_at = value.yielded_at;
  const settled_at = value.settled_at;
  const valid_state =
    state === 'waiting' || state === 'yielded' || state === 'ready';
  const valid_yielded_at =
    yielded_at === null ||
    (typeof yielded_at === 'number' && Number.isFinite(yielded_at));
  const valid_settled_at =
    settled_at === null ||
    (typeof settled_at === 'number' && Number.isFinite(settled_at));
  const valid_transition =
    (state === 'waiting' && yielded_at === null && settled_at === null) ||
    (state === 'yielded' &&
      typeof yielded_at === 'number' &&
      settled_at === null) ||
    (state === 'ready' && typeof settled_at === 'number');
  if (
    typeof attempt_id !== 'string' ||
    attempt_id.length === 0 ||
    typeof subject_bead_id !== 'string' ||
    subject_bead_id.length === 0 ||
    typeof deadline_at !== 'number' ||
    !Number.isFinite(deadline_at) ||
    !valid_state ||
    !valid_yielded_at ||
    !valid_settled_at ||
    !valid_transition
  ) {
    return { state: 'invalid', reason: 'resolution_wait_invalid' };
  }
  return {
    attempt_id,
    subject_bead_id,
    deadline_at,
    state,
    yielded_at,
    settled_at,
    dispatch_head_sha:
      typeof value.dispatch_head_sha === 'string'
        ? value.dispatch_head_sha
        : '',
    base_ref: typeof value.base_ref === 'string' ? value.base_ref : '',
    head_ref: typeof value.head_ref === 'string' ? value.head_ref : ''
  };
}

const SHA40_RE = /^[0-9a-f]{40}$/i;

export {
  AUTO_REVIEW_HOLD_REASONS,
  REVIEW_HOLD_REASONS,
  completionReviewWaitReason
};
export const REVIEW_HOLD_CANCELLED = 'review_hold_cancelled';

/**
 * Whether this bead already has a `review_session` lineage in flight (UI-d7fy
 * §5.2 per-bead guard, restated by the 2026-08-28 auto-review-dispatch spec §4
 * 3번). One rule for every writer: a click, an automatic dispatch and the gate
 * judgment must all read the same fact, or two sessions review one head.
 *
 * @param {Queue} next
 * @param {string} bead_id
 */
function hasInFlightReviewSession(next, bead_id) {
  for (const attempt of Object.values(next.attempts)) {
    if (
      attempt.kind === 'review_session' &&
      attempt.bead_id === bead_id &&
      (attempt.status === 'pending' || attempt.status === 'running')
    ) {
      return true;
    }
  }
  return false;
}

/**
 * The dispatch identity BOTH `resolution` write paths must carry (UI-p49g
 * §3.1): `bindResolutionWait` and `appendResolutionAttempt`. A binding that
 * cannot name the exact head, base branch, and head branch it was dispatched
 * against cannot be judged when the item comes back dirty, so the write is
 * refused rather than persisted half-identified.
 *
 * @param {{ dispatch_head_sha?: unknown, base_ref?: unknown, head_ref?: unknown }} input
 * @returns {{ dispatch_head_sha: string, base_ref: string, head_ref: string }|null}
 */
function resolutionDispatchIdentity(input) {
  const { dispatch_head_sha, base_ref, head_ref } = input;
  if (
    typeof dispatch_head_sha !== 'string' ||
    !SHA40_RE.test(dispatch_head_sha) ||
    typeof base_ref !== 'string' ||
    base_ref.length === 0 ||
    typeof head_ref !== 'string' ||
    head_ref.length === 0
  ) {
    return null;
  }
  return { dispatch_head_sha, base_ref, head_ref };
}

/**
 * @typedef {{bead_id:string,pr_url:string,pr_number:number,target_base:string,head_sha:string}} DirectMergePin
 * @typedef {DirectMergePin & {request_id:string,state:'calling'|'merged'|'base_behind'|'conflict'|'refused',merge_sha:string|null,reason?:string}} DirectMergeRecord
 */
/**
 * One merge command handed to GitHub, saved before it is sent (UI-yvny §4) and
 * dropped once the merge is known to have landed or not. It holds the evidence
 * that decides which: when the command ended, and since when an answer is
 * overdue.
 *
 * @typedef {Object} MergeSend
 * @property {string} request_id - The merge request the command belongs to.
 * @property {string} bead_id
 * @property {string} pr_url
 * @property {string} head_sha - The commit the command was pinned to.
 * @property {string} target_base
 * @property {string|null} turn_id - The shared landing turn the command was
 * written on; null when it used none.
 * @property {number} sent_at
 * @property {number} deadline_at - Set once and never counted again.
 * @property {{ pid: number, started_at: number }|null} process - The command's
 * process, so an ended one is told from one that outlived this server.
 * @property {{ at: number, reason: string|null }|null} exit - When the command
 * was known to have ended and what it refused with; `reason` is null for a
 * success and for an exit nobody read.
 * @property {MergeSendWait} [wait] - Why the last observation left it open.
 */
/**
 * `confirming` waits for the deadline, `command_running` for the process and
 * `merge_reserved` for the merge GitHub still means to do. `evidence_unreadable`
 * is asked again. `commit_changed` and `evidence_missing` (a record of an
 * earlier version, or a server that stopped while sending) take a person.
 * `pr_closed` keeps the evidence in case the PR is opened again; until then
 * the closed PR decides what happens to its root.
 *
 * @typedef {'confirming'|'command_running'|'merge_reserved'|'evidence_unreadable'|'commit_changed'|'evidence_missing'|'pr_closed'} MergeSendWait
 */

/** @type {ReadonlySet<unknown>} */
const MERGE_SEND_WAITS = new Set([
  'confirming',
  'command_running',
  'merge_reserved',
  'evidence_unreadable',
  'commit_changed',
  'evidence_missing',
  'pr_closed'
]);

/**
 * A record that lost its evidence keeps its place without it: dropping it
 * would let the same merge be sent again.
 *
 * @param {unknown} value
 * @returns {MergeSend|null} Null when it does not say which command it is.
 */
function normalizeMergeSend(value) {
  if (!isRecord(value)) {
    return null;
  }
  const { request_id, bead_id, pr_url, head_sha, target_base } = value;
  if (
    [request_id, bead_id, pr_url, head_sha, target_base].some(
      (part) => typeof part !== 'string' || part.length === 0
    )
  ) {
    return null;
  }
  const command = isRecord(value.process) ? value.process : {};
  const exit = isRecord(value.exit) ? value.exit : {};
  const pid = finiteOrNull(command.pid);
  const started_at = finiteOrNull(command.started_at);
  const exit_at = finiteOrNull(exit.at);
  return {
    request_id: String(request_id),
    bead_id: String(bead_id),
    pr_url: String(pr_url),
    head_sha: String(head_sha),
    target_base: String(target_base),
    turn_id: stringOrNullValue(value.turn_id),
    sent_at: finiteOrNull(value.sent_at) ?? 0,
    deadline_at: finiteOrNull(value.deadline_at) ?? 0,
    process: pid !== null && started_at !== null ? { pid, started_at } : null,
    exit:
      exit_at === null
        ? null
        : { at: exit_at, reason: stringOrNullValue(exit.reason) },
    ...(MERGE_SEND_WAITS.has(value.wait)
      ? { wait: /** @type {MergeSendWait} */ (value.wait) }
      : {})
  };
}

/**
 * Forget the sends of a Bead whose row is finished.
 *
 * @param {Queue} next
 * @param {string} bead_id
 * @returns {boolean} Whether there was one.
 */
function dropMergeSends(next, bead_id) {
  let dropped = false;
  for (const [pr_url, send] of Object.entries(next.merge_sends ?? {})) {
    if (send.bead_id === bead_id) {
      delete next.merge_sends?.[pr_url];
      dropped = true;
    }
  }
  return dropped;
}

/**
 * How long a refused root waits before its next merge round (UI-yvny §4). A
 * round reads GitHub a dozen times, so rounds back to back for the whole
 * deadline would spend the workspace's call budget on one PR.
 */
export const MERGE_RETRY_ROUND_MS = 60 * 1000;

/** How long merges refused before their send are retried for one commit. */
export const MERGE_RETRY_LIMIT_MS = 30 * 60 * 1000;

/**
 * The last refusal of a root whose deadline for one commit is over
 * (UI-yvny §4), or null while the commit may go on. The stored time counts
 * with the stretch that runs now, so a deadline that passed while the server
 * was down is over as well.
 *
 * @param {Pick<CompletionIntent, 'merge_retry'>|null|undefined} intent
 * @param {string|null|undefined} head_sha - The commit about to be merged.
 * @param {number} at
 * @returns {string|null}
 */
export function exhaustedMergeRetry(intent, head_sha, at) {
  const retry = intent?.merge_retry;
  if (!retry || retry.head_sha !== head_sha) {
    return null;
  }
  const running = retry.since === null ? 0 : Math.max(0, at - retry.since);
  return retry.spent_ms + running >= MERGE_RETRY_LIMIT_MS ? retry.reason : null;
}

/**
 * Whether a merge command this PR was sent has no known outcome yet, so there
 * is nothing to do for the PR but ask for it.
 *
 * @param {Partial<Queue>|null|undefined} queue
 * @param {string|null|undefined} pr_url
 */
export function mergeOutcomeOpen(queue, pr_url) {
  const send = pr_url ? queue?.merge_sends?.[pr_url] : null;
  return !!send && send.wait !== 'pr_closed';
}

/**
 * Whether a merge of this PR is asked for or already sent, so the PR no longer
 * waits for the user's decision (UI-yvny §3). A request cut off while it ran
 * does not count: nothing resumes it, and its PR would never wait again.
 *
 * @param {Partial<Queue>|null|undefined} queue
 * @param {string} bead_id
 * @param {string|null|undefined} pr_url
 */
export function mergeRequestAlive(queue, bead_id, pr_url) {
  return (
    mergeOutcomeOpen(queue, pr_url) ||
    queue?.direct_merges?.[bead_id]?.state === 'calling' ||
    !!queue?.merge_queue?.some(
      (entry) => entry.bead_id === bead_id && entry.authority?.direct
    ) ||
    Object.values(queue?.force_requests ?? {}).some(
      (record) =>
        record.state === 'queued' &&
        record.bead_id === bead_id &&
        record.target.kind === 'pr_wait' &&
        record.action === 'merge'
    )
  );
}

/**
 * Whether a gating root has nothing to do in the merge queue now: the outcome
 * of its sent merge is still open, or its next round after a refusal is not
 * due. Either way the items behind it go on.
 *
 * @param {Partial<Queue>|null|undefined} queue
 * @param {string} root_bead_id
 * @param {number} at
 */
export function mergeTurnDeferred(queue, root_bead_id, at) {
  const intent = queue?.completion_intents?.[root_bead_id];
  if (intent?.phase !== 'gating') {
    return false;
  }
  const { pr_url, head_sha } = intent.subject;
  return (
    mergeOutcomeOpen(queue, pr_url) ||
    (intent.merge_retry?.head_sha === head_sha &&
      at < intent.merge_retry.next_at)
  );
}

/**
 * Run each root's refusal deadline only while the root stands in the merge
 * queue on its own turn (UI-yvny §4). The GitHub connection, a review, the
 * shared spec and a held PR each have a wait of their own, and time spent
 * there does not count. Every write passes here, so no transition into or out
 * of such a wait has to remember the clock.
 *
 * @param {Queue} next
 * @param {number} at
 */
function syncMergeRetryClocks(next, at) {
  for (const [root, intent] of Object.entries(next.completion_intents)) {
    const retry = intent.merge_retry;
    if (!retry) {
      continue;
    }
    const entry = next.merge_queue.find((row) => row.bead_id === root);
    const runs =
      !!entry &&
      intent.phase !== 'waiting_metadata' &&
      !isGithubHold(entry.hold) &&
      !REVIEW_HOLD_REASONS.has(entry.hold?.reason ?? '');
    if (runs && retry.since === null) {
      retry.since = at;
    } else if (!runs && retry.since !== null) {
      retry.spent_ms += Math.max(0, at - retry.since);
      retry.since = null;
    }
  }
}

/**
 * The write behind {@link DirectMergeRecord}: only the authority that queued
 * the merge can open or settle its record.
 *
 * @param {Queue} next
 * @param {MergeAuthority} authority
 * @param {DirectMergeRecord['state']} state
 * @param {string|null} merge_sha
 * @param {string} [reason] - Why a `refused` merge did not happen.
 * @returns {boolean}
 */
function applyDirectMerge(next, authority, state, merge_sha, reason) {
  const pin = authority.direct;
  if (!pin) {
    return false;
  }
  const id = pin.bead_id;
  const entry = next.merge_queue.find((item) => item.bead_id === id);
  const intent = next.completion_intents[id];
  const prior = next.direct_merges?.[id];
  if (
    !entry ||
    !isDeepStrictEqual(entry.authority, authority) ||
    entry.resolution ||
    next.verify_repairs[pin.pr_url]?.reservation ||
    hasActiveDiscardOperation(next, id) ||
    isMergeShelved(next, id) ||
    (intent &&
      (intent.subject.pr_url !== pin.pr_url ||
        intent.subject.head_sha !== pin.head_sha ||
        intent.phase !== 'merging')) ||
    (prior &&
      (prior.request_id !== authority.id ||
        prior.state !== 'calling' ||
        state === 'calling'))
  ) {
    return false;
  }
  next.direct_merges ??= {};
  next.direct_merges[id] = {
    ...pin,
    state,
    request_id: authority.id,
    merge_sha,
    ...(reason ? { reason } : {})
  };
  if (state !== 'calling') {
    delete next.merge_sends?.[pin.pr_url];
  }
  if (intent && state !== 'refused') {
    intent.merge_head_sha = pin.head_sha;
  }
  if (state === 'base_behind' || state === 'conflict' || state === 'refused') {
    next.merge_queue = next.merge_queue.filter((item) => item.bead_id !== id);
    if (intent) {
      intent.phase = 'paused';
      intent.active_op = null;
    }
  }
  return true;
}

/**
 * @param {any} pin
 * @returns {pin is DirectMergePin}
 */
export function isDirectMergePin(pin) {
  return (
    !!pin &&
    typeof pin.bead_id === 'string' &&
    pin.bead_id.length > 0 &&
    typeof pin.pr_url === 'string' &&
    Number.isSafeInteger(pin.pr_number) &&
    pin.pr_number > 0 &&
    pin.pr_url.endsWith('/pull/' + pin.pr_number) &&
    typeof pin.target_base === 'string' &&
    pin.target_base.trim().length > 0 &&
    isSha(pin.head_sha)
  );
}

/**
 * A merge confirmed for the Bead ends the resolve conversation's ownership;
 * its window stays open (settled_by `merged`).
 *
 * @param {Queue} next
 * @param {string} bead_id
 * @param {number} at
 */
function releaseMergedResolve(next, bead_id, at) {
  const session = next.interactive_sessions[bead_id + ':resolve'];
  if (
    session?.settled_at === null &&
    session.kind === 'resolve' &&
    !session.shared_kind
  ) {
    session.settled_at = at;
    session.settled_by = 'merged';
  }
}

/** Queue-owned runtime capability projected by health and Worker snapshots. */
export const MANUAL_MERGE_CONTINUATION = Object.freeze({
  schema_version: 2
});

/**
 * @param {unknown} value
 * @returns {MergeAuthority|null}
 */
function normalizeMergeAuthority(value) {
  if (
    !isRecord(value) ||
    typeof value.id !== 'string' ||
    value.id.length === 0 ||
    (value.source !== 'manual' &&
      value.source !== 'automatic' &&
      value.source !== AUTO_REVERIFY) ||
    typeof value.granted_at !== 'number' ||
    !Number.isFinite(value.granted_at) ||
    typeof value.requested_head_sha !== 'string' ||
    !SHA40_RE.test(value.requested_head_sha) ||
    typeof value.target_base !== 'string' ||
    value.target_base.length === 0
  ) {
    return null;
  }
  /** @type {MergeAuthority} */
  const authority = {
    id: value.id,
    source: value.source,
    granted_at: value.granted_at,
    requested_head_sha: value.requested_head_sha.toLowerCase(),
    target_base: value.target_base
  };
  if (value.skip_failure !== undefined) {
    return null;
  }
  if (value.direct !== undefined) {
    if (
      value.source !== 'manual' ||
      value.via !== undefined ||
      value.reverify !== undefined ||
      !isDirectMergePin(value.direct) ||
      value.direct.head_sha !== authority.requested_head_sha ||
      value.direct.target_base !== authority.target_base
    ) {
      return null;
    }
    authority.direct = value.direct;
  }
  if (authority.source === AUTO_REVERIFY) {
    const basis = normalizeReverifyBasis(value.reverify);
    if (!basis || basis.head_sha !== authority.requested_head_sha) {
      return null;
    }
    authority.reverify = basis;
    if (isSha(value.reverify_base_sha)) {
      authority.reverify_base_sha = value.reverify_base_sha.toLowerCase();
    }
  }
  // Only the one defined provenance survives, and only by being SET: an
  // unknown or missing `via` leaves the key absent rather than writing
  // `null`, so a legacy authority round-trips byte-identical.
  if (value.via === 'lane') {
    authority.via = 'lane';
  }
  if (
    typeof value.clicked_at === 'number' &&
    Number.isFinite(value.clicked_at)
  ) {
    authority.clicked_at = value.clicked_at;
  }
  return authority;
}

/** The failure classes a GitHub hold may carry (UI-aui8 §3.1). */
const GITHUB_FAILURE_CLASSES = new Set(
  Object.keys(GITHUB_FAILURE_CLASS_LABELS)
);

/** The wait points a GitHub hold may carry (UI-aui8 §3.2). */
const GITHUB_WAIT_POINTS = new Set(Object.keys(GITHUB_WAIT_POINT_LABELS));

/**
 * Read a GitHub hold's lost base update (UI-aui8 §3.2); null when the value
 * is absent or its shape cannot be trusted.
 *
 * @param {unknown} value
 * @returns {LostBaseUpdate|null}
 */
function normalizeLostBaseUpdate(value) {
  if (
    !isRecord(value) ||
    typeof value.head_sha !== 'string' ||
    !/^[0-9a-f]{40}$/i.test(value.head_sha)
  ) {
    return null;
  }
  return {
    head_sha: value.head_sha.toLowerCase(),
    base_ref:
      typeof value.base_ref === 'string' && value.base_ref.length > 0
        ? value.base_ref
        : null
  };
}

/**
 * @param {unknown} value
 * @returns {MergeHold|null}
 */
function normalizeMergeHold(value) {
  if (
    !isRecord(value) ||
    typeof value.reason !== 'string' ||
    value.reason.length === 0 ||
    typeof value.head_sha !== 'string' ||
    typeof value.since !== 'number' ||
    !Number.isFinite(value.since)
  ) {
    return null;
  }
  const base_update = normalizeLostBaseUpdate(value.base_update);
  return {
    reason: value.reason,
    head_sha: value.head_sha.toLowerCase(),
    since: value.since,
    // Only the one defined wait survives, and only by being SET, so a legacy
    // hold round-trips byte-identical (the `via` rule above).
    ...(value.auto_review_wait === 'slot' ? { auto_review_wait: 'slot' } : {}),
    // The GitHub hold's fields (UI-aui8 §3.3, §3.8) follow the same rule: an
    // unknown value is dropped, an absent one stays absent.
    ...(GITHUB_FAILURE_CLASSES.has(String(value.failure_class))
      ? { failure_class: String(value.failure_class) }
      : {}),
    ...(GITHUB_WAIT_POINTS.has(String(value.wait_point))
      ? { wait_point: String(value.wait_point) }
      : {}),
    ...(typeof value.notified_at === 'number' &&
    Number.isFinite(value.notified_at)
      ? { notified_at: value.notified_at }
      : {}),
    ...(base_update === null ? {} : { base_update })
  };
}

/**
 * Read one persisted `review_dispatch` claim (2026-08-28 auto-review-dispatch
 * spec §3.1). A claim whose shape cannot be trusted is DROPPED, never an error:
 * absence is the normal state of every `queue.json` written before this field
 * existed, and a row with no claim is simply one the §4 judgment may still
 * dispatch once.
 *
 * @param {unknown} value
 * @returns {ReviewDispatchClaim|null}
 */
function normalizeReviewDispatch(value) {
  if (
    !isRecord(value) ||
    (value.state !== 'active' && value.state !== 'exhausted') ||
    typeof value.attempt_id !== 'string' ||
    value.attempt_id.length === 0 ||
    typeof value.at !== 'number' ||
    !Number.isFinite(value.at)
  ) {
    return null;
  }
  const head_sha =
    typeof value.head_sha === 'string' && SHA40_RE.test(value.head_sha)
      ? value.head_sha.toLowerCase()
      : null;
  if (head_sha === null && value.head_sha !== null) {
    return null;
  }
  // `active` names the head a session is running against, so a null there is
  // not the §5.2 fail-closed marker but an unreadable record.
  if (head_sha === null && value.state === 'active') {
    return null;
  }
  return {
    head_sha,
    attempt_id: value.attempt_id,
    state: value.state,
    at: value.at
  };
}

/**
 * The states a retired `head_review` journal was in when its authority still
 * had somewhere to go (UI-d7fy §3.8). An entry loaded in one of them keeps its
 * authority and becomes a gate hold; `approved`/`failed` simply lose the field
 * and are re-judged by the gate.
 *
 * @type {Set<string>}
 */
const RETIRED_REVIEW_HOLD_STATES = new Set([
  'pending',
  'reviewing',
  'revising'
]);

/**
 * The hold a legacy `entry.head_review` migrates to (UI-d7fy §3.8). The field
 * itself is READ AND DISCARDED — never an error, never written back.
 *
 * @param {unknown} value
 * @param {MergeAuthority|null} authority
 * @returns {MergeHold|null}
 */
function retiredReviewHold(value, authority) {
  if (
    !authority ||
    !isRecord(value) ||
    !RETIRED_REVIEW_HOLD_STATES.has(String(value.state))
  ) {
    return null;
  }
  return {
    // The placeholder §3.8 names: the next `kick()` re-runs the gate and
    // replaces it with the reason that actually holds this head.
    reason: 'review_receipt_missing',
    head_sha:
      typeof value.head_sha === 'string' && SHA40_RE.test(value.head_sha)
        ? value.head_sha.toLowerCase()
        : authority.requested_head_sha,
    since: Date.now()
  };
}

/**
 * Which head an EXHAUSTED claim keeps (2026-08-28 auto-review-dispatch spec
 * §5.2), from the two facts the settling caller observed: the head the branch
 * ended at, and whether this session is what moved it.
 *
 * - final head === claim head → the claim stays where it was taken.
 * - moved BY the session → the claim follows to the final head, or the next
 *   `kick()` reads that head as a claim-free new lineage and sends a second
 *   external review into the one the session was already running.
 * - moved by anything else → the claim stays; that IS a new lineage, and the
 *   next `kick()` opens its own claim there.
 * - either fact unobserved (an omitted pair reads as this case) → `null`,
 *   which §4 reads as "no automatic dispatch at ANY head"; the button is the
 *   only exit and its click writes a fresh `active` claim.
 *
 * @param {string|null} claim_head_sha
 * @param {{ final_head_sha?: string|null, head_moved_by_session?: boolean|null }} input
 * @returns {string|null}
 */
function exhaustedClaimHeadSha(claim_head_sha, input) {
  const final_head_sha = isSha(input.final_head_sha)
    ? String(input.final_head_sha).toLowerCase()
    : null;
  const moved = input.head_moved_by_session;
  if (final_head_sha === null || (moved !== true && moved !== false)) {
    return null;
  }
  if (final_head_sha === claim_head_sha) {
    return claim_head_sha;
  }
  return moved === true ? final_head_sha : claim_head_sha;
}

/**
 * Normalize the durable merge queue: entry order is the FIFO order, a bead may
 * appear once, a missing/unusable `resolution_rounds` reads as 0, and every
 * legacy entry receives an explicit null resolution binding.
 *
 * @param {unknown} arr
 * @returns {MergeQueueEntry[]}
 */
function normalizeMergeQueue(arr) {
  if (!Array.isArray(arr)) {
    return [];
  }
  /** @type {MergeQueueEntry[]} */
  const out = [];
  const seen = new Set();
  for (const raw of arr) {
    if (!isRecord(raw) || typeof raw.bead_id !== 'string' || !raw.bead_id) {
      continue;
    }
    if (seen.has(raw.bead_id)) {
      continue;
    }
    seen.add(raw.bead_id);
    const continuation_action = normalizeContinuationAction(
      raw.continuation_action
    );
    const authority = normalizeMergeAuthority(raw.authority);
    if (
      isRecord(raw.authority) &&
      (raw.authority.source === AUTO_REVERIFY ||
        raw.authority.skip_failure !== undefined ||
        raw.authority.direct !== undefined) &&
      (!authority ||
        (authority.direct && authority.direct.bead_id !== raw.bead_id))
    ) {
      continue;
    }
    // A legacy `head_review` journal is read for its migration verdict only
    // (UI-d7fy §3.4/§3.8) and never round-trips.
    const hold =
      normalizeMergeHold(raw.hold) ??
      retiredReviewHold(raw.head_review, authority);
    const review_dispatch = normalizeReviewDispatch(raw.review_dispatch);
    const review_enrolled_head_sha = raw.review_enrolled_head_sha;
    out.push({
      bead_id: raw.bead_id,
      resolution_rounds:
        typeof raw.resolution_rounds === 'number' &&
        Number.isFinite(raw.resolution_rounds) &&
        raw.resolution_rounds > 0
          ? Math.floor(raw.resolution_rounds)
          : 0,
      rebase_rounds:
        typeof raw.rebase_rounds === 'number' &&
        Number.isFinite(raw.rebase_rounds) &&
        raw.rebase_rounds > 0
          ? Math.floor(raw.rebase_rounds)
          : 0,
      resolution: normalizeResolutionWait(raw.resolution),
      ...(continuation_action === null ? {} : { continuation_action }),
      ...(authority === null ? {} : { authority }),
      ...(hold === null ? {} : { hold }),
      ...(review_dispatch === null ? {} : { review_dispatch }),
      ...(typeof review_enrolled_head_sha === 'string' &&
      SHA40_RE.test(review_enrolled_head_sha)
        ? { review_enrolled_head_sha: review_enrolled_head_sha.toLowerCase() }
        : {})
    });
  }
  return out;
}

/**
 * @param {unknown} value
 * @returns {MergeQueueEntry['continuation_action']}
 */
function normalizeContinuationAction(value) {
  if (
    !isRecord(value) ||
    typeof value.subject_bead_id !== 'string' ||
    value.subject_bead_id.length === 0 ||
    !isRecord(value.mismatch) ||
    value.mismatch.continuation_required !== true ||
    !isRecord(value.mismatch.decision_token)
  ) {
    return null;
  }
  const continuation =
    value.continuation === 'prior_session' ||
    value.continuation === 'fresh_current'
      ? value.continuation
      : null;
  return {
    subject_bead_id: value.subject_bead_id,
    mismatch: clone(value.mismatch),
    continuation,
    decision_token:
      continuation !== null && isRecord(value.decision_token)
        ? clone(value.decision_token)
        : null
  };
}

/**
 * @param {unknown} left
 * @param {unknown} right
 */
function sameDecisionToken(left, right) {
  if (!isRecord(left) || !isRecord(right)) {
    return false;
  }
  const keys = [
    'source_attempt_id',
    'source_attempt_digest',
    'observed_queue_revision',
    'preset_id',
    'preset_revision',
    'effective_exec_digest'
  ];
  return (
    Object.keys(left).sort().join('\u0000') ===
      keys.slice().sort().join('\u0000') &&
    Object.keys(right).sort().join('\u0000') ===
      keys.slice().sort().join('\u0000') &&
    keys.every((key) => left[key] === right[key])
  );
}

/**
 * Deep clone via JSON for writable mutations and explicit consumer copies.
 *
 * @template T
 * @param {T} value
 * @returns {T}
 */
function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

/** @param {Queue} queue */
function hasUnhandledAutoAdvanceFailure(queue) {
  const isUnhandledFailure = createUnhandledFailurePredicate(queue);
  return Object.values(queue.attempts).some(
    (attempt) =>
      (attempt.status === 'failed' || attempt.status === 'orphaned') &&
      isUnhandledFailure(attempt)
  );
}

/** @param {Queue} queue */
function canRestoreAutoAdvance(queue) {
  return (
    queue.auto_advance_restart_pending === true &&
    queue.auto_advance !== true &&
    !hasUnhandledAutoAdvanceFailure(queue)
  );
}

/**
 * Freeze plain queue data once, before installing it in the cache.
 *
 * @template T
 * @param {T} value
 * @returns {T}
 */
function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) {
      deepFreeze(child);
    }
    Object.freeze(value);
  }
  return value;
}

/**
 * Post-merge cleanup steps a later build retired, each mapped to the step that
 * took over its place. The child sweep left the sequence when the contract
 * abolished Phase children, so a record stored while it was a step resumes at
 * the step that follows it.
 *
 * @type {Readonly<Record<string, string>>}
 */
const RETIRED_CLEANUP_STEPS = Object.freeze({
  child_sweep: 'branch_cleanup'
});

/**
 * One stored cleanup step or cursor name, read forward past a retired step.
 *
 * @param {string} step
 * @returns {string}
 */
function currentCleanupStep(step) {
  return Object.hasOwn(RETIRED_CLEANUP_STEPS, step)
    ? RETIRED_CLEANUP_STEPS[step]
    : step;
}

/**
 * @param {unknown} entry
 * @returns {QueueEntry|null}
 */
function normalizeEntry(entry) {
  if (!isRecord(entry) || typeof entry.bead_id !== 'string') {
    return null;
  }
  const normalized = {
    ...entry,
    ...(Object.hasOwn(entry, 'request_origin')
      ? { request_origin: normalizeRequestOrigin(entry.request_origin) }
      : {}),
    bead_id: entry.bead_id,
    added_at: typeof entry.added_at === 'number' ? entry.added_at : 0,
    merge_sha: isSha(entry.merge_sha)
      ? String(entry.merge_sha).toLowerCase()
      : null,
    ...(Object.hasOwn(entry, 'other_merge_shas')
      ? {
          other_merge_shas: Array.isArray(entry.other_merge_shas)
            ? entry.other_merge_shas.map((sha) =>
                isSha(sha) ? sha.toLowerCase() : null
              )
            : [null]
        }
      : {}),
    cleanup_cursor:
      typeof entry.cleanup_cursor === 'string' &&
      entry.cleanup_cursor.length > 0
        ? currentCleanupStep(entry.cleanup_cursor)
        : null,
    head_ref:
      typeof entry.head_ref === 'string' && entry.head_ref.length > 0
        ? entry.head_ref
        : null,
    pr_url:
      typeof entry.pr_url === 'string' && entry.pr_url.length > 0
        ? entry.pr_url
        : null,
    serial_lane_id:
      typeof entry.serial_lane_id === 'string' &&
      serialLaneIndex(entry.serial_lane_id) !== null
        ? entry.serial_lane_id
        : undefined
  };
  Reflect.deleteProperty(normalized, 'armed_by_lane');
  return normalized;
}

/**
 * @param {string} bead_id
 * @param {number} added_at
 * @returns {QueueEntry}
 */
function makeQueueEntry(bead_id, added_at) {
  return {
    bead_id,
    added_at,
    merge_sha: null,
    cleanup_cursor: null,
    head_ref: null,
    pr_url: null
  };
}

/**
 * @param {unknown} arr
 * @param {boolean} [done]
 * @returns {QueueEntry[]}
 */
function normalizeLane(arr, done = false) {
  if (!Array.isArray(arr)) {
    return [];
  }
  /** @type {Map<string,QueueEntry>} */
  const seen = new Map();
  for (const raw of arr) {
    const e = normalizeEntry(raw);
    if (!e) {
      continue;
    }
    const first = seen.get(e.bead_id);
    if (!first) {
      seen.set(e.bead_id, e);
    } else if (done) {
      // One visible lane row must not hide conflicting completion records.
      first.other_merge_shas = [
        ...(first.other_merge_shas ?? []),
        e.merge_sha ?? null,
        ...(e.other_merge_shas ?? [])
      ];
    }
  }
  return [...seen.values()];
}

/**
 * How many surviving guard verdicts one attempt keeps, and how much of the
 * command each keeps (UI-1xcd §1, implementation review 2026-08-04).
 *
 * `queue.json` is durable and rewritten on every attempt update, so an
 * unbounded append is a file that grows for as long as a session keeps warning.
 * The EARLIEST warnings are the ones kept: the first occurrence is what explains
 * how a session got where it did, and a full record stops changing.
 *
 * @type {number}
 */
export const GUARD_WARNINGS_CAP = 50;

/** @type {number} */
export const GUARD_WARNING_COMMAND_MAX = 500;

/**
 * Normalize a guard-warning list onto its bounded shape.
 *
 * @param {unknown[]} raw
 * @returns {{ reason: string, command: string|null, at: number }[]}
 */
function boundGuardWarnings(raw) {
  /** @type {{ reason: string, command: string|null, at: number }[]} */
  const out = [];
  for (const entry of raw) {
    if (out.length >= GUARD_WARNINGS_CAP) {
      break;
    }
    if (!isRecord(entry)) {
      continue;
    }
    const command =
      typeof entry.command === 'string'
        ? entry.command.slice(0, GUARD_WARNING_COMMAND_MAX)
        : null;
    out.push({
      reason: typeof entry.reason === 'string' ? entry.reason : '',
      command,
      at: typeof entry.at === 'number' ? entry.at : 0
    });
  }
  return out;
}

/**
 * Normalize a held-verdict list onto its bounded shape, on the same terms as
 * {@link boundGuardWarnings}: a session that keeps deferring must not grow
 * `queue.json` without limit, and a malformed entry is dropped rather than
 * carried into the pairing.
 *
 * @param {unknown[]} raw
 * @returns {{ tool_use_id: string, command: string, at: number, log_offset: number|null }[]}
 */
function boundGuardPending(raw) {
  /** @type {{ tool_use_id: string, command: string, at: number, log_offset: number|null }[]} */
  const out = [];
  for (const entry of raw) {
    if (out.length >= GUARD_WARNINGS_CAP) {
      break;
    }
    if (!isRecord(entry) || typeof entry.tool_use_id !== 'string') {
      continue;
    }
    out.push({
      tool_use_id: entry.tool_use_id,
      command:
        typeof entry.command === 'string'
          ? entry.command.slice(0, GUARD_WARNING_COMMAND_MAX)
          : '',
      at: typeof entry.at === 'number' ? entry.at : 0,
      log_offset: typeof entry.log_offset === 'number' ? entry.log_offset : null
    });
  }
  return out;
}

/**
 * @param {unknown} value
 * @returns {{ pid: number, pgid: number, started_at: number }|null}
 */
function normalizeProcessIdentity(value) {
  const pid = isRecord(value) ? value.pid : null;
  const pgid = isRecord(value) ? value.pgid : null;
  const started_at = isRecord(value) ? value.started_at : null;
  if (
    !isRecord(value) ||
    typeof pid !== 'number' ||
    !Number.isInteger(pid) ||
    typeof pgid !== 'number' ||
    !Number.isInteger(pgid) ||
    typeof started_at !== 'number' ||
    !Number.isFinite(started_at) ||
    pid <= 0 ||
    pgid <= 0
  ) {
    return null;
  }
  return {
    pid,
    pgid,
    started_at
  };
}

/**
 * @param {unknown} value
 * @returns {Attempt['control']}
 */
function normalizeAttemptControl(value) {
  const requested_at = isRecord(value) ? value.requested_at : null;
  if (
    !isRecord(value) ||
    value.kind !== 'pause' ||
    !Object.hasOwn(ATTEMPT_CONTROL_TRANSITIONS, String(value.phase)) ||
    typeof requested_at !== 'number' ||
    !Number.isFinite(requested_at)
  ) {
    return null;
  }
  return {
    kind: 'pause',
    phase: /** @type {NonNullable<Attempt['control']>['phase']} */ (
      value.phase
    ),
    requested_at,
    ...(isRecord(value.intent) &&
    value.intent.reason === 'account_preempt' &&
    typeof value.intent.from === 'string' &&
    typeof value.intent.to === 'string' &&
    typeof value.intent.window === 'string' &&
    typeof value.intent.pct === 'number' &&
    Number.isFinite(value.intent.pct)
      ? { intent: /** @type {AccountPreemptIntent} */ ({ ...value.intent }) }
      : {}),
    ...(isRecord(value.intent) &&
    value.intent.reason === 'withdraw' &&
    typeof value.intent.from_status === 'string' &&
    value.intent.from_status.length > 0
      ? {
          intent: /** @type {WithdrawIntent} */ ({
            reason: 'withdraw',
            from_status: value.intent.from_status,
            from_cause:
              typeof value.intent.from_cause === 'string' &&
              value.intent.from_cause.length > 0
                ? value.intent.from_cause
                : null
          })
        }
      : {}),
    last_error:
      typeof value.last_error === 'string' && value.last_error.length > 0
        ? value.last_error
        : null
  };
}

/**
 * @param {unknown} value
 * @returns {Record<string, unknown>|null}
 */
function normalizeJsonRecord(value) {
  return isRecord(value) ? clone(value) : null;
}

/**
 * @param {unknown} value
 * @returns {DiscardOperation['backup']}
 */
function normalizeDiscardBackup(value) {
  if (
    !isRecord(value) ||
    typeof value.path !== 'string' ||
    value.path.length === 0 ||
    typeof value.manifest_sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(value.manifest_sha256) ||
    typeof value.verified_at !== 'number' ||
    !Number.isFinite(value.verified_at)
  ) {
    return null;
  }
  return {
    path: value.path,
    manifest_sha256: value.manifest_sha256,
    verified_at: value.verified_at
  };
}

/**
 * @param {unknown} value
 * @param {string} operation_id
 * @returns {DiscardOperation|null}
 */
function normalizeDiscardOperation(value, operation_id) {
  if (
    !isRecord(value) ||
    typeof operation_id !== 'string' ||
    operation_id.length === 0 ||
    typeof value.bead_id !== 'string' ||
    value.bead_id.length === 0 ||
    typeof value.phase !== 'string' ||
    value.phase.length === 0 ||
    typeof value.requested_at !== 'number' ||
    !Number.isFinite(value.requested_at) ||
    (value.mode !== 'undecided' &&
      value.mode !== 'unmerged' &&
      value.mode !== 'merged_revert')
  ) {
    return null;
  }
  const source_snapshot = normalizeJsonRecord(value.source_snapshot);
  if (!source_snapshot) {
    return null;
  }
  return {
    operation_id,
    bead_id: value.bead_id,
    attempt_id:
      typeof value.attempt_id === 'string' && value.attempt_id.length > 0
        ? value.attempt_id
        : null,
    kind:
      value.kind === 'stale_work_backup_fresh'
        ? 'stale_work_backup_fresh'
        : 'discard',
    requested_at: value.requested_at,
    mode: value.mode,
    phase: value.phase,
    process_identity: normalizeProcessIdentity(value.process_identity),
    source_snapshot,
    backup: normalizeDiscardBackup(value.backup),
    original_pr: normalizeJsonRecord(value.original_pr),
    revert_pr: normalizeJsonRecord(value.revert_pr),
    receipts: normalizeJsonRecord(value.receipts) || {},
    last_error:
      typeof value.last_error === 'string' && value.last_error.length > 0
        ? value.last_error
        : null,
    ...(typeof value.failed_at === 'number' && Number.isFinite(value.failed_at)
      ? { failed_at: value.failed_at }
      : {}),
    abandoned_at:
      typeof value.abandoned_at === 'number' &&
      Number.isFinite(value.abandoned_at)
        ? value.abandoned_at
        : null,
    abandon_resume:
      value.abandon_resume === 'continued' ||
      value.abandon_resume === 'gone' ||
      value.abandon_resume === 'recycled'
        ? value.abandon_resume
        : null
  };
}

/**
 * @param {unknown} raw
 * @returns {Record<string, DiscardOperation>}
 */
function normalizeDiscardOperations(raw) {
  /** @type {Record<string, DiscardOperation>} */
  const operations = {};
  if (!isRecord(raw)) {
    return operations;
  }
  for (const [operation_id, value] of Object.entries(raw)) {
    const operation = normalizeDiscardOperation(value, operation_id);
    if (operation) {
      operations[operation_id] = operation;
    }
  }
  return operations;
}

/**
 * Normalize one interactive session's last assistant line; any malformed
 * value reads as null.
 *
 * @param {unknown} raw
 * @returns {InteractiveLastMessage|null}
 */
function normalizeLastMessage(raw) {
  if (!isRecord(raw) || typeof raw.text !== 'string' || raw.text.length === 0) {
    return null;
  }
  /** @type {InteractiveLastMessage} */
  const message = {
    text: raw.text,
    at: finiteOrNull(raw.at)
  };
  // The conversation fields ride only when a conversation pass wrote them,
  // so a legacy record normalizes to exactly its old shape.
  if (Object.hasOwn(raw, 'excerpt')) {
    message.excerpt = stringOrNullValue(raw.excerpt);
  }
  if (Object.hasOwn(raw, 'first_line')) {
    message.first_line = stringOrNullValue(raw.first_line);
  }
  if (Object.hasOwn(raw, 'event_at')) {
    message.event_at = finiteOrNull(raw.event_at);
  }
  if (
    isRecord(raw.result_evidence) &&
    typeof raw.result_evidence.identity === 'string' &&
    isRecord(raw.result_evidence.outcome)
  ) {
    message.result_evidence =
      /** @type {import('./result-record.js').ResultEvidence} */ (
        /** @type {unknown} */ (raw.result_evidence)
      );
  }
  return message;
}

/**
 * @param {unknown} value
 * @returns {number|null}
 */
function finiteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * @param {unknown} value
 * @returns {string|null}
 */
function stringOrNullValue(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * Normalize a conversation's processing state; a record without a stop label
 * is no conversation, and each malformed sub-object reads as null.
 *
 * @param {unknown} raw
 * @returns {ConversationState|null}
 */
function normalizeConversation(raw) {
  if (!isRecord(raw) || typeof raw.stop !== 'string' || !raw.stop) {
    return null;
  }
  const result_raw = raw.result;
  const result =
    isRecord(result_raw) &&
    (result_raw.kind === 'handoff' ||
      result_raw.kind === 'takeover' ||
      result_raw.kind === 'hold' ||
      result_raw.kind === 'fix_wait' ||
      result_raw.kind === 'auto_proceed') &&
    stringOrNullValue(result_raw.line) !== null &&
    finiteOrNull(result_raw.at) !== null
      ? {
          kind: /** @type {ConversationResultKind} */ (result_raw.kind),
          line: String(result_raw.line),
          at: /** @type {number} */ (result_raw.at)
        }
      : null;
  const handoff_raw = raw.handoff;
  const target_raw = isRecord(handoff_raw) ? handoff_raw.target : null;
  /** @type {ConversationHandoffTarget|null} */
  const target =
    isRecord(target_raw) &&
    (target_raw.kind === 'cleanup' ||
      target_raw.kind === 'condition_wait' ||
      target_raw.kind === 'discard' ||
      target_raw.kind === 'verify_hold' ||
      target_raw.kind === 'merge_gate' ||
      target_raw.kind === 'repo_operation' ||
      target_raw.kind === 'foreign_handoff' ||
      target_raw.kind === 'stale_residue' ||
      target_raw.kind === 'quickfix_landing') &&
    typeof target_raw.identity === 'string'
      ? { kind: target_raw.kind, identity: target_raw.identity }
      : null;
  const handoff =
    isRecord(handoff_raw) &&
    stringOrNullValue(handoff_raw.line) !== null &&
    (handoff_raw.source === 'result_line' ||
      handoff_raw.source === 'button' ||
      handoff_raw.source === 'auto_proceed') &&
    finiteOrNull(handoff_raw.reserved_at) !== null
      ? {
          line: String(handoff_raw.line),
          source: /** @type {ConversationHandoff['source']} */ (
            handoff_raw.source
          ),
          message_at: finiteOrNull(handoff_raw.message_at),
          reserved_at: /** @type {number} */ (handoff_raw.reserved_at),
          target,
          started_at: finiteOrNull(handoff_raw.started_at),
          // Never downgrade a malformed reservation to an ordinary handoff.
          // The scheduler checks the original confirmation before every effect.
          ...(handoff_raw.prerequisite_check === true
            ? { prerequisite_check: true }
            : {}),
          ...(Object.hasOwn(handoff_raw, 'prerequisite')
            ? {
                prerequisite:
                  /** @type {import('./result-record.js').Prerequisite} */ (
                    handoff_raw.prerequisite
                  )
              }
            : {}),
          ...(isRecord(handoff_raw.registrations)
            ? {
                registrations: /** @type {Record<string,Registration>} */ (
                  handoff_raw.registrations
                )
              }
            : {}),
          ...(typeof handoff_raw.prerequisite_error === 'string'
            ? { prerequisite_error: handoff_raw.prerequisite_error }
            : {})
        }
      : null;
  const opened_failure = normalizeOpenedFailure(raw.opened_failure);
  const reverify = normalizeReverifyBasis(raw.reverify);
  const conflict_target = normalizeReverifyPair(raw.conflict_target);
  return {
    stop: raw.stop,
    ...(isRecord(raw.reentry)
      ? {
          reentry: /** @type {import('./conversation-reentry.js').Reentry} */ (
            raw.reentry
          )
        }
      : {}),
    ...(typeof raw.answer_receipt === 'string'
      ? { answer_receipt: raw.answer_receipt }
      : {}),
    ...(conflict_target ? { conflict_target } : {}),
    ...(raw.early_diagnosis === true ? { early_diagnosis: true } : {}),
    wait_id: stringOrNullValue(raw.wait_id),
    processed_message_at: finiteOrNull(raw.processed_message_at),
    ...(typeof raw.result_record_row === 'string' && raw.result_record_row
      ? {
          result_record_row: raw.result_record_row,
          result_record_version: raw.result_record_version === 1 ? 1 : null,
          ...(raw.result_record_version === 1 &&
          raw.prerequisite_handoff === true
            ? {
                prerequisite_handoff: true,
                ...(raw.prerequisite_check === true
                  ? { prerequisite_check: true }
                  : {})
              }
            : {})
        }
      : {}),
    ...(typeof raw.processed_result_identity === 'string'
      ? {
          processed_result_identity: raw.processed_result_identity
        }
      : {}),
    ...(isRecord(raw.confirmed_results)
      ? {
          confirmed_results:
            /** @type {Record<string, import('./result-record.js').ConfirmedRecord>} */ (
              raw.confirmed_results
            )
        }
      : {}),
    message_excerpt: stringOrNullValue(raw.message_excerpt),
    result,
    handoff,
    takeover_notified_at: finiteOrNull(raw.takeover_notified_at),
    ...(finiteOrNull(raw.answer_warned_at) !== null
      ? { answer_warned_at: Number(raw.answer_warned_at) }
      : {}),
    ...(raw.handback_allowed === true ? { handback_allowed: true } : {}),
    ...(reverify ? { reverify } : {}),
    ...(isRecord(raw.verify_hold) &&
    typeof raw.verify_hold.head_sha === 'string' &&
    raw.verify_hold.head_sha.length > 0
      ? {
          verify_hold: {
            pr_url: stringOrNullValue(raw.verify_hold.pr_url),
            head_sha: raw.verify_hold.head_sha
          }
        }
      : {}),
    ...(opened_failure ? { opened_failure } : {})
  };
}

/**
 * @param {unknown} raw
 * @returns {OpenedFailure|null}
 */
function normalizeOpenedFailure(raw) {
  if (
    !isRecord(raw) ||
    !isRecord(raw.target) ||
    stringOrNullValue(raw.target.kind) === null ||
    typeof raw.target.identity !== 'string' ||
    stringOrNullValue(raw.fingerprint) === null ||
    stringOrNullValue(raw.repo) === null
  ) {
    return null;
  }
  return {
    target: {
      kind: /** @type {ConversationHandoffTarget['kind']} */ (raw.target.kind),
      identity: raw.target.identity
    },
    fingerprint: String(raw.fingerprint),
    repo: String(raw.repo)
  };
}

/**
 * Normalize the used `자동 진행` fingerprints, dropping malformed entries.
 *
 * @param {unknown} raw
 * @returns {Record<string, AutoProceedUse>}
 */
function normalizeAutoProceedUsed(raw) {
  /** @type {Record<string, AutoProceedUse>} */
  const out = {};
  if (!isRecord(raw)) {
    return out;
  }
  for (const [fingerprint, value] of Object.entries(raw)) {
    if (
      isRecord(value) &&
      stringOrNullValue(value.row_key) !== null &&
      finiteOrNull(value.used_at) !== null &&
      stringOrNullValue(value.line) !== null &&
      stringOrNullValue(value.repo) !== null
    ) {
      out[fingerprint] = {
        row_key: String(value.row_key),
        used_at: Number(value.used_at),
        line: String(value.line),
        repo: String(value.repo)
      };
    }
  }
  return out;
}

/**
 * @typedef {Object} FixWait
 * @property {string} bead_id
 * @property {string} rig
 * @property {number} entered_at
 * @property {string} failure_identity
 * @property {string} [failure_repo]
 * @property {'waiting'|'rerunning'|'exhausted'|'passed'} state
 * @property {string|null} chain_head
 * @property {string|null} attempt_id
 * @property {string|null} exhausted_reason
 * @property {number} [exhausted_at]
 * @property {string} [rerun_operation_id]
 * @property {number} [rerun_manual_run_id]
 * @property {string} [rerun_request_id] - The one check request a manual
 * verify's rerun sends, so a restart or a lost reply repeats that request
 * instead of starting another run.
 * @property {string} [rerun_from_operation_id] - The failed deploy run a
 * landing rerun re-runs (UI-1fss §4.2): its verdict is read from the run whose
 * `retry_of` names this one.
 * @property {string[]} used_identities
 * @property {'result_line'|'observed'} [source] - How the wait was entered
 * (UI-8ufc): a conversation's `수정 대기` result line, or the Worker's own
 * observation of a discovered-from fix Bead. An absent value, including a
 * record from before the field, reads as `result_line`.
 * @property {number} [answer_at] - The time of the conversation answer this
 * wait was taken from, so a restart recognizes its own saved wait.
 */

/**
 * @param {unknown} value
 * @returns {FixWait|null}
 */
function normalizeFixWait(value) {
  if (
    !isRecord(value) ||
    !stringOrNullValue(value.bead_id) ||
    !stringOrNullValue(value.rig) ||
    !stringOrNullValue(value.failure_identity) ||
    finiteOrNull(value.entered_at) === null ||
    !['waiting', 'rerunning', 'exhausted', 'passed'].includes(
      String(value.state)
    )
  ) {
    return null;
  }
  return {
    bead_id: String(value.bead_id),
    rig: String(value.rig),
    entered_at: Number(value.entered_at),
    failure_identity: String(value.failure_identity),
    ...(stringOrNullValue(value.failure_repo)
      ? { failure_repo: String(value.failure_repo) }
      : {}),
    state: /** @type {FixWait['state']} */ (value.state),
    chain_head: stringOrNullValue(value.chain_head),
    attempt_id: stringOrNullValue(value.attempt_id),
    exhausted_reason: stringOrNullValue(value.exhausted_reason),
    ...(finiteOrNull(value.exhausted_at) !== null
      ? { exhausted_at: Number(value.exhausted_at) }
      : {}),
    ...(stringOrNullValue(value.rerun_operation_id)
      ? { rerun_operation_id: String(value.rerun_operation_id) }
      : {}),
    ...(Number.isSafeInteger(value.rerun_manual_run_id) &&
    Number(value.rerun_manual_run_id) > 0
      ? { rerun_manual_run_id: Number(value.rerun_manual_run_id) }
      : {}),
    ...(stringOrNullValue(value.rerun_request_id)
      ? { rerun_request_id: String(value.rerun_request_id) }
      : {}),
    ...(stringOrNullValue(value.rerun_from_operation_id)
      ? { rerun_from_operation_id: String(value.rerun_from_operation_id) }
      : {}),
    used_identities: Array.isArray(value.used_identities)
      ? value.used_identities.filter((id) => typeof id === 'string')
      : [String(value.failure_identity)],
    ...(value.source === 'observed' || value.source === 'result_line'
      ? { source: value.source }
      : {}),
    ...(finiteOrNull(value.answer_at) !== null
      ? { answer_at: Number(value.answer_at) }
      : {})
  };
}

/**
 * Whether an interactive record is an unsettled conversation holding a
 * handoff reservation (UI-nuwy §3.4) — the one record no launch may replace.
 * Every conversation kind holds one the same way (UI-18a5 §3.4).
 *
 * @param {InteractiveSession|undefined} record
 * @returns {boolean}
 */
export function holdsHandoffReservation(record) {
  return (
    !!record && record.settled_at === null && !!record.conversation?.handoff
  );
}

/**
 * Whether any of a Bead's interactive records holds a handoff reservation,
 * whatever its kind: a new conversation for that Bead must wait for the pass
 * that settles it (UI-18a5 §3.4 진행 중 조작).
 *
 * @param {Record<string, InteractiveSession>|undefined} sessions
 * @param {string} bead_id
 * @returns {boolean}
 */
export function beadHoldsHandoffReservation(sessions, bead_id) {
  return Object.values(sessions || {}).some(
    (record) => record.bead_id === bead_id && holdsHandoffReservation(record)
  );
}

/**
 * Only the PR failure conversation can take this resolver's place. The
 * reservation survives the pane's disappearance until handoff settlement.
 *
 * @param {any} record
 * @param {string|null|undefined} url
 * @param {string|null|undefined} head
 */
function matchesConflictConversation(record, url, head) {
  if (!record || record.kind !== 'resolve' || record.settled_at != null) {
    return false;
  }
  const conversation = record.conversation;
  const hold =
    conversation?.conflict_target ??
    conversation?.verify_hold ??
    conversation?.reverify;
  if (hold) {
    return (
      (!url || !hold.pr_url || hold.pr_url === url) &&
      (!head || hold.head_sha === head)
    );
  }
  const target =
    conversation?.handoff?.target ?? conversation?.opened_failure?.target;
  return (
    target?.kind === 'merge_gate' &&
    (!head || target.identity === 'merge_gate:' + head)
  );
}

/**
 * Check the opening journal and the live record in the same synchronous
 * turn as the attempt write. An unconfirmed opening is still an owner.
 *
 * @param {string} workspace
 * @param {Queue} q
 * @param {string} subject
 * @param {string} [root]
 * @param {string|null} [head]
 * @param {string|null} [url]
 */
export function conflictConversationOwns(
  workspace,
  q,
  subject,
  root = subject,
  head = null,
  url = null
) {
  const intent = q.completion_intents?.[root];
  const pr_url = url || intent?.subject.pr_url;
  for (const id of new Set([root, subject])) {
    const key = id + ':resolve';
    const opening = recoverConversationOpening(workspace, key);
    if (
      opening === 'pending' ||
      matchesConflictConversation(opening, pr_url, head) ||
      matchesConflictConversation(q.interactive_sessions?.[key], pr_url, head)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * The reverse check runs just before the launcher reserves its window.
 *
 * @param {Queue} q
 * @param {any} record
 */
export function conflictAttemptOwns(q, record) {
  if (record.kind !== 'resolve') {
    return false;
  }
  return Object.values(q.attempts).some((attempt) => {
    if (
      !attempt.conflict_resolution ||
      !(
        attempt.status === 'running' ||
        attempt.status === 'paused' ||
        hubWindowPending(attempt)
      )
    ) {
      return false;
    }
    const entry = q.merge_queue.find(
      (item) =>
        item.resolution?.state !== 'invalid' &&
        item.resolution?.subject_bead_id === attempt.bead_id
    );
    const root = entry?.bead_id || attempt.bead_id;
    if (root !== record.bead_id && attempt.bead_id !== record.bead_id) {
      return false;
    }
    const resolution = entry?.resolution;
    const head =
      resolution && resolution.state !== 'invalid'
        ? resolution.dispatch_head_sha
        : attempt.head_oid;
    return matchesConflictConversation(
      record,
      attempt.pr_url || q.completion_intents[root]?.subject.pr_url,
      head
    );
  });
}

/**
 * Match correctHubRetryHistory's start order. A restart can lower the next
 * recorded count, but a single retry can only raise it by one.
 *
 * @param {Queue} queue
 * @param {Attempt} attempt
 * @param {string} origin
 */
function correctedConflictRetry(queue, attempt, origin) {
  const previous = Object.values(queue.attempts).filter(
    (item) =>
      item.attempt_id !== attempt.attempt_id &&
      item.bead_id === attempt.bead_id &&
      item.retry?.origin_attempt_id === origin
  );
  const history = [...previous, attempt].sort(
    (a, b) => (a.started_at ?? 0) - (b.started_at ?? 0)
  );
  if (history[0].attempt_id !== origin || history.at(-1) !== attempt) {
    return false;
  }
  return history.every((item, index) => {
    const retry = item.retry;
    const recorded = retry?.recorded_attempts;
    const prior = history[index - 1]?.retry?.recorded_attempts ?? 0;
    return (
      (item === attempt || item.status === 'superseded') &&
      item.conflict_resolution &&
      item.repo === attempt.repo &&
      item.target_base === attempt.target_base &&
      item.hub_retry_excluded === true &&
      item.transport === 'hub' &&
      item.runner === 'codex' &&
      item.exec !== 'session' &&
      item.cause === 'session_failed:no_result' &&
      item.exit == null &&
      !item.verify_result &&
      !item.quickfix_landing &&
      !item.merge_sha &&
      !item.receipt_check &&
      retry?.cause === item.cause &&
      !retry.exhausted &&
      (retry.base_moved_count ?? 0) === 0 &&
      retry.attempts === 0 &&
      typeof recorded === 'number' &&
      Number.isInteger(recorded) &&
      recorded > 0 &&
      recorded <= Math.min(retry.max, RETRY_MAX, prior + 1)
    );
  });
}

/**
 * A retry click may have changed only the ledger's due time. The origin
 * and the consumed count, never that timestamp, identify the same rung.
 *
 * @param {Queue} queue
 * @param {Attempt} attempt
 * @param {boolean} [allow_missing]
 */
export function conflictRetryValid(queue, attempt, allow_missing = false) {
  const retry = attempt.retry;
  if (
    !attempt.conflict_resolution ||
    attempt.verify_repair ||
    attempt.status !== 'retry_wait' ||
    attempt.withdrawn ||
    !retry?.origin_attempt_id ||
    !Number.isFinite(retry.next_at) ||
    retry.exhausted ||
    !Number.isInteger(retry.max) ||
    !Number.isInteger(retry.attempts) ||
    retry.attempts < 0 ||
    retry.attempts > Math.min(retry.max, RETRY_MAX) ||
    (retry.base_moved_count ?? 0) >= 3
  ) {
    return false;
  }
  const origin = queue.attempts[retry.origin_attempt_id];
  if (
    !origin?.conflict_resolution ||
    origin.bead_id !== attempt.bead_id ||
    origin.retry?.origin_attempt_id !== origin.attempt_id ||
    origin.repo !== attempt.repo ||
    origin.target_base !== attempt.target_base ||
    (retry.attempts === 0 &&
      !correctedConflictRetry(queue, attempt, retry.origin_attempt_id))
  ) {
    return false;
  }
  const matches = queue.lineages.filter(
    (row) => row.bead_id === attempt.bead_id
  );
  if (!matches.length) {
    return (
      allow_missing &&
      !Object.values(queue.attempts).some(
        (other) =>
          other.bead_id === attempt.bead_id &&
          other.attempt_id !== attempt.attempt_id &&
          (other.status === 'retry_wait' ||
            other.status === 'running' ||
            hubWindowPending(other))
      )
    );
  }
  const [lineage] = matches;
  return (
    matches.length === 1 &&
    lineage.origin_attempt_id === retry.origin_attempt_id &&
    lineage.attempts === retry.attempts &&
    (lineage.base_moved_count ?? 0) === (retry.base_moved_count ?? 0) &&
    lineage.cause === retry.cause &&
    Number.isFinite(lineage.next_at)
  );
}

/**
 * Normalize the per-bead refusal records, dropping malformed entries.
 *
 * @param {unknown} raw
 * @returns {Record<string, ConversationRefusal>}
 */
function normalizeConversationRefusals(raw) {
  /** @type {Record<string, ConversationRefusal>} */
  const out = {};
  if (!isRecord(raw)) {
    return out;
  }
  for (const [bead_id, value] of Object.entries(raw)) {
    if (
      isRecord(value) &&
      stringOrNullValue(value.reason) !== null &&
      finiteOrNull(value.at) !== null &&
      (value.kind === 'resolve' ||
        value.kind === 'external_resume' ||
        value.kind === 'spec_authoring')
    ) {
      out[bead_id] = {
        reason: String(value.reason),
        at: /** @type {number} */ (value.at),
        kind: value.kind,
        ...(stringOrNullValue(value.row_identity)
          ? { row_identity: String(value.row_identity) }
          : {})
      };
    }
  }
  return out;
}

/**
 * Normalize durable interactive panes, dropping records without an identity.
 *
 * @param {unknown} raw
 * @returns {Record<string, InteractiveSession>}
 */
function normalizeInteractiveSessions(raw) {
  /** @type {Record<string, InteractiveSession>} */
  const sessions = {};
  if (!isRecord(raw)) {
    return sessions;
  }
  for (const value of Object.values(raw)) {
    if (
      !isRecord(value) ||
      !['bead_id', 'pane_id', 'tmux_session', 'tmux_window'].every(
        (key) => typeof value[key] === 'string' && value[key].trim().length > 0
      ) ||
      !INTERACTIVE_SESSION_KINDS.includes(
        /** @type {InteractiveSession['kind']} */ (value.kind)
      ) ||
      (value.provider !== 'claude' &&
        value.provider !== 'codex' &&
        value.provider !== 'agy') ||
      (value.state !== 'live' && value.state !== 'exiting') ||
      typeof value.launched_at !== 'number' ||
      !Number.isFinite(value.launched_at)
    ) {
      continue;
    }
    /** @param {string} key */
    const stringOrNull = (key) =>
      typeof value[key] === 'string' && value[key].length > 0
        ? value[key]
        : null;
    /** @param {string} key */
    const numberOrNull = (key) =>
      typeof value[key] === 'number' && Number.isFinite(value[key])
        ? value[key]
        : null;
    const bead_id = String(value.bead_id);
    const authoring =
      value.kind === 'spec_authoring' ? authoringOrigin(value.authoring) : null;
    const startup_wait = normalizeStartupWait(value.startup_wait);
    const startup_passed_at = numberOrNull('startup_passed_at');
    const startup_unseen_notified_at = numberOrNull(
      'startup_unseen_notified_at'
    );
    const startup_advance_count =
      Number.isSafeInteger(value.startup_advance_count) &&
      /** @type {number} */ (value.startup_advance_count) > 0
        ? /** @type {number} */ (value.startup_advance_count)
        : 0;
    /** @type {string[]} */
    const startup_advance_fingerprints = Array.isArray(
      value.startup_advance_fingerprints
    )
      ? [
          ...new Set(
            value.startup_advance_fingerprints.filter(
              (fingerprint) =>
                typeof fingerprint === 'string' && fingerprint.length > 0
            )
          )
        ]
      : [];
    sessions[`${bead_id}:${value.kind}`] = {
      bead_id,
      kind: /** @type {InteractiveSession['kind']} */ (value.kind),
      provider: value.provider,
      pane_id: String(value.pane_id),
      tmux_session: String(value.tmux_session),
      tmux_window: String(value.tmux_window),
      mux: stringOrNull('mux') ?? 'tmux',
      launched_at: value.launched_at,
      state: value.state,
      session_id: stringOrNull('session_id'),
      session_id_source:
        value.session_id_source === 'launch' ||
        value.session_id_source === 'pane_option' ||
        value.session_id_source === 'hub_list'
          ? value.session_id_source
          : null,
      mode:
        value.mode === 'fork' ||
        value.mode === 'fresh' ||
        value.mode === 'resume'
          ? value.mode
          : null,
      source:
        value.source === 'attempt' ||
        value.source === 'session_ref' ||
        value.source === 'fresh' ||
        value.source === 'recovered'
          ? value.source
          : null,
      forked_from: stringOrNull('forked_from'),
      fallback_reason: stringOrNull('fallback_reason'),
      attempt_id: stringOrNull('attempt_id'),
      failure_class: stringOrNull('failure_class'),
      cwd: stringOrNull('cwd'),
      last_seen_alive_at: numberOrNull('last_seen_alive_at'),
      settled_at: numberOrNull('settled_at'),
      settled_by:
        value.settled_by === 'merged' ||
        value.settled_by === 'forced' ||
        value.settled_by === 'done' ||
        value.settled_by === 'discard' ||
        value.settled_by === 'bd_closed'
          ? value.settled_by
          : null,
      exit_requested_at: numberOrNull('exit_requested_at'),
      defer_since: numberOrNull('defer_since'),
      turn_state:
        value.turn_state === 'running' ||
        value.turn_state === 'question' ||
        value.turn_state === 'limit' ||
        value.turn_state === 'idle'
          ? value.turn_state
          : null,
      turn_state_since: numberOrNull('turn_state_since'),
      last_message: normalizeLastMessage(value.last_message),
      last_message_read_at: numberOrNull('last_message_read_at'),
      ...(typeof value.codex_limit_reason === 'string' &&
      value.codex_limit_reason
        ? { codex_limit_reason: value.codex_limit_reason }
        : {}),
      conversation: normalizeConversation(value.conversation),
      ...(value.kind === 'resolve' &&
      (value.shared_kind === 'verify' || value.shared_kind === 'deploy')
        ? { shared_kind: value.shared_kind }
        : {}),
      ...(typeof value.opening_id === 'string' && authoringId(value.opening_id)
        ? { opening_id: value.opening_id }
        : {}),
      ...(authoring ? { authoring } : {}),
      ...(startup_wait ? { startup_wait } : {}),
      ...(startup_passed_at === null ? {} : { startup_passed_at }),
      ...(startup_advance_count > 0 ? { startup_advance_count } : {}),
      ...(startup_advance_fingerprints.length > 0
        ? { startup_advance_fingerprints }
        : {}),
      ...(typeof value.codex_project_untrusted === 'boolean'
        ? { codex_project_untrusted: value.codex_project_untrusted }
        : {}),
      ...(startup_unseen_notified_at === null
        ? {}
        : { startup_unseen_notified_at })
    };
  }
  return sessions;
}

/**
 * @param {Queue} queue
 * @param {string} root
 * @param {InteractiveSession} record
 */
function recordAuthoringOpening(queue, root, record) {
  if (!record.authoring || record.session_id === null) {
    return true;
  }
  const opening = authoringOpening({
    ...record.authoring,
    version: AUTHORING_VERSION,
    session: record.session_id,
    root,
    target: record.bead_id
  });
  if (!opening) {
    return false;
  }
  if (Object.hasOwn(queue.authoring_openings, opening.session)) {
    return isDeepStrictEqual(
      queue.authoring_openings[opening.session],
      opening
    );
  }
  queue.authoring_openings[opening.session] = opening;
  return true;
}

/** @typedef {ResolveOpening & { reservation?: { root: string, target: string } }} StoredResolveOpening */

/**
 * @param {Queue} queue
 * @param {string} root
 * @param {InteractiveSession} record
 */
function recordResolveOpening(queue, root, record) {
  if (record.shared_kind) {
    const group = queue.repo_resolutions[record.shared_kind];
    const active = group?.active;
    if (
      !group ||
      !active ||
      active.opening_id !== record.opening_id ||
      active.item.row !== record.bead_id ||
      active.launched_at !== record.launched_at ||
      active.provider !== record.provider ||
      (active.session_id && active.session_id !== record.session_id)
    ) {
      return false;
    }
    if (record.session_id) {
      const prior = queue.resolve_openings[record.session_id];
      if (prior && prior.opening_id !== record.opening_id) {
        if (
          group.history.at(-1)?.opening_id !== prior.opening_id ||
          liveResolveOpening(queue, root, record.session_id)
        ) {
          return false;
        }
        delete queue.resolve_openings[record.session_id];
      }
      active.session_id = record.session_id;
    }
    if (active.reason === '개설 결과 확인 필요') {
      delete active.reason;
    }
  }
  if (
    record.kind !== 'resolve' &&
    !(record.kind === 'inquiry' && isNoProgressStop(record.conversation?.stop))
  ) {
    return;
  }
  const opening = resolveOpening({
    version: RESOLVE_VERSION,
    root,
    session: record.session_id,
    row: record.bead_id,
    opening_id: record.opening_id
  });
  if (opening && !Object.hasOwn(queue.resolve_openings, opening.session)) {
    queue.resolve_openings[opening.session] = opening;
  }
}

/**
 * @param {Queue} queue
 * @param {string} root
 * @param {string} session
 * @returns {StoredResolveOpening|null}
 */
function liveResolveOpening(queue, root, session) {
  if (!Object.hasOwn(queue.resolve_openings, session)) {
    return null;
  }
  const opening = queue.resolve_openings[session];
  if (opening.root !== root) {
    return null;
  }
  return ['resolve', 'inquiry'].some((kind) => {
    const record = queue.interactive_sessions[`${opening.row}:${kind}`];
    return (
      record?.opening_id === opening.opening_id &&
      record.session_id === session &&
      record.state === 'live' &&
      record.settled_at === null &&
      resolutionMatches(queue, record) &&
      (kind === 'resolve' || isNoProgressStop(record.conversation?.stop))
    );
  })
    ? opening
    : null;
}

/**
 * The `quickfix_landing.cursor` vocabulary — the steps `quickfix-landing.js`
 * records.
 *
 * @type {ReadonlySet<string>}
 */
const QUICKFIX_LANDING_CURSORS = new Set([
  'base_containment',
  'repo_operations',
  'post_merge_jobs',
  'branch_cleanup',
  'parent_close',
  'no_change_close'
]);

/**
 * @typedef {{ repo: string, bead_id: string, attempt_id: string, target_base: string, merged_sha: string, operation_id: string, state: 'queued'|'running'|'retry_pending'|'succeeded', started_at: number|null }} QuickfixDeployWait
 */

/**
 * Normalize one durable `quickfix_landing` record. A stored `cursor` outside
 * {@link QUICKFIX_LANDING_CURSORS} names a retired step no reader judges, so it
 * reads as null and the next write no longer carries it.
 *
 * @param {unknown} value
 * @returns {Attempt['quickfix_landing']}
 */
function normalizeQuickfixLanding(value) {
  if (!isRecord(value)) {
    return null;
  }
  const landing = clone(value);
  if (
    typeof landing.cursor === 'string' &&
    !QUICKFIX_LANDING_CURSORS.has(landing.cursor)
  ) {
    landing.cursor = null;
  }
  return /** @type {Attempt['quickfix_landing']} */ (landing);
}

/**
 * Normalize the env retry ladder stamp (spec §6). A record that cannot name its
 * cause is DROPPED rather than kept: the ladder's whole identity is "this bead
 * keeps failing for THIS reason", and a nameless rung could never be matched to
 * a lineage.
 *
 * @param {unknown} value
 * @returns {Attempt['retry']}
 */
function normalizeAttemptRetry(value) {
  if (
    !isRecord(value) ||
    typeof value.cause !== 'string' ||
    value.cause.length === 0
  ) {
    return null;
  }
  return {
    cause: value.cause,
    ...(typeof value.recorded_attempts === 'number'
      ? { recorded_attempts: value.recorded_attempts }
      : {}),
    ...(value.migrated === 'unclassified_wait'
      ? { migrated: /** @type {const} */ ('unclassified_wait') }
      : {}),
    ...(typeof value.base_moved_count === 'number'
      ? { base_moved_count: value.base_moved_count }
      : {}),
    ...(typeof value.exhausted === 'boolean'
      ? { exhausted: value.exhausted }
      : {}),
    attempts:
      typeof value.attempts === 'number' && Number.isFinite(value.attempts)
        ? value.attempts
        : 1,
    max:
      typeof value.max === 'number' && Number.isFinite(value.max)
        ? value.max
        : RETRY_MAX,
    next_at:
      typeof value.next_at === 'number' && Number.isFinite(value.next_at)
        ? value.next_at
        : null,
    origin_attempt_id:
      typeof value.origin_attempt_id === 'string' &&
      value.origin_attempt_id.length > 0
        ? value.origin_attempt_id
        : null
  };
}

/** @type {ReadonlyArray<string>} */
const REFUSAL_CLASSES = ['transient', 'wait', 'closed', 'permanent'];

/**
 * Normalize the D2 refusal record; a malformed one reads as absent, which is
 * the legacy shape the reconcile sweep already knows how to retry.
 *
 * @param {unknown} value
 * @returns {AutoResumeRefusal|null}
 */
function normalizeAutoResumeRefusal(value) {
  if (
    !isRecord(value) ||
    typeof value.at !== 'number' ||
    !Number.isFinite(value.at) ||
    typeof value.count !== 'number' ||
    !Number.isInteger(value.count) ||
    value.count < 1 ||
    typeof value.kind !== 'string' ||
    !REFUSAL_CLASSES.includes(value.kind)
  ) {
    return null;
  }
  return {
    at: value.at,
    count: value.count,
    kind: /** @type {AutoResumeRefusal['kind']} */ (value.kind),
    next_at:
      typeof value.next_at === 'number' && Number.isFinite(value.next_at)
        ? value.next_at
        : null
  };
}

/**
 * @param {unknown} value
 * @returns {AttemptWithdrawal|null}
 */
function normalizeWithdrawal(value) {
  if (
    !isRecord(value) ||
    typeof value.at !== 'number' ||
    !Number.isFinite(value.at) ||
    typeof value.from_status !== 'string' ||
    value.from_status.length === 0
  ) {
    return null;
  }
  return {
    at: value.at,
    from_status: value.from_status,
    from_cause:
      typeof value.from_cause === 'string' && value.from_cause.length > 0
        ? value.from_cause
        : null
  };
}

/**
 * @param {unknown} value
 * @returns {PrerequisiteWait|null}
 */
function normalizePrerequisiteWait(value) {
  if (
    !isRecord(value) ||
    typeof value.stop_id !== 'string' ||
    value.stop_id.length === 0 ||
    !Array.isArray(value.blockers)
  ) {
    return null;
  }
  return {
    stop_id: value.stop_id,
    blockers: value.blockers.flatMap((blocker) =>
      isRecord(blocker) &&
      typeof blocker.id === 'string' &&
      blocker.id.length > 0 &&
      typeof blocker.status === 'string'
        ? [
            {
              id: blocker.id,
              rig: stringOrNullValue(blocker.rig),
              status: blocker.status
            }
          ]
        : []
    )
  };
}

/**
 * Whether a spec window stayed closed only because the switch was off, and no
 * person has opened it from the card since. Only such a record can be reopened.
 *
 * @param {{ session: string, reason: string|null, clicked_at?: number }|undefined} record
 */
export function specOpeningRefused(record) {
  return (
    record?.session === 'not_launched' &&
    record.reason === 'disabled' &&
    record.clicked_at === undefined
  );
}

/**
 * Normalize a session-lane attempt's window record (UI-lbm5 §4.3). A record
 * that is not an object is dropped; each field keeps only its own type.
 *
 * @param {unknown} value
 * @returns {SessionLaneWindow|null}
 */
function normalizeSessionLaneWindow(value) {
  if (!isRecord(value)) {
    return null;
  }
  /** @param {string} key */
  const text = (key) =>
    typeof value[key] === 'string' && value[key].length > 0
      ? /** @type {string} */ (value[key])
      : null;
  /** @param {string} key */
  const time = (key) =>
    typeof value[key] === 'number' && Number.isFinite(value[key])
      ? /** @type {number} */ (value[key])
      : null;
  const turn_state =
    value.turn_state === 'running' ||
    value.turn_state === 'question' ||
    value.turn_state === 'limit' ||
    value.turn_state === 'idle'
      ? value.turn_state
      : null;
  const startup_wait = normalizeStartupWait(value.startup_wait);
  return {
    pane_id: text('pane_id'),
    tmux_session: text('tmux_session'),
    tmux_window: text('tmux_window'),
    mux: text('mux') ?? 'tmux',
    gone_at: time('gone_at'),
    turn_state,
    turn_state_since: time('turn_state_since'),
    last_message_excerpt: text('last_message_excerpt'),
    processed_message_at: time('processed_message_at'),
    awaiting_answer: value.awaiting_answer === true,
    ...(startup_wait ? { startup_wait } : {})
  };
}

/**
 * Fill an attempt container over its default (all-null) shape.
 *
 * @param {Partial<Attempt> & { attempt_id: string, bead_id: string }} fields
 * @returns {Attempt}
 */
export function makeAttempt(fields) {
  const auto_resume_refusal = normalizeAutoResumeRefusal(
    fields.auto_resume_refusal
  );
  const withdrawn = normalizeWithdrawal(fields.withdrawn);
  const hub_close_hold = normalizeHubCloseHold(fields.hub_close_hold);
  const prerequisite_wait =
    fields.transport === 'hub'
      ? normalizePrerequisiteWait(fields.prerequisite_wait)
      : null;
  /** @type {Partial<Attempt>} */
  const hub_close_times = {};
  if (fields.transport === 'hub') {
    for (const key of /** @type {const} */ ([
      'hub_close_sent_at',
      'hub_release_first_seen_at',
      'prior_window_refused_at',
      'prior_window_delayed_at',
      'prior_window_notified_at'
    ])) {
      const value = fields[key];
      if (typeof value === 'number' && Number.isFinite(value)) {
        hub_close_times[key] = value;
      }
    }
  }
  const session_lane = fields.exec === 'session';
  const interactive =
    session_lane || fields.transport === 'hub'
      ? normalizeSessionLaneWindow(fields.interactive)
      : null;
  return {
    attempt_id: fields.attempt_id,
    bead_id: fields.bead_id,
    ...(typeof fields.shared_placement_id === 'string'
      ? { shared_placement_id: fields.shared_placement_id }
      : {}),
    ...(typeof fields.dispatch_route === 'string' ||
    fields.dispatch_route === null
      ? { dispatch_route: fields.dispatch_route }
      : {}),
    ...(session_lane ? { exec: /** @type {const} */ ('session') } : {}),
    ...(fields.exec_origin === 'handoff'
      ? { exec_origin: fields.exec_origin }
      : {}),
    ...(fields.session_handoff
      ? { session_handoff: fields.session_handoff }
      : {}),
    ...(fields.transport === 'hub' || fields.transport === 'headless'
      ? { transport: fields.transport }
      : {}),
    ...(fields.transport === 'hub' && fields.hub_phase
      ? { hub_phase: fields.hub_phase }
      : {}),
    ...(fields.transport === 'hub' &&
    fields.continuity &&
    typeof fields.continuity.slot === 'boolean'
      ? { continuity: fields.continuity }
      : {}),
    ...(prerequisite_wait ? { prerequisite_wait } : {}),
    ...(fields.discord_delivery
      ? { discord_delivery: fields.discord_delivery }
      : {}),
    ...(typeof fields.claim_actor === 'string'
      ? { claim_actor: fields.claim_actor }
      : {}),
    ...(fields.hub_retry_excluded === true ? { hub_retry_excluded: true } : {}),
    ...(fields.transport === 'hub' && isRecord(fields.hub_initial_delivery)
      ? { hub_initial_delivery: fields.hub_initial_delivery }
      : {}),
    ...(fields.transport === 'hub' &&
    fields.hub_initial_wait &&
    (fields.hub_initial_wait.awaiting_user === null ||
      typeof fields.hub_initial_wait.awaiting_user === 'string') &&
    Array.isArray(fields.hub_initial_wait.blockers)
      ? { hub_initial_wait: fields.hub_initial_wait }
      : {}),
    ...(fields.status === 'running' &&
    fields.runner === 'codex' &&
    fields.transport === 'hub' &&
    ['live', 'recovery_wait'].includes(fields.hub_phase ?? '')
      ? {
          ...(typeof fields.session_conflict_since === 'number'
            ? { session_conflict_since: fields.session_conflict_since }
            : {}),
          ...(fields.session_unconfirmed &&
          (!fields.session_id ||
            typeof fields.session_conflict_since === 'number')
            ? { session_unconfirmed: /** @type {const} */ (true) }
            : {})
        }
      : {}),
    ...(fields.transport === 'hub' &&
    fields.status === 'running' &&
    typeof fields.result_unconfirmed_since === 'number'
      ? {
          result_unconfirmed_since: fields.result_unconfirmed_since,
          result_unconfirmed_notified:
            fields.result_unconfirmed_notified === true
        }
      : {}),
    ...(fields.transport === 'hub' &&
    fields.status === 'running' &&
    typeof fields.background_wait_since === 'number'
      ? { background_wait_since: fields.background_wait_since }
      : {}),
    ...(fields.transport === 'hub' &&
    (fields.hub_close_intent === 'stop' ||
      fields.hub_close_intent === 'withdraw')
      ? { hub_close_intent: fields.hub_close_intent }
      : {}),
    ...(fields.transport === 'hub' &&
    fields.hub_phase !== 'closed' &&
    hub_close_hold
      ? { hub_close_hold }
      : {}),
    ...hub_close_times,
    ...(fields.transport === 'hub' &&
    fields.hub_phase === 'recovery_wait' &&
    fields.hub_recovery_reason
      ? { hub_recovery_reason: fields.hub_recovery_reason }
      : {}),
    ...(interactive ? { interactive } : {}),
    base_oid: fields.base_oid ?? null,
    head_oid: fields.head_oid ?? null,
    ...(typeof fields.stop_head_oid === 'string' &&
    fields.stop_head_oid.length > 0
      ? { stop_head_oid: fields.stop_head_oid }
      : {}),
    ...(typeof fields.provider_leaf_checked_at === 'number' &&
    Number.isFinite(fields.provider_leaf_checked_at)
      ? { provider_leaf_checked_at: fields.provider_leaf_checked_at }
      : {}),
    ...(fields.provider_agy_review_checked === true
      ? { provider_agy_review_checked: true }
      : {}),
    ...(typeof fields.agy_review_launch_id === 'string'
      ? { agy_review_launch_id: fields.agy_review_launch_id }
      : {}),
    ...(fields.agy_review_launch_requested === true
      ? { agy_review_launch_requested: true }
      : {}),
    started_at: fields.started_at ?? null,
    pid: fields.pid ?? null,
    process_identity: normalizeProcessIdentity(fields.process_identity),
    control: normalizeAttemptControl(fields.control),
    runner: fields.runner ?? null,
    session_id: fields.session_id ?? null,
    model: fields.model ?? null,
    ...(fields.requested_model_id === null ||
    (typeof fields.requested_model_id === 'string' &&
      fields.requested_model_id.length > 0)
      ? { requested_model_id: fields.requested_model_id }
      : {}),
    ...(fields.process_started === false ? { process_started: false } : {}),
    ...(fields.role_evidence?.version === 1 &&
    fields.role_evidence.execution === executionKey(fields)
      ? { role_evidence: fields.role_evidence }
      : {}),
    ...(Array.isArray(fields.model_observations)
      ? {
          model_observations: normalizeModelObservations(
            fields.model_observations
          )
        }
      : {}),
    effort: fields.effort ?? null,
    observed_effort:
      typeof fields.observed_effort === 'string' &&
      fields.observed_effort.trim().length > 0
        ? fields.observed_effort
        : null,
    speed: typeof fields.speed === 'string' ? fields.speed : null,
    claude_account:
      typeof fields.claude_account === 'string' ? fields.claude_account : null,
    leaf_limit_question_ready: fields.leaf_limit_question_ready === true,
    ...(isRecord(fields.worker_decision)
      ? { worker_decision: fields.worker_decision }
      : {}),
    leaf_limit_question: isRecord(fields.leaf_limit_question)
      ? fields.leaf_limit_question
      : null,
    agy_slot_key:
      typeof fields.agy_slot_key === 'string' ? fields.agy_slot_key : null,
    ...(typeof fields.agy_account === 'string' &&
    typeof fields.agy_isolated === 'boolean'
      ? { agy_account: fields.agy_account, agy_isolated: fields.agy_isolated }
      : {}),
    codex_account:
      typeof fields.codex_account === 'string' ? fields.codex_account : null,
    account_sources:
      isRecord(fields.account_sources) &&
      isAccountSourceValue(fields.account_sources.claude) &&
      isAccountSourceValue(fields.account_sources.codex)
        ? /** @type {Attempt['account_sources']} */ ({
            claude: fields.account_sources.claude,
            codex: fields.account_sources.codex
          })
        : null,
    account_switched_from:
      typeof fields.account_switched_from === 'string'
        ? fields.account_switched_from
        : null,
    live_preempt_last_skip:
      isRecord(fields.live_preempt_last_skip) &&
      typeof fields.live_preempt_last_skip.at === 'number' &&
      Number.isFinite(fields.live_preempt_last_skip.at) &&
      ['no_candidate', 'no_row'].includes(fields.live_preempt_last_skip.reason)
        ? { ...fields.live_preempt_last_skip }
        : null,
    resume_fallback:
      isRecord(fields.resume_fallback) &&
      fields.resume_fallback.reason === 'transcript_missing' &&
      typeof fields.resume_fallback.session_id === 'string'
        ? {
            reason: /** @type {const} */ ('transcript_missing'),
            session_id: fields.resume_fallback.session_id
          }
        : null,
    exit: fields.exit ?? null,
    verify_result: fields.verify_result ?? null,
    ...(typeof fields.pr_url === 'string' || fields.pr_url === null
      ? { pr_url: fields.pr_url }
      : {}),
    base_drift: isRecord(fields.base_drift)
      ? /** @type {Attempt['base_drift']} */ (fields.base_drift)
      : null,
    repo: fields.repo ?? null,
    status: fields.status ?? null,
    workflow_mode_prior: fields.workflow_mode_prior ?? null,
    target_base: fields.target_base ?? null,
    merge_sha: fields.merge_sha ?? null,
    finished_at: fields.finished_at ?? null,
    cause: fields.cause ?? null,
    auto_resume_kind:
      fields.auto_resume_kind === 'provider_outage' ||
      fields.auto_resume_kind === 'account_switch' ||
      fields.auto_resume_kind === 'provider_wait'
        ? fields.auto_resume_kind
        : null,
    resume_refused:
      typeof fields.resume_refused === 'string' &&
      fields.resume_refused.length > 0
        ? fields.resume_refused
        : null,
    ...(fields.claude_refusal_notified === true
      ? { claude_refusal_notified: true }
      : {}),
    ...(fields.claude_refusal_wait_notified === true
      ? { claude_refusal_wait_notified: true }
      : {}),
    auto_resume_refused:
      typeof fields.auto_resume_refused === 'string' &&
      fields.auto_resume_refused.length > 0
        ? fields.auto_resume_refused
        : null,
    ...(auto_resume_refusal ? { auto_resume_refusal } : {}),
    ...(withdrawn ? { withdrawn } : {}),
    ...(typeof fields.force_request === 'string'
      ? { force_request: fields.force_request }
      : {}),
    ...(fields.prerequisite_requests !== undefined
      ? { prerequisite_requests: fields.prerequisite_requests }
      : {}),
    cause_detail: isRecord(fields.cause_detail)
      ? /** @type {Attempt['cause_detail']} */ (fields.cause_detail)
      : null,
    dismissed_at: fields.dismissed_at ?? null,
    halted_auto_advance: fields.halted_auto_advance === true,
    retry: normalizeAttemptRetry(fields.retry),
    awaiting_user_present: fields.awaiting_user_present === true,
    parked_resumed_at:
      typeof fields.parked_resumed_at === 'number' &&
      Number.isFinite(fields.parked_resumed_at)
        ? fields.parked_resumed_at
        : null,
    usage: isRecord(fields.usage)
      ? /** @type {Attempt['usage']} */ (fields.usage)
      : null,
    ...(typeof fields.session_cost_usd === 'number' &&
    Number.isFinite(fields.session_cost_usd)
      ? { session_cost_usd: fields.session_cost_usd }
      : {}),
    usage_segments: Array.isArray(fields.usage_segments)
      ? fields.usage_segments.filter(
          (segment) => isRecord(segment) && isRecord(segment.usage)
        )
      : [],
    usage_legs: normalizeUsageLegs(fields.usage_legs),
    delegation_sessions: normalizeDelegationSessions(
      fields.delegation_sessions
    ),
    codex_children: normalizeCodexChildren(fields.codex_children),
    merge_policy: fields.merge_policy ?? null,
    drift_policy: fields.drift_policy ?? null,
    demoted_reason: fields.demoted_reason ?? null,
    release_rejected: fields.release_rejected ?? null,
    done_kind: fields.done_kind ?? null,
    verify_cmd_result: fields.verify_cmd_result ?? null,
    exec_default_preset_id: fields.exec_default_preset_id ?? null,
    exec_default_preset_revision:
      typeof fields.exec_default_preset_revision === 'number' &&
      Number.isFinite(fields.exec_default_preset_revision)
        ? fields.exec_default_preset_revision
        : null,
    exec_stamped_keys: Array.isArray(fields.exec_stamped_keys)
      ? fields.exec_stamped_keys
      : null,
    exec_values:
      fields.exec_values &&
      typeof fields.exec_values === 'object' &&
      !Array.isArray(fields.exec_values)
        ? fields.exec_values
        : null,
    exec_restore_values:
      fields.exec_restore_values &&
      typeof fields.exec_restore_values === 'object' &&
      !Array.isArray(fields.exec_restore_values)
        ? fields.exec_restore_values
        : null,
    workflow_mode_source_prior:
      typeof fields.workflow_mode_source_prior === 'string'
        ? fields.workflow_mode_source_prior
        : null,
    receipt_baseline: isRecord(fields.receipt_baseline)
      ? /** @type {Attempt['receipt_baseline']} */ (fields.receipt_baseline)
      : null,
    receipt_check: isRecord(fields.receipt_check)
      ? /** @type {Attempt['receipt_check']} */ (fields.receipt_check)
      : null,
    continuation_mode:
      fields.continuation_mode === 'session' ||
      fields.continuation_mode === 'fresh'
        ? fields.continuation_mode
        : null,
    continuation_choice:
      fields.continuation_choice === 'prior_attempt'
        ? fields.continuation_choice
        : null,
    continuation_action: isRecord(fields.continuation_action)
      ? clone(fields.continuation_action)
      : null,
    resumed_from: fields.resumed_from ?? null,
    conversation_return:
      isRecord(fields.conversation_return) &&
      typeof fields.conversation_return.line === 'string' &&
      (fields.conversation_return.source === 'result_line' ||
        fields.conversation_return.source === 'button')
        ? {
            line: fields.conversation_return.line,
            source: fields.conversation_return.source
          }
        : null,
    conversation_source:
      isRecord(fields.conversation_source) &&
      typeof fields.conversation_source.key === 'string' &&
      fields.conversation_source.key.length > 0 &&
      typeof fields.conversation_source.launched_at === 'number' &&
      Number.isFinite(fields.conversation_source.launched_at)
        ? {
            key: fields.conversation_source.key,
            launched_at: fields.conversation_source.launched_at
          }
        : null,
    forked_from_session_id:
      typeof fields.forked_from_session_id === 'string' &&
      fields.forked_from_session_id.length > 0
        ? fields.forked_from_session_id
        : null,
    ...(isRecord(fields.resume_reserved) &&
    /^[\w-]+$/.test(String(fields.resume_reserved.id ?? '')) &&
    typeof fields.resume_reserved.stop_id === 'string' &&
    fields.resume_reserved.stop_id.length > 0 &&
    finiteOrNull(fields.resume_reserved.at) !== null
      ? {
          resume_reserved: {
            id: String(fields.resume_reserved.id),
            stop_id: fields.resume_reserved.stop_id,
            at: Number(fields.resume_reserved.at),
            ...(finiteOrNull(fields.resume_reserved.spent_at) !== null
              ? { spent_at: Number(fields.resume_reserved.spent_at) }
              : {})
          }
        }
      : {}),
    ...(fields.resumed_by_hand === true
      ? { resumed_by_hand: /** @type {const} */ (true) }
      : {}),
    ...(fields.original_conversation === true
      ? { original_conversation: /** @type {const} */ (true) }
      : {}),
    ...(typeof fields.bead_session_ref === 'string'
      ? { bead_session_ref: fields.bead_session_ref }
      : {}),
    ...(typeof fields.conflict_fallback_reason === 'string'
      ? { conflict_fallback_reason: fields.conflict_fallback_reason }
      : {}),
    conflict_resolution: fields.conflict_resolution === true,
    ...(typeof fields.conflict_queue_bead_id === 'string'
      ? { conflict_queue_bead_id: fields.conflict_queue_bead_id }
      : {}),
    ...(fields.verify_repair === true
      ? { verify_repair: /** @type {const} */ (true) }
      : {}),
    quickfix_lane: fields.quickfix_lane === true,
    worker_claim:
      fields.worker_claim === 'pending' ||
      fields.worker_claim === 'written' ||
      fields.worker_claim === 'released'
        ? fields.worker_claim
        : null,
    worktree_setup:
      typeof fields.worktree_setup === 'string' &&
      (fields.worktree_setup === 'ok' ||
        fields.worktree_setup === 'skipped' ||
        fields.worktree_setup.startsWith('failed:'))
        ? fields.worktree_setup
        : null,
    exec_preset: normalizeExecPresetRecord(fields.exec_preset),
    ...(isRecord(fields.difficulty) ? { difficulty: fields.difficulty } : {}),
    observation_checked: fields.observation_checked === true,
    exec_profile:
      fields.exec_profile &&
      typeof fields.exec_profile === 'object' &&
      !Array.isArray(fields.exec_profile)
        ? Object.fromEntries(
            BEAD_APPLY_KEYS.filter(
              (key) => key.startsWith('impl_') && !key.endsWith('_speed')
            ).map((key) => [
              key,
              typeof fields.exec_profile?.[key] === 'string'
                ? fields.exec_profile[key]
                : null
            ])
          )
        : null,
    quickfix_landing: normalizeQuickfixLanding(fields.quickfix_landing),
    external_conflict: fields.external_conflict === true,
    cleanup_diagnosis: fields.cleanup_diagnosis === true,
    cleanup_diagnosis_result_path:
      typeof fields.cleanup_diagnosis_result_path === 'string'
        ? fields.cleanup_diagnosis_result_path
        : null,
    guard_mirror:
      fields.guard_mirror === 'verified' || fields.guard_mirror === 'absent'
        ? fields.guard_mirror
        : null,
    guard_pending: Array.isArray(fields.guard_pending)
      ? /** @type {Attempt['guard_pending']} */ (
          boundGuardPending(fields.guard_pending)
        )
      : null,
    guard_kill: isRecord(fields.guard_kill)
      ? /** @type {Attempt['guard_kill']} */ (fields.guard_kill)
      : null,
    guard_warnings: Array.isArray(fields.guard_warnings)
      ? /** @type {Attempt['guard_warnings']} */ (
          boundGuardWarnings(fields.guard_warnings)
        )
      : null,
    guard_hook_judged: fields.guard_hook_judged === true,
    spec_review_stale: fields.spec_review_stale === true,
    ...(fields.shared_acceptance === true && fields.shared_review_key
      ? { shared_acceptance: /** @type {const} */ (true) }
      : {}),
    ...(typeof fields.shared_review_key === 'string' &&
    /^[0-9a-f]{64}$/u.test(fields.shared_review_key)
      ? { shared_review_key: fields.shared_review_key }
      : {}),
    disposition: fields.disposition ?? null,
    disposition_receipt: fields.disposition_receipt ?? null,
    disposition_resume: fields.disposition_resume === true,
    disposition_prompt: fields.disposition_prompt ?? null,
    ...(Object.hasOwn(fields, 'system_prompt')
      ? { system_prompt: fields.system_prompt ?? null }
      : {}),
    ...(Object.hasOwn(fields, 'task_prompt')
      ? { task_prompt: fields.task_prompt ?? null }
      : {}),
    completion_root_id:
      typeof fields.completion_root_id === 'string'
        ? fields.completion_root_id
        : null,
    worker_serial: fields.worker_serial === true,
    serial_lane_id:
      serialLaneIndex(fields.serial_lane_id) !== null
        ? /** @type {string} */ (fields.serial_lane_id)
        : null,
    completion_op_id:
      typeof fields.completion_op_id === 'string'
        ? fields.completion_op_id
        : null,
    completion_failure_key: normalizeCompletionFailureKey(
      fields.completion_failure_key
    ),
    kind:
      typeof fields.kind === 'string' && ATTEMPT_KINDS.includes(fields.kind)
        ? fields.kind
        : 'implementation',
    origin:
      fields.origin === 'click' || fields.origin === 'auto'
        ? fields.origin
        : null,
    reviewer_source:
      fields.reviewer_source === 'bead' || fields.reviewer_source === 'harness'
        ? fields.reviewer_source
        : null,
    authority_id:
      typeof fields.authority_id === 'string' && fields.authority_id.length > 0
        ? fields.authority_id
        : null,
    head_sha: isSha(fields.head_sha) ? fields.head_sha.toLowerCase() : null,
    log_path:
      typeof fields.log_path === 'string' && fields.log_path.length > 0
        ? fields.log_path.slice(0, COMPLETION_LOG_PATH_MAX)
        : null
  };
}

/**
 * Migrate a pre-worker-phase1 attempt record on load (spec §3). A user ■ used
 * to be recorded as `failed` + `cause:'stopped'`, which the UI renders as a
 * failed decision tile; the honest state is now `stopped` with no cause.
 *
 * Lane placement is deliberately NOT touched: retroactively pulling a bead out
 * of a lane would rewrite a queue the user built. §2.2's lane removal applies
 * only to ■ operations performed under this spec.
 *
 * @param {Record<string, unknown>} value
 * @returns {Record<string, unknown>}
 */
function migrateLegacyStopped(value) {
  if (value.status === 'failed' && value.cause === 'stopped') {
    return { ...value, status: 'stopped', cause: null };
  }
  return value;
}

/**
 * Terminalize an attempt of a RETIRED lane on load (UI-d7fy §3.8).
 *
 * `makeAttempt` maps a kind the enum no longer names onto `implementation`,
 * which is the one reading that must never happen: a still-`running`
 * `head_review` record would come back as the bead's own implementation run
 * and hold its 실행중 slot forever — and so would a TERMINAL one, as the bead's
 * last implementation attempt showing an unhandled failure. So the unknown kind
 * is answered where it is read, and it is answered with the distinct kind
 * `retired_kind`, which `isImplementationAttempt` excludes: the record reaches
 * the terminal `retired_kind` its lane's removal makes it without ever passing
 * for an implementation run. A record that already settled keeps the history it
 * settled with; only its kind is answered.
 *
 * The process the running record names is the CALLER's to stop, and it is
 * still nameable afterwards: `pid`/`process_identity` survive this migration
 * untouched. {@link createQueueStore.pendingRetiredKindAttempts} is what hands
 * the caller that list.
 *
 * @param {Record<string, unknown>} value
 * @param {number} at
 * @returns {Record<string, unknown>}
 */
function migrateRetiredKind(value, at) {
  const kind = value.kind;
  if (
    typeof kind !== 'string' ||
    kind.length === 0 ||
    ATTEMPT_KINDS.includes(/** @type {any} */ (kind))
  ) {
    return value;
  }
  if (TERMINAL_ATTEMPT_STATUSES.has(String(value.status))) {
    return { ...value, kind: 'retired_kind' };
  }
  return {
    ...value,
    kind: 'retired_kind',
    status: 'failed',
    cause: 'retired_kind',
    control: null,
    finished_at: typeof value.finished_at === 'number' ? value.finished_at : at
  };
}

/**
 * The still-running attempts of a retired lane, read from the RAW record at
 * cold load (UI-d7fy §3.8). Held in memory only: the terminalization is part
 * of normalization, so nothing here has to be replayed — this list exists
 * solely to tell the caller which processes to stop.
 *
 * @typedef {Object} RetiredKindAttempt
 * @property {string} attempt_id
 * @property {string} bead_id
 * @property {string} kind - The retired kind the record carried.
 */

/**
 * @param {unknown} parsed - The raw parsed queue file.
 * @returns {RetiredKindAttempt[]}
 */
function planRetiredKindAttempts(parsed) {
  /** @type {RetiredKindAttempt[]} */
  const out = [];
  if (!isRecord(parsed) || !isRecord(parsed.attempts)) {
    return out;
  }
  for (const [attempt_id, raw] of Object.entries(parsed.attempts)) {
    if (
      !isRecord(raw) ||
      typeof raw.bead_id !== 'string' ||
      typeof raw.kind !== 'string' ||
      raw.kind.length === 0 ||
      ATTEMPT_KINDS.includes(/** @type {any} */ (raw.kind)) ||
      raw.status !== 'running'
    ) {
      continue;
    }
    out.push({ attempt_id, bead_id: raw.bead_id, kind: raw.kind });
  }
  return out;
}

/**
 * @param {unknown} value
 * @returns {RepoOperation['failure']}
 */
function normalizeRepoOperationFailure(value) {
  if (!isRecord(value) || typeof value.code !== 'string') {
    return null;
  }
  const failed_files = failedFiles(value.failed_files);
  return {
    code: value.code,
    fingerprint: typeof value.fingerprint === 'string' ? value.fingerprint : '',
    detail: typeof value.detail === 'string' ? value.detail : '',
    interrupted: value.interrupted === true,
    ...(typeof value.summary === 'string' && value.summary.length > 0
      ? { summary: value.summary }
      : {}),
    ...(value.evidence_confirmed === true ? { evidence_confirmed: true } : {}),
    ...(typeof value.readback_instance === 'string' &&
    /^[A-Za-z0-9._-]{1,128}$/.test(value.readback_instance)
      ? { readback_instance: value.readback_instance }
      : {}),
    ...(value.fetch_failure === 'timeout' || value.fetch_failure === 'nonzero'
      ? { fetch_failure: value.fetch_failure }
      : {}),
    ...(Number.isFinite(value.elapsed_ms) && Number(value.elapsed_ms) >= 0
      ? { elapsed_ms: Number(value.elapsed_ms) }
      : {}),
    ...(failed_files ? { failed_files } : {})
  };
}

/**
 * Normalize optional retry evidence without changing RepoOperation schema 1.
 * A malformed object is retained only as a consumed marker so it can never
 * recreate retry eligibility after restart. A retry spent without a second run
 * keeps an unknown first failure unknown: the final failure in its place would
 * read as a reproduction.
 *
 * @param {unknown} value
 * @param {unknown} state
 * @param {RepoOperation['failure']} failure
 * @returns {RepoOperation['retry']}
 */
function normalizeRepoOperationRetry(value, state, failure) {
  if (value === undefined || value === null) {
    return null;
  }
  if (!isRecord(value)) {
    return {
      first_failure: failure,
      first_fingerprint: failure?.fingerprint || null,
      first_failed_at: null,
      consumed_key: null,
      absorbed: null,
      outcome: 'consumed',
      blocked_reason: 'malformed'
    };
  }
  const first_failure =
    normalizeRepoOperationFailure(value.first_failure) ||
    (value.outcome === 'consumed' && (value.consumed_key ?? null) === null
      ? null
      : failure);
  const consumed_key =
    Array.isArray(value.consumed_key) &&
    value.consumed_key.length === 3 &&
    value.consumed_key.every((part) => typeof part === 'string')
      ? /** @type {[string, string, string]} */ ([...value.consumed_key])
      : null;
  const absorbed_raw = isRecord(value.absorbed) ? value.absorbed : null;
  const absorbed_failure = normalizeRepoOperationFailure(
    absorbed_raw?.first_failure
  );
  const absorbed =
    absorbed_raw &&
    absorbed_failure &&
    typeof absorbed_failure.code === 'string' &&
    typeof absorbed_raw.first_fingerprint === 'string' &&
    typeof absorbed_raw.at === 'number'
      ? {
          first_failure: absorbed_failure,
          first_fingerprint: absorbed_raw.first_fingerprint,
          at: absorbed_raw.at
        }
      : null;
  const valid_outcome = [
    'pending',
    'consumed',
    'not_applicable',
    'absorbed'
  ].includes(String(value.outcome));
  const malformed =
    !valid_outcome ||
    ((state === 'retry_pending' || consumed_key !== null) && !first_failure) ||
    (value.consumed_key !== null &&
      value.consumed_key !== undefined &&
      consumed_key === null) ||
    (value.absorbed !== null && value.absorbed !== undefined && !absorbed);
  return {
    first_failure,
    first_fingerprint:
      typeof value.first_fingerprint === 'string'
        ? value.first_fingerprint
        : first_failure?.fingerprint || null,
    first_failed_at:
      typeof value.first_failed_at === 'number' ? value.first_failed_at : null,
    consumed_key,
    absorbed,
    outcome: malformed
      ? 'consumed'
      : /** @type {NonNullable<RepoOperation['retry']>['outcome']} */ (
          value.outcome
        ),
    blocked_reason:
      malformed === true
        ? 'malformed'
        : typeof value.blocked_reason === 'string'
          ? value.blocked_reason
          : null
  };
}

/**
 * @typedef {{ route: 'quick_fix', receipt: string, lane: 'parallel', placed_at: number }} RepairHandoffPlacement
 * @typedef {{ key: string, state: 'reserved'|'bead_recorded'|'reused', handoff_bead_id: string|null, reserved_at: number, recorded_at: number|null, error: string|null, placement?: RepairHandoffPlacement }} RepairHandoff
 * @typedef {{ classification: string, disposition: string, reason: string|null, code_defect: boolean, prover: string|null, proof_gap?: string|null, policy_supported?: boolean, outcome_uncertain?: boolean, handoff: RepairHandoff|null }} RepoOperationRecovery
 */

/**
 * Optional recovery evidence fails quiet without affecting raw terminal facts.
 *
 * @param {unknown} value
 * @returns {RepoOperationRecovery|null}
 */
function normalizeRepoOperationRecovery(value) {
  if (
    !isRecord(value) ||
    typeof value.classification !== 'string' ||
    !value.classification ||
    !['repair', 'wait', 'reconcile', 'fatal'].includes(
      String(value.disposition)
    ) ||
    !(value.reason === null || typeof value.reason === 'string') ||
    typeof value.code_defect !== 'boolean' ||
    !(value.prover === null || typeof value.prover === 'string')
  ) {
    return null;
  }
  const handoff = value.handoff;
  if (
    handoff !== null &&
    (!isRecord(handoff) ||
      typeof handoff.key !== 'string' ||
      !/^[a-f0-9]{64}$/.test(handoff.key) ||
      !['reserved', 'bead_recorded', 'reused'].includes(
        String(handoff.state)
      ) ||
      !(
        handoff.handoff_bead_id === null ||
        (typeof handoff.handoff_bead_id === 'string' &&
          handoff.handoff_bead_id.length > 0)
      ) ||
      typeof handoff.reserved_at !== 'number' ||
      !Number.isFinite(handoff.reserved_at) ||
      !(
        handoff.recorded_at === null ||
        (typeof handoff.recorded_at === 'number' &&
          Number.isFinite(handoff.recorded_at))
      ) ||
      !(handoff.error === null || typeof handoff.error === 'string') ||
      (handoff.state !== 'reserved' &&
        (!handoff.handoff_bead_id || handoff.recorded_at === null)))
  ) {
    return null;
  }
  return {
    classification: value.classification,
    disposition: String(value.disposition),
    reason: value.reason,
    code_defect: value.code_defect,
    prover: value.prover,
    ...(typeof value.policy_supported === 'boolean'
      ? { policy_supported: value.policy_supported }
      : {}),
    ...(value.outcome_uncertain === true ? { outcome_uncertain: true } : {}),
    ...(value.proof_gap === null || typeof value.proof_gap === 'string'
      ? { proof_gap: value.proof_gap }
      : {}),
    handoff:
      handoff === null
        ? null
        : /** @type {RepairHandoff} */ ({
            key: handoff.key,
            state: /** @type {RepairHandoff['state']} */ (handoff.state),
            handoff_bead_id: handoff.handoff_bead_id,
            reserved_at: handoff.reserved_at,
            recorded_at: handoff.recorded_at,
            error: handoff.error,
            ...(isRecord(handoff.placement) &&
            handoff.placement.route === 'quick_fix' &&
            handoff.placement.lane === 'parallel' &&
            typeof handoff.placement.receipt === 'string' &&
            /^[A-Za-z0-9_-]{1,32}@[0-9a-f]{12}$/.test(
              handoff.placement.receipt
            ) &&
            typeof handoff.placement.placed_at === 'number' &&
            Number.isFinite(handoff.placement.placed_at)
              ? { placement: { ...handoff.placement } }
              : {})
          })
  };
}

/**
 * A repair may reserve the next run before entering the operation lock.
 * A settings click cannot take that number, even during restart recovery.
 *
 * @param {Queue} queue
 */
export function nextExplicitManualRun(queue) {
  const reserved = new Set(
    Object.values(queue.fix_waits)
      .filter((wait) => wait.state === 'rerunning')
      .map((wait) => wait.rerun_manual_run_id)
  );
  let number = queue.manual_deploy_seq + 1;
  while (reserved.has(number)) {
    number += 1;
  }
  return number;
}

/**
 * @param {RepoOperation} prior
 * @param {RepoOperation} success
 */
export function validSubjectDelivery(prior, success) {
  return (
    prior.kind === 'deploy' &&
    prior.source !== 'manual' &&
    prior.state === 'failed' &&
    !prior.superseded_by &&
    !prior.execution_hold &&
    !prior.dismissed &&
    !prior.deploy_exclusion &&
    !prior.cancel_request &&
    !!prior.target_sha &&
    prior.subjects.length > 1 &&
    success.kind === 'deploy' &&
    provenSuccess(success) &&
    !success.cancel_request &&
    !!success.target_sha &&
    success.repo_id === prior.repo_id &&
    success.target_base === prior.target_base &&
    !success.covered_by &&
    !success.execution_hold &&
    success.exit_code === 0 &&
    !success.signal &&
    !!success.log_path &&
    success.started_at !== null &&
    success.finished_at !== null &&
    !!success.manual_request &&
    (success.deploy_order || 0) > (prior.deploy_order || 0)
  );
}

/**
 * A retry owns cleanup only for its own subjects. For a different PR the
 * recorded stop and merge must still identify the original deploy, and the
 * retry must prove delivery of that exact target. Ordinary descendant
 * coverage is already proved by the coordinator before it links the runs.
 *
 * @param {Queue} queue
 * @param {string} operation_id
 * @param {string} bead_id
 */
export function deployCoversRow(queue, operation_id, bead_id) {
  const operation = queue.repo_operations[operation_id];
  const partial = operation?.subject_coverage?.[bead_id];
  if (partial && !operation.superseded_by) {
    const success = queue.repo_operations[partial.operation_id];
    const stop = queue.cleanup_failed[bead_id];
    const row = queue.pr_wait.find((item) => item.bead_id === bead_id);
    return (
      !!success &&
      validSubjectDelivery(operation, success) &&
      !operation.pr_skips?.[bead_id] &&
      success.attempt_id === partial.attempt_id &&
      success.target_sha === partial.target_sha &&
      operation.subjects.some(
        (item) =>
          item.bead_id === bead_id && item.merged_sha === partial.merged_sha
      ) &&
      row?.merge_sha === partial.merged_sha &&
      stop?.step === 'repo_operations' &&
      stop.deploy_operation_id === operation_id
    );
  }
  if (
    operation?.kind !== 'deploy' ||
    (operation.state !== 'failed' && !operation.covered_by) ||
    operation.dismissed ||
    operation.execution_hold ||
    !operation.superseded_by
  ) {
    return false;
  }
  const successor = queue.repo_operations[operation.superseded_by];
  if (
    operation.covered_by &&
    (operation.covered_by !== operation.superseded_by ||
      operation.source === 'manual' ||
      !operation.subjects.some((entry) => entry.bead_id === bead_id) ||
      !successor?.target_sha ||
      successor.exit_code !== 0 ||
      successor.signal ||
      successor.started_at === null ||
      !successor.log_path ||
      successor.covered_by)
  ) {
    return false;
  }
  if (successor?.retry_of !== operation_id) {
    return (
      successor?.kind === 'deploy' &&
      provenSuccess(successor) &&
      !successor.execution_hold &&
      successor.repo_id === operation.repo_id &&
      successor.target_base === operation.target_base
    );
  }
  const failure = queue.cleanup_failed[bead_id];
  const row = queue.pr_wait.find((entry) => entry.bead_id === bead_id);
  if (
    failure?.step !== 'repo_operations' ||
    failure.deploy_operation_id !== operation_id ||
    !isSha(row?.merge_sha) ||
    operation.source === 'manual' ||
    !operation.repo_id ||
    !operation.target_base ||
    !isSha(operation.target_sha) ||
    !operation.subjects.some(
      (subject) =>
        subject.bead_id === bead_id && subject.merged_sha === row.merge_sha
    )
  ) {
    return false;
  }
  // A condition wait can take several rechecks. Every link must still
  // describe this deployment and leave the stopped PR to its own cleanup.
  let id = operation_id;
  const seen = new Set([id]);
  while (true) {
    const next_id = queue.repo_operations[id].superseded_by;
    if (!next_id || seen.has(next_id)) {
      return false;
    }
    const retry = queue.repo_operations[next_id];
    if (
      retry?.retry_of !== id ||
      retry.kind !== 'deploy' ||
      retry.source === 'manual' ||
      retry.repo_id !== operation.repo_id ||
      retry.target_base !== operation.target_base ||
      retry.target_sha !== operation.target_sha ||
      retry.dismissed ||
      retry.execution_hold ||
      retry.subjects.length === 0 ||
      retry.subjects.some(
        (subject) => !subject.bead_id || subject.bead_id === bead_id
      )
    ) {
      return false;
    }
    if (retry.state !== 'failed') {
      return provenSuccess(retry);
    }
    seen.add(next_id);
    id = next_id;
  }
}

/**
 * The per-subject coverage resume marks (UI-8ufc), or null when none is valid.
 *
 * @param {unknown} value
 * @returns {Record<string, number>|null}
 */
function coverageResumed(value) {
  if (!isRecord(value)) {
    return null;
  }
  /** @type {Record<string, number>} */
  const out = {};
  for (const [bead_id, at] of Object.entries(value)) {
    if (bead_id.length > 0 && typeof at === 'number' && Number.isFinite(at)) {
      out[bead_id] = at;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** @param {unknown} value */
export function normalizeDeployRestart(value) {
  if (
    !isRecord(value) ||
    value.schema !== 1 ||
    value.result !== 'ok' ||
    !isSha(value.target_sha) ||
    typeof value.target_base !== 'string' ||
    !value.target_base ||
    typeof value.instance_id !== 'string' ||
    !/^[A-Za-z0-9._-]{1,128}$/.test(value.instance_id) ||
    typeof value.started_at !== 'number' ||
    !Number.isSafeInteger(value.started_at) ||
    value.started_at <= 0 ||
    typeof value.finished_at !== 'number' ||
    !Number.isSafeInteger(value.finished_at) ||
    value.finished_at < value.started_at
  ) {
    return null;
  }
  return {
    schema: 1,
    result: 'ok',
    target_base: value.target_base,
    target_sha: value.target_sha,
    instance_id: value.instance_id,
    started_at: value.started_at,
    finished_at: value.finished_at
  };
}

/** @param {unknown} value */
function normalizeDeployEffect(value) {
  if (
    !isRecord(value) ||
    value.effect_confirmed !== true ||
    !isSha(value.effect_commit)
  ) {
    return null;
  }
  /** @type {import('./deploy-effect.js').DeployEffectWarning[]} */
  const warnings = [];
  for (const row of Array.isArray(value.warnings) ? value.warnings : []) {
    if (
      isRecord(row) &&
      typeof row.step === 'string' &&
      (row.state === 'missing' || row.state === 'unconfirmed')
    ) {
      warnings.push({
        step: row.step,
        state: row.state,
        ...(typeof row.detail === 'string' ? { detail: row.detail } : {})
      });
    }
  }
  return {
    effect_confirmed: true,
    effect_commit: value.effect_commit,
    source: typeof value.source === 'string' ? value.source : '',
    // How the deployment's own run ended, null when it left no result.
    exit_code: Number.isInteger(value.exit_code)
      ? Number(value.exit_code)
      : null,
    signal: typeof value.signal === 'string' ? value.signal : null,
    warnings
  };
}

/** @param {Record<string,unknown>} value */
function deployPressureFields(value) {
  const elapsed = value.pressure_wait_ms;
  if (
    typeof elapsed === 'number' &&
    Number.isSafeInteger(elapsed) &&
    elapsed >= 0 &&
    elapsed <= WAIT_LIMIT_MS
  ) {
    const reason = value.pressure_reason;
    return {
      pressure_wait_ms: elapsed,
      ...(typeof reason === 'string' &&
      ['limit', 'recovery', 'pressure_unavailable', 'policy'].includes(reason)
        ? { pressure_reason: reason }
        : {})
    };
  }
  const wait = pressureWait(value.resource_wait);
  return wait ? { resource_wait: wait } : {};
}

/**
 * @param {unknown} value
 * @returns {RepoOperation|null}
 */
function normalizeRepoOperation(value) {
  if (
    !isRecord(value) ||
    value.schema !== 1 ||
    !REPO_OPERATION_KINDS.includes(
      /** @type {RepoOperation['kind']} */ (value.kind)
    ) ||
    typeof value.repo_id !== 'string' ||
    typeof value.effective_base_sha !== 'string' ||
    typeof value.target_base !== 'string' ||
    typeof value.script_mode !== 'string' ||
    typeof value.script_blob_sha !== 'string' ||
    // `repairing` is the retired state the read below turns into `failed`.
    (value.state !== 'repairing' &&
      !REPO_OPERATION_STATES.includes(
        /** @type {RepoOperation['state']} */ (value.state)
      )) ||
    typeof value.attempt_id !== 'string'
  ) {
    return null;
  }
  const subjects = Array.isArray(value.subjects)
    ? value.subjects
        .filter(
          (subject) =>
            isRecord(subject) &&
            typeof subject.bead_id === 'string' &&
            isSha(subject.merged_sha)
        )
        .map((subject) => ({
          bead_id: String(subject.bead_id),
          merged_sha: String(subject.merged_sha).toLowerCase()
        }))
    : [];
  if (subjects.length === 0) {
    return null;
  }
  const identity_raw = isRecord(value.process_identity)
    ? value.process_identity
    : null;
  const restart =
    value.kind === 'deploy' && value.state === 'succeeded'
      ? normalizeDeployRestart(value.restart_evidence)
      : null;
  const effect =
    value.kind === 'deploy' && value.state === 'succeeded'
      ? normalizeDeployEffect(value.effect_evidence)
      : null;
  const failure = normalizeRepoOperationFailure(value.failure);
  const retry = normalizeRepoOperationRetry(value.retry, value.state, failure);
  const recovery = normalizeRepoOperationRecovery(value.recovery);
  /** @type {string[]} */
  const verify_head_shas = [];
  for (const head_sha of [
    value.verify_head_sha,
    ...(Array.isArray(value.verify_head_shas) ? value.verify_head_shas : [])
  ]) {
    if (isSha(head_sha) && !verify_head_shas.includes(head_sha.toLowerCase())) {
      verify_head_shas.push(head_sha.toLowerCase());
    }
  }
  // `retry_pending` is a NON-TERMINAL state whose only exit needs the preserved
  // first failure: the reconcile either respawns from it or settles it. A record
  // in that state with no usable retry evidence can do neither, so it would sit
  // in `retry_pending` forever, invisible to the resolution ladder. Fail closed
  // by reading it as the terminal failure it actually is — the ladder then hands
  // it to a session like any other unresolved failure.
  const malformed_retry_pending =
    value.state === 'retry_pending' && (retry === null || !retry.first_failure);
  // The AI repair lane is retired (UI-s582 §1). A record persisted while a
  // repair session held it reads as the terminal failure it already was —
  // `repairing` was never anything but a `failed` row with a session attached,
  // and the session is gone.
  const retired_repairing = value.state === 'repairing';
  const state =
    malformed_retry_pending || retired_repairing ? 'failed' : value.state;
  // A terminal record must carry a failure or the ladder cannot see it as an
  // unresolved subject. Prefer whatever the record already had, then the
  // preserved first failure, and only then a deterministic stand-in that names
  // the malformed state rather than inventing a cause.
  const settled_failure =
    !malformed_retry_pending && !retired_repairing
      ? failure
      : failure ||
        retry?.first_failure || {
          code: malformed_retry_pending
            ? 'retry_pending_malformed'
            : 'repair_session_retired',
          fingerprint: '',
          detail: '',
          interrupted: false
        };
  /** @type {NonNullable<RepoOperation['pr_skips']>} */
  const pr_skips = {};
  for (const [id, pin] of Object.entries(
    isRecord(value.pr_skips) ? value.pr_skips : {}
  )) {
    const at = isRecord(pin) ? pin.at : null;
    if (
      typeof at === 'number' &&
      Number.isFinite(at) &&
      isFailureSkip(pin) &&
      pin.bead_id === id
    ) {
      pr_skips[id] = { ...pin, at };
    }
  }
  const coverage_resumed = coverageResumed(value.coverage_resumed);
  const forced = normalizeForcedResult(value.forced);
  const forced_subjects = normalizeForcedSubjects(value.forced_subjects);
  const pr_verifications = Object.fromEntries(
    Object.entries(
      isRecord(value.pr_verifications) ? value.pr_verifications : {}
    ).flatMap(([bead_id, binding]) =>
      isRecord(binding) &&
      typeof binding.pr_number === 'number' &&
      Number.isInteger(binding.pr_number) &&
      typeof binding.pr_url === 'string' &&
      isSha(binding.head_sha) &&
      typeof binding.at === 'number' &&
      Number.isFinite(binding.at) &&
      typeof binding.reason === 'string'
        ? [
            [
              bead_id,
              {
                pr_number: binding.pr_number,
                pr_url: binding.pr_url,
                head_sha: binding.head_sha.toLowerCase(),
                at: binding.at,
                reason: binding.reason,
                base_changed: binding.base_changed === true
              }
            ]
          ]
        : []
    )
  );
  return {
    schema: 1,
    repo_id: value.repo_id,
    kind: /** @type {RepoOperation['kind']} */ (value.kind),
    subjects,
    ...(value.kind === 'deploy' &&
    state === 'running' &&
    (value.deploy_evidence_invalid === true ||
      (Array.isArray(value.subjects) &&
        value.subjects.length !== subjects.length))
      ? { deploy_evidence_invalid: /** @type {const} */ (true) }
      : {}),
    ...(value.kind === 'deploy' ? deployPressureFields(value) : {}),
    ...(Number.isSafeInteger(value.deploy_order)
      ? { deploy_order: Number(value.deploy_order) }
      : {}),
    ...(typeof value.manual_request === 'string'
      ? { manual_request: value.manual_request }
      : {}),
    ...(typeof value.covered_by === 'string'
      ? { covered_by: value.covered_by }
      : {}),
    ...(restart ? { restart_evidence: restart } : {}),
    ...(effect ? { effect_evidence: effect } : {}),
    ...(Object.keys(pr_verifications).length > 0 ? { pr_verifications } : {}),
    ...(typeof value.followup_authority_id === 'string'
      ? { followup_authority_id: value.followup_authority_id }
      : {}),
    ...(value.kind === 'verify' && value.verify_turn_required === true
      ? { verify_turn_required: /** @type {const} */ (true) }
      : {}),
    ...(value.kind === 'verify' &&
    (value.verify_stage === 'pre_merge' || value.verify_stage === 'post_merge')
      ? {
          verify_stage: /** @type {RepoOperation['verify_stage']} */ (
            value.verify_stage
          )
        }
      : {}),
    ...(value.kind !== 'job' &&
    (value.timeout_mode === 'progress' || value.timeout_mode === 'total') &&
    typeof value.timeout_ms === 'number' &&
    Number.isSafeInteger(value.timeout_ms) &&
    value.timeout_ms > 0
      ? {
          timeout_mode: /** @type {RepoOperation['timeout_mode']} */ (
            value.timeout_mode
          ),
          timeout_ms: value.timeout_ms
        }
      : {}),
    ...((state === 'queued' ||
      state === 'running' ||
      state === 'retry_pending') &&
    REPO_OPERATION_HOLDS.includes(
      /** @type {NonNullable<RepoOperation['execution_hold']>} */ (
        value.execution_hold
      )
    )
      ? {
          execution_hold: /** @type {RepoOperation['execution_hold']} */ (
            value.execution_hold
          ),
          hold_reason:
            typeof value.hold_reason === 'string' ? value.hold_reason : ''
        }
      : {}),
    ...(isRecord(value.cancel_request) &&
    Number.isFinite(value.cancel_request.at) &&
    Number.isSafeInteger(value.cancel_request.pid) &&
    Number.isFinite(value.cancel_request.started_at)
      ? {
          cancel_request: {
            at: Number(value.cancel_request.at),
            pid: Number(value.cancel_request.pid),
            started_at: Number(value.cancel_request.started_at)
          }
        }
      : {}),
    ...(value.kind === 'verify' &&
    state === 'queued' &&
    typeof value.verify_wait_attempt_id === 'string'
      ? { verify_wait_attempt_id: value.verify_wait_attempt_id }
      : {}),
    ...(value.kind === 'verify' &&
    state === 'queued' &&
    retry === null &&
    typeof value.verify_wait_timeout_ms === 'number' &&
    Number.isFinite(value.verify_wait_timeout_ms) &&
    value.verify_wait_timeout_ms > 0
      ? { verify_wait_timeout_ms: value.verify_wait_timeout_ms }
      : {}),
    effective_base_sha: value.effective_base_sha.toLowerCase(),
    target_base: value.target_base,
    target_sha: isSha(value.target_sha) ? value.target_sha.toLowerCase() : null,
    target_tree: isSha(value.target_tree)
      ? value.target_tree.toLowerCase()
      : null,
    verify_head_sha: isSha(value.verify_head_sha)
      ? value.verify_head_sha.toLowerCase()
      : null,
    verify_head_shas,
    deploy_worktree:
      typeof value.deploy_worktree === 'string' ? value.deploy_worktree : null,
    script_object_type:
      typeof value.script_object_type === 'string'
        ? value.script_object_type
        : 'blob',
    script_path:
      typeof value.script_path === 'string' ? value.script_path : null,
    script_mode: value.script_mode,
    script_blob_sha: value.script_blob_sha.toLowerCase(),
    state: /** @type {RepoOperation['state']} */ (state),
    ...(state === 'cancelled' &&
    REPO_OPERATION_CANCELLATIONS.includes(
      /** @type {NonNullable<RepoOperation['cancellation_reason']>} */ (
        value.cancellation_reason
      )
    )
      ? {
          cancellation_reason:
            /** @type {RepoOperation['cancellation_reason']} */ (
              value.cancellation_reason
            )
        }
      : {}),
    ...(state === 'cancelled' && isRecord(value.deploy_exclusion)
      ? {
          deploy_exclusion:
            /** @type {import('./deploy-exclusion.js').DeployReceipt} */ (
              value.deploy_exclusion
            )
        }
      : {}),
    ...(state === 'cancelled' &&
    typeof value.deploy_cleanup_finished_at === 'number'
      ? { deploy_cleanup_finished_at: value.deploy_cleanup_finished_at }
      : {}),
    ...(state === 'queued' &&
    typeof value.deploy_launch_requested_at === 'number'
      ? { deploy_launch_requested_at: value.deploy_launch_requested_at }
      : {}),
    attempt_id: value.attempt_id,
    requested_at:
      typeof value.requested_at === 'number' ? value.requested_at : 0,
    started_at: typeof value.started_at === 'number' ? value.started_at : null,
    finished_at:
      typeof value.finished_at === 'number' ? value.finished_at : null,
    process_identity:
      identity_raw &&
      Number.isInteger(identity_raw.pid) &&
      Number.isInteger(identity_raw.pgid) &&
      typeof identity_raw.started_at === 'number'
        ? {
            pid: Number(identity_raw.pid),
            pgid: Number(identity_raw.pgid),
            started_at: identity_raw.started_at
          }
        : null,
    log_path: typeof value.log_path === 'string' ? value.log_path : null,
    log_digest: typeof value.log_digest === 'string' ? value.log_digest : null,
    exit_code: Number.isInteger(value.exit_code)
      ? Number(value.exit_code)
      : null,
    signal: typeof value.signal === 'string' ? value.signal : null,
    failure: settled_failure,
    retry,
    ...(normalizeFixWait(value.fix_wait)
      ? { fix_wait: /** @type {FixWait} */ (normalizeFixWait(value.fix_wait)) }
      : {}),
    ...(typeof value.early_diagnosis_at === 'number'
      ? { early_diagnosis_at: value.early_diagnosis_at }
      : {}),
    ...(Object.keys(pr_skips).length ? { pr_skips } : {}),
    ...(coverage_resumed ? { coverage_resumed } : {}),
    ...(forced ? { forced } : {}),
    ...(Object.keys(forced_subjects).length > 0 ? { forced_subjects } : {}),
    ...(typeof value.force_request === 'string'
      ? { force_request: value.force_request }
      : {}),
    ...(isRecord(value.patched) &&
    typeof value.patched.request_id === 'string' &&
    typeof value.patched.at === 'number'
      ? {
          patched: {
            request_id: value.patched.request_id,
            at: value.patched.at
          }
        }
      : {}),
    ...(isRecord(value.subject_coverage)
      ? {
          subject_coverage: /** @type {RepoOperation['subject_coverage']} */ (
            value.subject_coverage
          )
        }
      : {}),
    ...(recovery ? { recovery } : {}),
    superseded_by:
      typeof value.superseded_by === 'string' ? value.superseded_by : null,
    ...(typeof value.retry_of === 'string' && value.retry_of.length > 0
      ? { retry_of: value.retry_of }
      : {}),
    ...(value.kind === 'verify' &&
    typeof value.resubmit_id === 'string' &&
    value.resubmit_id.length > 0
      ? { resubmit_id: value.resubmit_id }
      : {}),
    ...(value.kind === 'verify' && value.target === 'base_only'
      ? { target: /** @type {const} */ ('base_only') }
      : {}),
    ...(isRecord(value.failure_notice) &&
    typeof value.failure_notice.target_at === 'number' &&
    Number.isFinite(value.failure_notice.target_at)
      ? {
          failure_notice: {
            target_at: value.failure_notice.target_at,
            consumed_at:
              typeof value.failure_notice.consumed_at === 'number' &&
              Number.isFinite(value.failure_notice.consumed_at)
                ? value.failure_notice.consumed_at
                : null
          }
        }
      : {}),
    ...(typeof value.wait_notice_at === 'number' &&
    Number.isFinite(value.wait_notice_at)
      ? { wait_notice_at: value.wait_notice_at }
      : {}),
    // Provenance of the request, not a state: only an exact `manual` marks the
    // manual click, so an unreadable value reads as the Worker's own work.
    source: value.source === 'manual' ? 'manual' : 'automatic',
    manual_run_id:
      value.source === 'manual' && Number.isInteger(value.manual_run_id)
        ? Number(value.manual_run_id)
        : null,
    ...(value.auto_proceed === true ? { auto_proceed: true } : {}),
    dismissed:
      isRecord(value.dismissed) &&
      typeof value.dismissed.at === 'number' &&
      typeof value.dismissed.by === 'string'
        ? { at: value.dismissed.at, by: value.dismissed.by }
        : null
  };
}

const POST_MERGE_JOB_PATH_PREFIX = 'repo-ops/post-merge.d/';

/**
 * @param {string} key
 * @param {RepoOperation|undefined} operation
 * @param {string} repo_id
 */
function postMergeJobIdentity(key, operation, repo_id) {
  const match = /^([^/@\\]+)@([0-9a-f]{40})$/.exec(key);
  return (
    match !== null &&
    operation !== undefined &&
    operation.repo_id === repo_id &&
    operation.kind === 'job' &&
    operation.script_path === `${POST_MERGE_JOB_PATH_PREFIX}${match[1]}` &&
    operation.script_object_type === 'blob' &&
    operation.script_blob_sha === match[2] &&
    (operation.script_mode === '100644' ||
      operation.script_mode === '100755') &&
    isSha(operation.target_sha) &&
    operation.effective_base_sha === operation.target_sha &&
    typeof operation.target_base === 'string' &&
    operation.target_base.length > 0 &&
    operation.subjects.some(
      (subject) => subject.merged_sha === operation.target_sha
    )
  );
}

/**
 * @param {RepoOperation|undefined} operation
 */
function exactPostMergeJobSuccess(operation) {
  return (
    !!operation &&
    provenSuccess(operation) &&
    operation.exit_code === 0 &&
    operation.signal === null &&
    operation.failure === null &&
    typeof operation.started_at === 'number' &&
    typeof operation.finished_at === 'number'
  );
}

/**
 * Normalize the post-merge job ledger (UI-i60a §3). Legacy malformed entries
 * are dropped, while recognized repair records fail closed.
 *
 * @param {unknown} raw
 * @param {Record<string, RepoOperation>} operations
 * @returns {Record<string, PostMergeJobRecord>}
 */
function normalizePostMergeJobs(raw, operations) {
  /** @type {Record<string, PostMergeJobRecord>} */
  const out = {};
  if (!isRecord(raw)) {
    return out;
  }
  for (const [key, value] of Object.entries(raw)) {
    if (
      key.length === 0 ||
      !isRecord(value) ||
      (value.state !== 'intent' &&
        value.state !== 'applied' &&
        value.state !== 'superseded') ||
      typeof value.operation_id !== 'string' ||
      value.operation_id.length === 0 ||
      typeof value.repo_id !== 'string' ||
      value.repo_id.length === 0
    ) {
      if (
        isRecord(value) &&
        (value.state === 'superseded' ||
          'replaces' in value ||
          'repair' in value)
      ) {
        throw new Error(`post_merge_job_repair_malformed:${key}`);
      }
      continue;
    }
    /** @param {unknown} candidate */
    const normalizeLink = (candidate) =>
      isRecord(candidate) &&
      typeof candidate.key === 'string' &&
      candidate.key.length > 0 &&
      typeof candidate.operation_id === 'string' &&
      candidate.operation_id.length > 0
        ? { key: candidate.key, operation_id: candidate.operation_id }
        : null;
    const replaces = normalizeLink(value.replaces);
    const repair = normalizeLink(value.repair);
    if (
      (value.replaces !== undefined && value.replaces !== null && !replaces) ||
      (value.repair !== undefined && value.repair !== null && !repair) ||
      (value.state === 'superseded' && !repair) ||
      replaces?.key === key ||
      repair?.key === key
    ) {
      throw new Error(`post_merge_job_repair_malformed:${key}`);
    }
    out[key] = {
      state: value.state,
      operation_id: value.operation_id,
      repo_id: value.repo_id,
      at:
        typeof value.at === 'number' && Number.isFinite(value.at)
          ? value.at
          : 0,
      replaces,
      repair,
      ...(value.state === 'applied' &&
      (value.forced === 'pass' || value.forced === 'skip')
        ? { forced: value.forced }
        : {})
    };
  }
  for (const [key, value] of Object.entries(out)) {
    if (value.replaces) {
      const previous = out[value.replaces.key];
      const previous_operation = operations[value.replaces.operation_id];
      const operation = operations[value.operation_id];
      const previous_blob = value.replaces.key.slice(
        value.replaces.key.lastIndexOf('@') + 1
      );
      const blob = key.slice(key.lastIndexOf('@') + 1);
      if (
        !previous ||
        previous.repo_id !== value.repo_id ||
        previous.operation_id !== value.replaces.operation_id ||
        previous.repair?.key !== key ||
        previous.repair.operation_id !== value.operation_id ||
        !previous_operation ||
        !operation ||
        !postMergeJobIdentity(
          value.replaces.key,
          previous_operation,
          value.repo_id
        ) ||
        !postMergeJobIdentity(key, operation, value.repo_id) ||
        previous_operation.script_path !== operation.script_path ||
        previous_operation.script_blob_sha !== previous_blob ||
        operation.script_blob_sha !== blob ||
        (value.state !== 'intent' && value.state !== 'applied') ||
        (value.state === 'intent' && previous.state !== 'intent') ||
        (value.state === 'applied' && previous.state !== 'superseded') ||
        (value.state === 'applied' &&
          (previous_operation.state !== 'failed' ||
            previous_operation.superseded_by !== value.operation_id ||
            !exactPostMergeJobSuccess(operation)))
      ) {
        throw new Error(`post_merge_job_repair_malformed:${key}`);
      }
    }
    if (value.repair) {
      const successor = out[value.repair.key];
      if (
        !successor ||
        successor.repo_id !== value.repo_id ||
        successor.operation_id !== value.repair.operation_id ||
        successor.replaces?.key !== key ||
        successor.replaces.operation_id !== value.operation_id
      ) {
        throw new Error(`post_merge_job_repair_malformed:${key}`);
      }
      if (
        value.state === 'superseded' &&
        (successor.state !== 'applied' ||
          !exactPostMergeJobSuccess(operations[value.repair.operation_id]) ||
          operations[value.operation_id]?.superseded_by !==
            value.repair.operation_id)
      ) {
        throw new Error(`post_merge_job_repair_malformed:${key}`);
      }
      if (value.state !== 'intent' && value.state !== 'superseded') {
        throw new Error(`post_merge_job_repair_malformed:${key}`);
      }
    }
  }
  for (const key of Object.keys(out)) {
    const seen = new Set([key]);
    let cursor = out[key];
    while (cursor.repair) {
      if (seen.has(cursor.repair.key)) {
        throw new Error(`post_merge_job_repair_malformed:${key}`);
      }
      seen.add(cursor.repair.key);
      cursor = out[cursor.repair.key];
    }
  }
  return out;
}

/**
 * A migration stamp is only honoured when it is fully readable: a damaged
 * record reads as "never migrated", which re-runs a migration that is
 * idempotent by construction rather than skipping a conversion forever.
 *
 * @param {unknown} value
 * @returns {RepoOperationMigration|null}
 */
function normalizeRepoOperationMigration(value) {
  if (
    !isRecord(value) ||
    !Number.isInteger(value.version) ||
    Number(value.version) < 1 ||
    typeof value.at !== 'number' ||
    !Number.isFinite(value.at) ||
    !isRecord(value.results)
  ) {
    return null;
  }
  /** @type {Record<string, RepoOperationMigrationResult>} */
  const results = {};
  for (const [bead_id, entry] of Object.entries(value.results)) {
    if (
      !isRecord(entry) ||
      typeof entry.disposition !== 'string' ||
      entry.disposition.length === 0 ||
      typeof entry.from_step !== 'string'
    ) {
      return null;
    }
    results[bead_id] = {
      bead_id,
      from_step: entry.from_step,
      from_reason:
        typeof entry.from_reason === 'string' ? entry.from_reason : '',
      subject_sha: isSha(entry.subject_sha)
        ? String(entry.subject_sha).toLowerCase()
        : null,
      subject_source:
        entry.subject_source === 'merge_sha' ||
        entry.subject_source === 'head_sha'
          ? entry.subject_source
          : null,
      target_base:
        typeof entry.target_base === 'string' && entry.target_base.length > 0
          ? entry.target_base
          : null,
      disposition: entry.disposition,
      reason: typeof entry.reason === 'string' ? entry.reason : null,
      evidence: isRecord(entry.evidence) ? entry.evidence : null,
      at: typeof entry.at === 'number' ? entry.at : 0
    };
  }
  return {
    version: Number(value.version),
    at: Number(value.at),
    results
  };
}

/** Account-source values one attempt record may carry. */
const ACCOUNT_SOURCE_VALUES = new Set([
  'bead',
  'workspace_default',
  'active_login',
  'override',
  'outage_switch',
  'preempt_switch',
  'live_switch'
]);

/**
 * Report whether one stored value is a known account-source marker.
 *
 * @param {unknown} value
 * @returns {value is AccountSourceValue}
 */
function isAccountSourceValue(value) {
  return (
    value === null || ACCOUNT_SOURCE_VALUES.has(/** @type {any} */ (value))
  );
}

/**
 * @returns {Queue['provider_limit_policy']}
 */
function emptyProviderLimitPolicy() {
  return {
    claude: defaultProviderLimitPolicy(),
    codex: defaultProviderLimitPolicy()
  };
}

/**
 * Load the per-runner limit policy, deriving it once from the retired
 * `provider_auto_switch` boolean when a legacy queue file has no policy.
 *
 * @param {unknown} value
 * @param {unknown} legacy_auto_switch
 * @returns {Queue['provider_limit_policy']}
 */
function normalizeProviderLimitPolicy(value, legacy_auto_switch) {
  if (!isRecord(value)) {
    const policy = emptyProviderLimitPolicy();
    if (legacy_auto_switch === false) {
      policy.claude.mode = 'wait';
      policy.codex.mode = 'wait';
    }
    return policy;
  }
  return {
    claude: normalizeProviderLimitPolicyEntry(value.claude),
    codex: normalizeProviderLimitPolicyEntry(value.codex),
    ...(isRecord(value.agy)
      ? { agy: normalizeProviderLimitPolicyEntry(value.agy, 'agy') }
      : {})
  };
}

/**
 * Preserve only provider targets whose dispatch identity is complete.
 *
 * @param {unknown} value
 * @returns {ProviderTarget|null}
 */
function normalizeProviderTarget(value) {
  if (
    !isRecord(value) ||
    (value.kind !== 'outage' && value.kind !== 'usage_limit') ||
    typeof value.model !== 'string' ||
    (value.account !== null && typeof value.account !== 'string')
  ) {
    return null;
  }
  return {
    kind: value.kind,
    model: value.model,
    account: value.account,
    detail: typeof value.detail === 'string' ? value.detail : '',
    last_error: typeof value.last_error === 'string' ? value.last_error : '',
    resets_at:
      typeof value.resets_at === 'number' && Number.isFinite(value.resets_at)
        ? value.resets_at
        : null,
    rearm_count:
      Number.isInteger(value.rearm_count) && Number(value.rearm_count) >= 0
        ? Number(value.rearm_count)
        : 0,
    attempt_ids: Array.isArray(value.attempt_ids)
      ? [...new Set(value.attempt_ids.filter((id) => typeof id === 'string'))]
      : [],
    auto_switch:
      value.auto_switch === 'none' ||
      value.auto_switch === 'unconfigured' ||
      value.auto_switch === 'disabled'
        ? value.auto_switch
        : null,
    switch_ready_at:
      value.auto_switch === 'none' &&
      typeof value.switch_ready_at === 'number' &&
      Number.isFinite(value.switch_ready_at)
        ? value.switch_ready_at
        : null,
    switch_ready_account:
      value.auto_switch === 'none' &&
      typeof value.switch_ready_account === 'string' &&
      value.switch_ready_account.length > 0
        ? value.switch_ready_account
        : null,
    next_probe_at:
      typeof value.next_probe_at === 'number' &&
      Number.isFinite(value.next_probe_at)
        ? value.next_probe_at
        : null,
    ...(typeof value.limit_kind === 'string' && value.limit_kind.length > 0
      ? { limit_kind: value.limit_kind }
      : {})
  };
}

/**
 * Normalize durable provider gates without clearing them on cold load.
 *
 * @param {unknown} value
 * @returns {Record<string, ProviderHold>}
 */
function normalizeProviderHolds(value) {
  /** @type {Record<string, ProviderHold>} */
  const holds = {};
  if (!isRecord(value)) {
    return holds;
  }
  for (const [runner, raw_hold] of Object.entries(value)) {
    if (
      !isRecord(raw_hold) ||
      typeof raw_hold.since !== 'number' ||
      !Number.isFinite(raw_hold.since) ||
      !Number.isInteger(raw_hold.generation) ||
      Number(raw_hold.generation) < 1 ||
      !Array.isArray(raw_hold.targets)
    ) {
      continue;
    }
    /** @type {ProviderTarget[]} */
    const targets = [];
    for (const raw_target of raw_hold.targets) {
      const target = normalizeProviderTarget(raw_target);
      if (!target) {
        continue;
      }
      const existing = targets.find(
        (candidate) =>
          candidate.kind === target.kind &&
          candidate.model === target.model &&
          candidate.account === target.account
      );
      if (existing) {
        existing.attempt_ids = [
          ...new Set([...existing.attempt_ids, ...target.attempt_ids])
        ];
        existing.detail = target.detail;
        existing.last_error = target.last_error;
        existing.resets_at = target.resets_at;
        existing.rearm_count = Math.max(
          existing.rearm_count,
          target.rearm_count
        );
        if (target.limit_kind !== undefined) {
          existing.limit_kind = target.limit_kind;
        }
        existing.auto_switch = target.auto_switch;
        existing.switch_ready_at = target.switch_ready_at;
        existing.switch_ready_account = target.switch_ready_account;
      } else {
        targets.push(target);
      }
    }
    if (targets.length > 0) {
      holds[runner] = {
        since: raw_hold.since,
        generation: Number(raw_hold.generation),
        targets
      };
    }
  }
  return holds;
}

/**
 * @typedef {import('./provider-holds.js').ProviderHoldMember & { limit_kind?: string }} QueueProviderHoldMember
 * @typedef {{ run_id: string, launch_id: string, session_id: string, model: string, effort: string, packet_sha256: string, base: string, head: string, failed: number, tried: number[], candidate?: {account:string, number:number, target_id:string, generation:number} }} ClaudeReview
 * @typedef {{ limit_kind: string, attempt_ids: string[], review?: ClaudeReview }} CrossCandidateGroup
 * @typedef {{ account: string, group: CrossCandidateGroup, number?: number }} PassedCrossCandidate
 * @typedef {NonNullable<ReturnType<ReturnType<typeof createProviderHoldStore>['find']>>} ProviderTargetLocation
 */

/**
 * Normalize the workspace's global-hold memberships (UI-3v1h §5.1). A record
 * without a runner or target identity is dropped: nothing could ever settle it.
 *
 * @param {unknown} value
 * @returns {Record<string, QueueProviderHoldMember>}
 */
function normalizeProviderHoldMembers(value) {
  /** @type {Record<string, QueueProviderHoldMember>} */
  const members = {};
  if (!isRecord(value)) {
    return members;
  }
  for (const [attempt_id, raw] of Object.entries(value)) {
    if (
      !isRecord(raw) ||
      typeof raw.runner !== 'string' ||
      raw.runner.length === 0 ||
      typeof raw.target_id !== 'string' ||
      raw.target_id.length === 0 ||
      (raw.account !== null && typeof raw.account !== 'string')
    ) {
      continue;
    }
    // A cross-runner member never carries switch state (UI-gggh §3.3).
    const cross_runner = raw.cross_runner === true;
    const auto_switch =
      !cross_runner &&
      (raw.auto_switch === 'none' ||
        raw.auto_switch === 'unconfigured' ||
        raw.auto_switch === 'disabled')
        ? raw.auto_switch
        : null;
    members[attempt_id] = {
      runner: raw.runner,
      target_id: raw.target_id,
      account: raw.account,
      ...(cross_runner ? { cross_runner: /** @type {const} */ (true) } : {}),
      ...(cross_runner && typeof raw.limit_kind === 'string'
        ? { limit_kind: raw.limit_kind }
        : {}),
      auto_switch,
      switch_ready_at:
        auto_switch === 'none' &&
        typeof raw.switch_ready_at === 'number' &&
        Number.isFinite(raw.switch_ready_at)
          ? raw.switch_ready_at
          : null,
      switch_ready_account:
        auto_switch === 'none' &&
        typeof raw.switch_ready_account === 'string' &&
        raw.switch_ready_account.length > 0
          ? raw.switch_ready_account
          : null
    };
  }
  return members;
}

/**
 * Normalize post-recovery receipts independently of the live provider target.
 *
 * @param {unknown} value
 * @returns {AutoResumePending[]}
 */
function normalizeAutoResumePending(value) {
  /** @type {AutoResumePending[]} */
  const pending = [];
  if (!Array.isArray(value)) {
    return pending;
  }
  for (const entry of value) {
    if (
      !isRecord(entry) ||
      typeof entry.attempt_id !== 'string' ||
      !Number.isInteger(entry.generation) ||
      Number(entry.generation) < (entry.origin === 'live_preempt' ? 0 : 1) ||
      (entry.account !== null && typeof entry.account !== 'string') ||
      (entry.kind !== 'provider_outage' && entry.kind !== 'account_switch')
    ) {
      continue;
    }
    if (
      !pending.some((candidate) => candidate.attempt_id === entry.attempt_id)
    ) {
      // A wait marker without the account it waited on cannot be judged at
      // consumption, so it degrades to an unmarked receipt (UI-np4t §4.3).
      const wait_marked =
        (entry.origin === 'wait_follow' || entry.origin === 'wait_release') &&
        typeof entry.held_account === 'string' &&
        entry.held_account.length > 0;
      pending.push({
        attempt_id: entry.attempt_id,
        generation: Number(entry.generation),
        account: entry.account,
        kind: entry.kind,
        ...(typeof entry.agy_account_key === 'string'
          ? { agy_account_key: entry.agy_account_key }
          : {}),
        ...(entry.origin === 'live_preempt'
          ? { origin: /** @type {const} */ ('live_preempt') }
          : wait_marked
            ? {
                origin: /** @type {'wait_follow'|'wait_release'} */ (
                  entry.origin
                ),
                held_account: /** @type {string} */ (entry.held_account)
              }
            : {}),
        ...(typeof entry.switched_from === 'string'
          ? { switched_from: entry.switched_from }
          : {}),
        ...(entry.account_removed === true &&
        entry.account === null &&
        entry.kind === 'provider_outage' &&
        !wait_marked
          ? { account_removed: /** @type {const} */ (true) }
          : {})
      });
    }
  }
  return pending;
}

/**
 * Consecutive automatic `provider_outage` resumes that moved no commit before a
 * release stops resuming the attempt (UI-87gn §3.2). A server constant on
 * purpose: it is the loop guard, not a tuning knob.
 */
const PROVIDER_AUTO_RESUME_NO_PROGRESS_CAP = 2;

/**
 * Whether one attempt moved its Bead branch (UI-87gn §3.1): the tip read at
 * its stop is a string, its starting `head_oid` is a string, and they differ.
 * A missing or null side is no progress — an unproven commit never counts.
 *
 * @param {Attempt} attempt
 * @returns {boolean}
 */
function attemptProgressed(attempt) {
  return (
    typeof attempt.stop_head_oid === 'string' &&
    typeof attempt.head_oid === 'string' &&
    attempt.stop_head_oid !== attempt.head_oid
  );
}

/**
 * Count the automatic resumes in a row that made no progress, walking from the
 * released attempt itself up `resumed_from` (UI-87gn §3.2). A progressed
 * attempt of any kind ends the run, a no-progress `provider_outage` resume adds
 * one, a no-progress `account_switch` resume passes without counting (a switch
 * does not consume the cap), and every other attempt — the first dispatch, a
 * person's resume — ends it.
 *
 * @param {Record<string, Attempt>} attempts
 * @param {Attempt} attempt
 * @returns {number}
 */
export function providerNoProgressResumeCount(attempts, attempt) {
  let count = 0;
  /** @type {Attempt|null} */
  let cursor = attempt;
  const seen = new Set();
  while (cursor && !seen.has(cursor.attempt_id)) {
    seen.add(cursor.attempt_id);
    if (attemptProgressed(cursor)) {
      break;
    }
    if (cursor.auto_resume_kind === 'provider_outage') {
      count += 1;
    } else if (cursor.auto_resume_kind !== 'account_switch') {
      break;
    }
    cursor = cursor.resumed_from ? attempts[cursor.resumed_from] || null : null;
  }
  return count;
}

/**
 * Whether a released attempt reached the no-progress auto-resume cap.
 *
 * @param {Record<string, Attempt>} attempts
 * @param {Attempt} attempt
 * @returns {boolean}
 */
export function providerAutoResumeCapped(attempts, attempt) {
  return (
    providerNoProgressResumeCount(attempts, attempt) >=
    PROVIDER_AUTO_RESUME_NO_PROGRESS_CAP
  );
}

/**
 * A delivered PR ends implementation backoff, even when a later attempt
 * carries the original timer. Conflict and review work can outlive delivery.
 *
 * @param {Queue} queue
 * @param {Attempt[]} attempts
 */
function retireDeliveredRetries(queue, attempts) {
  for (const attempt of attempts) {
    if (
      attempt.status !== 'retry_wait' ||
      !isImplementationSource(attempt) ||
      attempt.conflict_resolution
    ) {
      continue;
    }
    const origin = attempt.retry?.origin_attempt_id ?? attempt.attempt_id;
    queue.lineages = queue.lineages.filter(
      (lineage) =>
        lineage.bead_id !== attempt.bead_id ||
        lineage.origin_attempt_id !== origin
    );
    attempt.status = 'superseded';
    if (attempt.retry) {
      attempt.retry.next_at = null;
    }
  }
}

/**
 * @param {Queue} queue
 * @param {string} bead_id
 * @param {RequestEvidence|undefined} evidence
 * @param {number} added_at
 */
function recordRequestOrigin(queue, bead_id, evidence, added_at) {
  if (!evidence || queue.request_origins[bead_id]) {
    return;
  }
  const origin = normalizeRequestOrigin({ ...evidence, at: added_at });
  if (origin) {
    queue.request_origins[bead_id] = origin;
  }
}

/**
 * Check membership after the entire mutation. Cross-lane moves temporarily
 * remove the bead from all lanes.
 *
 * @param {Queue} queue
 */
function pruneRequestOrigins(queue) {
  const keys = Object.keys(queue.request_origins);
  if (!keys.length) {
    return;
  }
  const retained = pendingRequestIds(queue);
  for (const row of queue.done) {
    retained.add(row.bead_id);
  }
  for (const id of keys) {
    if (!retained.has(id)) {
      delete queue.request_origins[id];
    }
  }
}

/**
 * @param {unknown} raw
 * @returns {Queue}
 */
function normalizeQueue(raw) {
  /** @type {Queue & Record<string, unknown>} */
  const q = emptyQueue();
  if (!isRecord(raw)) {
    return q;
  }
  if (raw.auto_advance === false && raw.auto_advance_restart_pending === true) {
    q.auto_advance_restart_pending = true;
  }
  q.applied_exec_preset = normalizeAppliedExecPreset(raw.applied_exec_preset);
  if (isRecord(raw.session_handoffs)) {
    for (const [id, record] of Object.entries(raw.session_handoffs)) {
      if (
        isRecord(record) &&
        record.provider === 'claude' &&
        typeof record.session_id === 'string' &&
        isRecord(record.worktree_plan) &&
        typeof record.created_at === 'number' &&
        Array.isArray(record.steps)
      ) {
        q.session_handoffs[id] = /** @type {SessionHandoff} */ (record);
      }
    }
  }
  if (isRecord(raw.assignment_profiles)) {
    q.assignment_profiles = raw.assignment_profiles;
  }
  if (isRecord(raw.difficulty_policy)) {
    q.difficulty_policy = /** @type {Record<string,string>} */ (
      raw.difficulty_policy
    );
  }
  q.applied_quick_fix_preset = normalizeAppliedExecPreset(
    raw.applied_quick_fix_preset
  );
  for (const [key, value] of Object.entries(raw)) {
    if (!KNOWN_QUEUE_FIELDS.has(key)) {
      q[key] = value;
    }
  }
  q.revision =
    typeof raw.revision === 'number' && Number.isFinite(raw.revision)
      ? Math.max(0, Math.floor(raw.revision))
      : 0;
  q.provider_hold = normalizeProviderHolds(raw.provider_hold);
  if (Object.hasOwn(raw, 'placement_batches')) {
    q.placement_batches = readBatchJournal(raw.placement_batches);
  }
  if (isRecord(raw.request_origins)) {
    for (const [id, value] of Object.entries(raw.request_origins)) {
      const origin = normalizeRequestOrigin(value);
      if (origin && id && !Object.hasOwn(Object.prototype, id)) {
        q.request_origins[id] = origin;
      }
    }
  }
  for (const [id, revision] of Object.entries(
    isRecord(raw.followup_invalid_through) ? raw.followup_invalid_through : {}
  )) {
    if (
      !Object.hasOwn(Object.prototype, id) &&
      typeof revision === 'number' &&
      Number.isSafeInteger(revision)
    ) {
      q.followup_invalid_through[id] = revision;
    }
  }
  for (const [id, req] of Object.entries(
    isRecord(raw.followup_requests) ? raw.followup_requests : {}
  )) {
    if (
      isRecord(req) &&
      req.bead_id === id &&
      !Object.hasOwn(Object.prototype, id) &&
      typeof req.digest === 'string' &&
      typeof req.source_id === 'string' &&
      typeof req.premises === 'string' &&
      Array.isArray(req.blockers) &&
      Array.isArray(req.prior_attempt_ids) &&
      typeof req.lane === 'string' &&
      [
        req.index,
        req.lane_length,
        req.submitted_revision,
        req.accepted_revision,
        req.accepted_at
      ].every(Number.isSafeInteger) &&
      ['pending', 'consumed', 'changed', 'held', 'cancelled'].includes(
        String(req.state)
      )
    ) {
      if (req.state !== 'pending' || !validRequestRef(req.request_ref)) {
        delete req.request_ref;
      }
      q.followup_requests[id] = /** @type {FollowupRequest} */ (req);
    }
  }
  q.provider_hold_members = normalizeProviderHoldMembers(
    raw.provider_hold_members
  );
  if (isRecord(raw.wait_notified)) {
    for (const [key, at] of Object.entries(raw.wait_notified)) {
      if (typeof at === 'number' && Number.isFinite(at)) {
        q.wait_notified[key] = at;
      }
    }
  }
  q.provider_limit_policy = normalizeProviderLimitPolicy(
    raw.provider_limit_policy,
    raw.provider_auto_switch
  );
  q.auto_resume_pending = normalizeAutoResumePending(raw.auto_resume_pending);
  q.slots = normalizeSlots(raw.slots) ?? DEFAULT_SLOTS;
  // `pr_wait_holds_slot` has no destination field: the merge-serial toggle is
  // retired (UI-04vo §1) and the stored flag is DROPPED on load.
  // Resolved at CALL time, never at module load: the enum table is catalog-
  // derived and the catalog is a config-file input. A stored value the current
  // catalog no longer offers drops to null, exactly as the old `exec_defaults`
  // map did, so dispatch falls back rather than launching an unknown model.
  // The one exception is a Codex pinned model name (`sol-6`): the Codex CLI
  // list may drop it for a while, so the raw value survives the read and only
  // dispatch skips it (UI-gpac §3.3, `resolveForDispatch`).
  const catalog = runtimeCatalog();
  const orchestration_enums = execSettingEnums(catalog);
  const codex_families = catalog.codex_list?.families ?? CODEX_FAMILIES;
  for (const key of [...ORCHESTRATION_KEYS, ...QUICK_FIX_ORCHESTRATION_KEYS]) {
    const value = raw[key];
    const enum_key = QUICK_FIX_ORCHESTRATION_KEYS.includes(key)
      ? key.slice('quick_fix_'.length)
      : key;
    q[key] =
      typeof value === 'string' &&
      (orchestration_enums[enum_key].includes(value) ||
        (enum_key === 'orchestration_model' &&
          isCodexPinnedName(value, codex_families)))
        ? value
        : null;
  }
  if (
    isRecord(raw.session_defaults_migration) &&
    typeof raw.session_defaults_migration.version === 'number'
  ) {
    q.session_defaults_migration = {
      version: raw.session_defaults_migration.version,
      at:
        typeof raw.session_defaults_migration.at === 'number'
          ? raw.session_defaults_migration.at
          : 0
    };
  }
  // LEGACY MERGE (worker-phase2 §9): a queue.json from the serial/parallel
  // regime has no `queue` key, so its two lanes fold into the single lane —
  // ALL of `serial` first (it was the priority lane), then `parallel`, each
  // lane's internal order untouched. `normalizeLane`'s first-wins dedupe now
  // also spans the concatenation, so a bead recorded in both lanes keeps its
  // (earlier) serial position instead of appearing twice.
  q.queue = normalizeLane(
    [raw.queue, raw.serial, raw.parallel].filter(Array.isArray).flat()
  );
  // A queue.json written before the pr_wait lane existed simply has no key →
  // empty lane. Past `done` entries STAY in `done`: a pr_stop completion from
  // the old regime is not retroactively re-filed as "awaiting a merge click"
  // (worker-phase2 §9 — never rewrite a queue the user built).
  q.pr_wait = normalizeLane(raw.pr_wait);
  q.done = normalizeLane(raw.done, true);
  q.placement_strategy = placementStrategy(raw.placement_strategy);
  // Serial lanes (UI-04vo §1). Single-membership invariant across the waiting
  // area: the parallel lane wins first, then lanes in slot order. Entries of a
  // lane beyond the stored count (crash or hand-edit residue) RETURN to the
  // parallel tail rather than being dropped — the migration must not lose
  // beads.
  q.serial_lane_count =
    normalizeSerialLaneCount(raw.serial_lane_count) ??
    DEFAULT_SERIAL_LANE_COUNT;
  /** @type {Map<string, QueueEntry[]>} */
  const stored_lanes = new Map();
  /** @type {QueueEntry[]} */
  const orphan_entries = [];
  if (Array.isArray(raw.serial_lanes)) {
    for (const lane of raw.serial_lanes) {
      if (!isRecord(lane)) {
        continue;
      }
      const index = serialLaneIndex(lane.id);
      const entries = normalizeLane(lane.entries);
      if (
        index !== null &&
        index < q.serial_lane_count &&
        !stored_lanes.has(String(lane.id))
      ) {
        stored_lanes.set(String(lane.id), entries);
      } else {
        orphan_entries.push(...entries);
      }
    }
  }
  const lane_members = new Set(q.queue.map((e) => e.bead_id));
  q.serial_lanes = emptySerialLanes(q.serial_lane_count);
  for (const lane of q.serial_lanes) {
    for (const entry of stored_lanes.get(lane.id) || []) {
      if (!lane_members.has(entry.bead_id)) {
        lane_members.add(entry.bead_id);
        lane.entries.push(entry);
      }
    }
  }
  for (const entry of orphan_entries) {
    if (!lane_members.has(entry.bead_id)) {
      lane_members.add(entry.bead_id);
      q.queue.push(entry);
    }
  }
  if (isRecord(raw.attempts)) {
    for (const [key, value] of Object.entries(raw.attempts)) {
      if (isRecord(value) && typeof value.bead_id === 'string') {
        q.attempts[key] = makeAttempt(
          /** @type {Partial<Attempt> & { attempt_id: string, bead_id: string }} */ ({
            ...migrateRetiredKind(migrateLegacyStopped(value), Date.now()),
            attempt_id: key,
            bead_id: value.bead_id
          })
        );
        const attempt = q.attempts[key];
        const recovery = /** @type {any} */ (attempt.cause_detail?.recovery);
        if (
          attempt.status === 'waiting' &&
          // A kept window that stopped on one of these lines waits for a
          // person after it closes (UI-npf7 §5). Only it carries its wait.
          !attempt.continuity?.wait &&
          recovery?.reason === 'unclassified' &&
          [
            'finished_without_result_line',
            'past_failure_line',
            'environment_line',
            'unknown_error'
          ].includes(recovery.classification)
        ) {
          attempt.status = 'failed';
          attempt.retry = {
            cause: attempt.cause || 'unknown',
            migrated: 'unclassified_wait',
            attempts: 0,
            max: RETRY_MAX,
            next_at: null,
            origin_attempt_id: null
          };
        }
      }
    }
  }
  // Heal the lanes a landed lineage never released (UI-4jcn). A `done` member
  // has merged and cleaned up, which is exactly the release condition, so any
  // lane binding its settled attempts still carry is residue — from the writes
  // that predate the release in `moveToDone`, or from a hand-edited file. Cheap
  // and idempotent: a healed queue.json normalizes to itself.
  releaseLandedLineageLanes(q, new Set(q.done.map((entry) => entry.bead_id)));
  // A legacy queue.json carrying the retired workspace-global `merge_policy` /
  // `drift_policy` simply has no destination field here, so the keys are DROPPED
  // on load without error (worker-phase2 §9).
  if (isRecord(raw.admission)) {
    for (const [bead_id, value] of Object.entries(raw.admission)) {
      if (isRecord(value) && value.reason === 'worktree_stale_work') {
        continue;
      }
      if (isRecord(value) && typeof value.reason === 'string') {
        q.admission[bead_id] = {
          reason: value.reason,
          at: typeof value.at === 'number' ? value.at : 0
        };
        if (
          value.reason === 'cpu_wait' &&
          typeof value.deadline_at === 'number' &&
          Number.isSafeInteger(value.deadline_at) &&
          value.deadline_at > q.admission[bead_id].at
        ) {
          q.admission[bead_id].deadline_at = value.deadline_at;
        }
        // Absent on every record written before UI-dlim → reads as a refusal,
        // which is what those records were.
        if (value.stale === true) {
          q.admission[bead_id].stale = true;
        }
        const stale_work = normalizeStaleWork(value.stale_work);
        if (stale_work !== null) {
          q.admission[bead_id].stale_work = stale_work;
        }
        const blockers = normalizeAdmissionBlockers(value.blockers);
        if (blockers !== null) {
          q.admission[bead_id].blockers = blockers;
        }
        const gate = normalizeAdmissionGate(value.gate);
        if (gate !== null) {
          q.admission[bead_id].gate = gate;
        }
        const window =
          value.reason === 'prior_window_active'
            ? normalizePriorWindow(value.window)
            : null;
        if (window !== null) {
          q.admission[bead_id].window = window;
        }
      }
    }
  }
  // A queue.json written before Phase 5 simply has no key → empty map, which
  // reads as "no bead is awaiting a cleanup fix" (worker-phase2 §6). A record
  // for a `done` member is an orphan (UI-a9ky): the cleanup that moved the
  // bead there already succeeded, and a concurrent second cleanup path wrote
  // its `not_in_pr_wait` refusal as a failure. The lane, not the record, tells
  // the truth, so the orphan is dropped on load rather than shown as 해결 필요.
  const done_ids = new Set(q.done.map((e) => e.bead_id));
  if (isRecord(raw.cleanup_failed)) {
    for (const [bead_id, value] of Object.entries(raw.cleanup_failed)) {
      if (done_ids.has(bead_id)) {
        continue;
      }
      if (isRecord(value) && typeof value.reason === 'string') {
        q.cleanup_failed[bead_id] = {
          step:
            typeof value.step === 'string'
              ? currentCleanupStep(value.step)
              : '',
          reason: value.reason,
          bd_restore:
            typeof value.bd_restore === 'string' ? value.bd_restore : null,
          at: typeof value.at === 'number' ? value.at : 0,
          detail: typeof value.detail === 'string' ? value.detail : null
        };
        if (typeof value.summary === 'string' && value.summary.length > 0) {
          q.cleanup_failed[bead_id].summary = value.summary;
        }
        if (typeof value.output_tail === 'string') {
          q.cleanup_failed[bead_id].output_tail = value.output_tail;
        }
        if (typeof value.log_path === 'string') {
          q.cleanup_failed[bead_id].log_path = value.log_path;
        }
        if (typeof value.failure_code === 'string') {
          q.cleanup_failed[bead_id].failure_code = value.failure_code;
        }
        if (typeof value.retryable === 'boolean') {
          q.cleanup_failed[bead_id].retryable = value.retryable;
        }
        if (
          Number.isInteger(value.retry_count) &&
          Number(value.retry_count) >= 0
        ) {
          q.cleanup_failed[bead_id].retry_count = Number(value.retry_count);
        }
        if (
          typeof value.next_retry_at === 'number' &&
          Number.isFinite(value.next_retry_at)
        ) {
          q.cleanup_failed[bead_id].next_retry_at = value.next_retry_at;
        }
        if (
          value.fetch_failure === 'timeout' ||
          value.fetch_failure === 'nonzero'
        ) {
          q.cleanup_failed[bead_id].fetch_failure = value.fetch_failure;
        }
        if (
          Number.isFinite(value.elapsed_ms) &&
          Number(value.elapsed_ms) >= 0
        ) {
          q.cleanup_failed[bead_id].elapsed_ms = Number(value.elapsed_ms);
        }
        if (
          typeof value.verify_operation_id === 'string' &&
          value.verify_operation_id
        ) {
          q.cleanup_failed[bead_id].verify_operation_id =
            value.verify_operation_id;
        }
        if (
          typeof value.deploy_operation_id === 'string' &&
          value.deploy_operation_id.length > 0
        ) {
          q.cleanup_failed[bead_id].deploy_operation_id =
            value.deploy_operation_id;
        }
        if (
          typeof value.interruption_notified_at === 'number' &&
          Number.isFinite(value.interruption_notified_at)
        ) {
          q.cleanup_failed[bead_id].interruption_notified_at =
            value.interruption_notified_at;
        }
        if (
          isRecord(value.diagnosis) &&
          typeof value.diagnosis.verdict === 'string' &&
          typeof value.diagnosis.attempt_id === 'string' &&
          typeof value.diagnosis.evidence === 'string'
        ) {
          q.cleanup_failed[bead_id].diagnosis = {
            verdict: value.diagnosis.verdict,
            attempt_id: value.diagnosis.attempt_id,
            consumed: value.diagnosis.consumed === true,
            evidence: value.diagnosis.evidence
          };
          if (typeof value.diagnosis.fix_bead_id === 'string') {
            q.cleanup_failed[bead_id].diagnosis.fix_bead_id =
              value.diagnosis.fix_bead_id;
          }
          if (value.diagnosis.malformed === true) {
            q.cleanup_failed[bead_id].diagnosis.malformed = true;
          }
        }
      }
    }
  }
  // A queue.json written before UI-5v7d has no key → empty queue, which reads
  // as "nothing is waiting to merge" — the state a restart should resume into.
  q.merge_queue = normalizeMergeQueue(raw.merge_queue);
  // A queue.json written before UI-yk55 has neither key → auto-merge OFF with no
  // exclusions, which is the state every such workspace was actually in. Unlike
  // `auto_advance` the stored value IS honoured on load — see the field doc.
  q.auto_merge = raw.auto_merge === true;
  q.auto_merge_skips = normalizeMergeSkips(raw.auto_merge_skips);
  q.verify_repairs = normalizeVerifyRepairs(raw.verify_repairs);
  if (isRecord(raw.codex_limit_requests)) {
    for (const [key, value] of Object.entries(raw.codex_limit_requests)) {
      if (/^[a-f0-9]{64}$/.test(key)) {
        q.codex_limit_requests[key] =
          typeof value === 'string' ? value : '재개 결과 불명';
      }
    }
  }
  q.attempt_failure_resumes = normalizeAttemptFailureResumes(
    raw.attempt_failure_resumes
  );
  // A queue.json written before UI-sd12 has no key → nothing shelved.
  q.merge_shelved = normalizeMergeShelved(raw.merge_shelved);
  if (isRecord(raw.merge_released)) {
    q.merge_released = {};
    for (const [id, item] of Object.entries(raw.merge_released)) {
      if (id && isRecord(item) && typeof item.pr_url === 'string') {
        q.merge_released[id] = {
          pr_url: item.pr_url,
          at: finiteOrNull(item.at) ?? 0
        };
      }
    }
  }
  if (isRecord(raw.merge_returns)) {
    q.merge_returns = {};
    for (const [id, authorities] of Object.entries(raw.merge_returns)) {
      if (id && Array.isArray(authorities)) {
        // An unreadable authority names no turn, unlike a row that had none.
        q.merge_returns[id] = authorities.flatMap((item) => {
          const authority = normalizeMergeAuthority(item);
          return item === null || authority ? [authority] : [];
        });
      }
    }
  }
  if (isRecord(raw.direct_merges)) {
    q.direct_merges = {};
    for (const [id, item] of Object.entries(raw.direct_merges)) {
      if (
        isRecord(item) &&
        item.bead_id === id &&
        typeof item.request_id === 'string' &&
        ['calling', 'merged', 'base_behind', 'conflict', 'refused'].includes(
          String(item.state)
        ) &&
        (item.state !== 'merged' || isSha(item.merge_sha)) &&
        isDirectMergePin(item)
      ) {
        q.direct_merges[id] = /** @type {DirectMergeRecord} */ (item);
      }
    }
  }
  if (isRecord(raw.merge_sends)) {
    q.merge_sends = {};
    for (const [pr_url, item] of Object.entries(raw.merge_sends)) {
      const send = normalizeMergeSend(item);
      if (send?.pr_url === pr_url) {
        q.merge_sends[pr_url] = send;
      }
    }
  }
  q.completion_intents = normalizeCompletionIntents(raw.completion_intents);
  recoverLegacyCompletionAnchors(q);
  q.discard_operations = normalizeDiscardOperations(raw.discard_operations);
  q.interactive_sessions = normalizeInteractiveSessions(
    raw.interactive_sessions
  );
  q.conversation_refusals = normalizeConversationRefusals(
    raw.conversation_refusals
  );
  if (isRecord(raw.external_wait_feedback)) {
    for (const [wait_id, value] of Object.entries(raw.external_wait_feedback)) {
      if (
        isRecord(value) &&
        typeof value.bead_id === 'string' &&
        ['session_resume', 'worker_resume', 'conversation_handoff'].includes(
          String(value.kind)
        ) &&
        typeof value.reason === 'string' &&
        Number.isFinite(value.at) &&
        Number.isInteger(value.version) &&
        Number(value.version) > 0
      ) {
        q.external_wait_feedback[wait_id] = {
          bead_id: value.bead_id,
          kind: /** @type {import('../../app/protocol.js').ExternalWaitFeedback['kind']} */ (
            value.kind
          ),
          reason: value.reason,
          at: Number(value.at),
          version: Number(value.version),
          session_ref:
            typeof value.session_ref === 'string' ? value.session_ref : null,
          owner_tmux:
            typeof value.owner_tmux === 'string' ? value.owner_tmux : null,
          ...(typeof value.focus_error === 'string'
            ? { focus_error: value.focus_error }
            : {})
        };
      }
    }
  }
  for (const key of /** @type {const} */ ([
    'spec_authoring_launches',
    'followup_spec_authoring_launches'
  ])) {
    const records = raw[key];
    if (!isRecord(records)) {
      continue;
    }
    for (const [bead_id, value] of Object.entries(records)) {
      if (
        isRecord(value) &&
        finiteOrNull(value.at) !== null &&
        typeof value.session === 'string'
      ) {
        const clicked_at = finiteOrNull(value.clicked_at);
        q[key][bead_id] = {
          at: Number(value.at),
          session: value.session,
          reason: stringOrNullValue(value.reason),
          ...(clicked_at === null ? {} : { clicked_at })
        };
      }
    }
  }
  if (typeof raw.spec_authoring_auto_open === 'boolean') {
    q.spec_authoring_auto_open = raw.spec_authoring_auto_open;
  }
  for (const [bead_id, value] of Object.entries(
    isRecord(raw.direct_placement_notices) ? raw.direct_placement_notices : {}
  )) {
    const at = isRecord(value) ? finiteOrNull(value.at) : null;
    if (at !== null) {
      q.direct_placement_notices[bead_id] = { at };
    }
  }
  q.session_inquiries = normalizeSessionInquiries(raw.session_inquiries);
  q.force_requests = normalizeForceRequests(raw.force_requests);
  q.force_patches = normalizeForcePatches(raw.force_patches);
  q.process_unconfirmed = normalizeProcessUnconfirmed(raw.process_unconfirmed);
  q.dropped_prs = normalizeDroppedPrs(raw.dropped_prs);
  q.review_waivers = normalizeReviewWaivers(raw.review_waivers);
  q.unconfirmed_acceptances = normalizeUnconfirmedAcceptances(
    raw.unconfirmed_acceptances
  );
  q.repo_resolutions = normalizeResolutions(raw.repo_resolutions);
  q.resolve_openings = Object.fromEntries(
    Object.entries(
      isRecord(raw.resolve_openings) ? raw.resolve_openings : {}
    ).flatMap(([session, value]) => {
      const opening = resolveOpening(value);
      if (!opening || opening.session !== session) {
        return [];
      }
      const reservation = isRecord(value) ? value.reservation : undefined;
      if (reservation === undefined) {
        return [[session, opening]];
      }
      if (
        !isRecord(reservation) ||
        typeof reservation.root !== 'string' ||
        !path.isAbsolute(reservation.root) ||
        typeof reservation.target !== 'string' ||
        !authoringId(reservation.target)
      ) {
        return [];
      }
      return [
        [
          session,
          {
            ...opening,
            reservation: { root: reservation.root, target: reservation.target }
          }
        ]
      ];
    })
  );
  q.resolve_placements = Object.fromEntries(
    Object.entries(
      isRecord(raw.resolve_placements) ? raw.resolve_placements : {}
    ).flatMap(([opening_id, target]) =>
      authoringId(opening_id) &&
      typeof target === 'string' &&
      authoringId(target)
        ? [[opening_id, target]]
        : []
    )
  );
  q.authoring_openings = Object.fromEntries(
    Object.entries(
      isRecord(raw.authoring_openings) ? raw.authoring_openings : {}
    ).flatMap(([session, value]) => {
      const opening = authoringOpening(value);
      return opening?.session === session ? [[session, opening]] : [];
    })
  );
  q.authoring_placements = Object.fromEntries(
    Object.entries(
      isRecord(raw.authoring_placements) ? raw.authoring_placements : {}
    ).flatMap(([bead_id, value]) => {
      const proof = authoringVerification(value);
      return authoringId(bead_id) && proof ? [[bead_id, proof]] : [];
    })
  );
  for (const [bead_id, value] of Object.entries(
    isRecord(raw.fix_waits) ? raw.fix_waits : {}
  )) {
    const wait = normalizeFixWait(value);
    if (wait) {
      q.fix_waits[bead_id] = wait;
    }
  }
  q.auto_proceed_used = normalizeAutoProceedUsed(raw.auto_proceed_used);
  // 부재·비객체·비불리언은 모두 '실행'으로 읽는다: opt-out은 사용자가 명시적으로
  // 켠 설정이며, 읽을 수 없는 값이 게이트를 건너뛰게 만들어서는 안 된다.
  q.repo_ops_auto_resolve = raw.repo_ops_auto_resolve === true;
  q.repo_ops_opt_out = {
    verify: isRecord(raw.repo_ops_opt_out)
      ? raw.repo_ops_opt_out.verify === true
      : false,
    deploy: isRecord(raw.repo_ops_opt_out)
      ? raw.repo_ops_opt_out.deploy === true
      : false
  };
  if (isRecord(raw.repo_operations)) {
    for (const [operation_id, operation] of Object.entries(
      raw.repo_operations
    )) {
      const normalized = normalizeRepoOperation(operation);
      if (normalized) {
        // A missing process field must not become proof that a script never ran.
        // Keep the refusal across unrelated saves, including a diagnosis update.
        if (
          normalized.kind === 'deploy' &&
          (normalized.execution_hold ||
            normalized.deploy_exclusion ||
            normalized.state === 'queued' ||
            normalized.state === 'retry_pending') &&
          (!isDeepStrictEqual(normalized, operation) ||
            normalized.subjects.some((subject) => {
              const entries = Object.entries(
                isRecord(raw.attempts) ? raw.attempts : {}
              );
              return entries.some(([key, value]) => {
                if (
                  !isRecord(value) ||
                  value.bead_id !== subject.bead_id ||
                  !isRecord(value.quickfix_landing) ||
                  !value.quickfix_landing.deploy_wait
                ) {
                  return false;
                }
                const attempt = q.attempts[key];
                return (
                  !attempt ||
                  value.attempt_id !== key ||
                  value.dismissed_at !== attempt.dismissed_at ||
                  value.quickfix_lane !== attempt.quickfix_lane ||
                  value.repo !== attempt.repo ||
                  value.target_base !== attempt.target_base ||
                  value.status !== attempt.status ||
                  value.cause !== attempt.cause ||
                  value.shared_placement_id !== attempt.shared_placement_id ||
                  !isDeepStrictEqual(
                    value.quickfix_landing,
                    attempt.quickfix_landing
                  )
                );
              });
            }))
        ) {
          normalized.deploy_evidence_invalid = true;
        }
        q.repo_operations[operation_id] = normalized;
      }
    }
  }
  // A counter that cannot be read restarts at 0. It only has to be monotonic
  // WITHIN the live sequence of clicks it disambiguates, and a fresh record for
  // an id that already exists is refused rather than silently adopted.
  q.manual_deploy_seq =
    Number.isInteger(raw.manual_deploy_seq) && Number(raw.manual_deploy_seq) > 0
      ? Number(raw.manual_deploy_seq)
      : 0;
  if (Array.isArray(raw.manual_deploy_requests)) {
    for (const row of raw.manual_deploy_requests) {
      if (
        isRecord(row) &&
        typeof row.repo_id === 'string' &&
        typeof row.request_id === 'string' &&
        typeof row.operation_id === 'string' &&
        (row.placement === 'front' || row.placement === 'normal') &&
        Number.isSafeInteger(row.order) &&
        typeof row.requested_at === 'number' &&
        (row.execution_id === null || typeof row.execution_id === 'string') &&
        (row.failure === undefined || typeof row.failure === 'string')
      ) {
        q.manual_deploy_requests.push({
          repo_id: row.repo_id,
          request_id: row.request_id,
          operation_id: row.operation_id,
          placement: row.placement,
          order: Number(row.order),
          requested_at: row.requested_at,
          execution_id: row.execution_id,
          ...normalizeNotices(row.notices),
          ...(typeof row.cancelled_at === 'number'
            ? { cancelled_at: row.cancelled_at }
            : {}),
          ...deployPressureFields(row),
          ...(row.failure ? { failure: row.failure } : {}),
          ...(row.forced === true
            ? { forced: /** @type {const} */ (true) }
            : {}),
          ...(isSha(row.failed_target_sha)
            ? { failed_target_sha: String(row.failed_target_sha).toLowerCase() }
            : {})
        });
      }
    }
  }
  q.post_merge_jobs = normalizePostMergeJobs(
    raw.post_merge_jobs,
    q.repo_operations
  );
  q.repo_operation_migration = normalizeRepoOperationMigration(
    raw.repo_operation_migration
  );
  q.lineages = normalizeRetryState(raw).lineages.filter((lineage) => {
    const latest = Object.values(q.attempts)
      .filter((attempt) => attempt.bead_id === lineage.bead_id)
      .sort((a, b) => (b.started_at ?? 0) - (a.started_at ?? 0))[0];
    return latest?.retry?.migrated !== 'unclassified_wait';
  });
  const delivered = new Set(
    q.pr_wait
      .filter((entry) => entry.pr_url && entry.head_ref)
      .map((entry) => entry.bead_id)
  );
  retireDeliveredRetries(
    q,
    Object.values(q.attempts).filter((attempt) =>
      delivered.has(attempt.bead_id)
    )
  );
  pruneRequestOrigins(q);
  // auto_advance intentionally left false — see load() restart-safety note.
  return q;
}

/**
 * @param {number} index
 * @param {number} length
 * @returns {number}
 */
function clampIndex(index, length) {
  if (typeof index !== 'number' || !Number.isFinite(index) || index < 0) {
    return length;
  }
  return Math.min(Math.floor(index), length);
}

/**
 * Resolve a waiting-lane name to its live entries array, or null when the
 * name is unknown or points at a serial slot beyond the configured count. An
 * absent/`'parallel'` lane is the parallel queue, so stale lane-less clients
 * keep working.
 *
 * @param {Queue} q
 * @param {unknown} lane
 * @returns {QueueEntry[]|null}
 */
function waitingLaneEntries(q, lane) {
  if (lane === undefined || lane === null || lane === 'parallel') {
    return q.queue;
  }
  const index = serialLaneIndex(lane);
  if (index === null || index >= q.serial_lane_count) {
    return null;
  }
  return q.serial_lanes[index].entries;
}

/**
 * Rebind a bead's lineage to the waiting lane it now sits in (UI-04vo §2).
 *
 * Keep an implementation lineage's lane in step with human placement. A
 * `waiting` attempt releases occupancy but can still be resumed, so it follows
 * the bead's placement too. The lane snapshots of `done`, `stopped`, and
 * `discarded` attempts remain history. Occupancy is judged separately by
 * {@link attemptHoldsSerialLane}.
 *
 * @param {Queue} q
 * @param {string} bead_id
 * @param {string|null} lane_id - New lane, or null when leaving serial lanes.
 */
function rebindLineageLane(q, bead_id, lane_id) {
  for (const attempt of Object.values(q.attempts)) {
    if (
      attempt.bead_id === bead_id &&
      // Lane membership belongs to the implementation lineage only (UI-hk74
      // §7): a head review that happens to be running is not what occupies a
      // serial lane, and stamping it would make the lane look busy after the
      // implementation attempt released it.
      (attempt.kind ?? 'implementation') === 'implementation' &&
      (attempt.status === 'waiting' ||
        !LANE_RELEASING_ATTEMPT_STATUSES.has(String(attempt.status)))
    ) {
      attempt.serial_lane_id = lane_id;
    }
  }
}

/**
 * Release the serial lanes LANDED lineages still hold (UI-4jcn).
 *
 * The release conditions are merge-and-cleanup completion or discard
 * (worker-lane-scheduling §2), but occupancy is rebuilt from attempt records
 * and {@link LANE_RELEASING_ATTEMPT_STATUSES} is narrower than terminality on
 * purpose: a `failed`/`orphaned` latest leaf keeps its lane until the lineage
 * lands. Nothing lowered it when the landing itself never terminated that attempt —
 * an externally merged PR, or a [머지] click on a bead whose last attempt
 * failed — so the lane stayed occupied forever, because every later release
 * event fires against work this bead no longer has.
 *
 * Reading the `done` lane inside occupancy is NOT the equivalent fix:
 * `pruneDoneBefore` ages those rows out, and the occupancy would come back
 * with them. The binding is cleared on the attempt instead, in the same
 * persist as the lane move, so it survives pruning and restart alike.
 *
 * `running`/`paused` attempts keep their binding: a live process owns its lane
 * whatever lane its bead now sits in. The attempt's own `status` is untouched —
 * a failure that landed anyway stays a failure in the record.
 *
 * @param {Queue} q
 * @param {Set<string>} bead_ids - The beads whose lineage has landed.
 */
function releaseLandedLineageLanes(q, bead_ids) {
  for (const attempt of Object.values(q.attempts)) {
    if (
      bead_ids.has(attempt.bead_id) &&
      (attempt.kind ?? 'implementation') === 'implementation' &&
      TERMINAL_ATTEMPT_STATUSES.has(String(attempt.status))
    ) {
      attempt.serial_lane_id = null;
    }
  }
}

/**
 * Apply the blocks correction to one serial lane's durable order (UI-04vo §3).
 *
 * The correction has to land on the STORED order, not only on the snapshot
 * projection: head selection reads `entries[0]`, so a lane whose blocker sits
 * behind its blockee would pick a permanently blocked head and stall forever.
 * A cycle disables the correction (fail-visible in the UI) rather than
 * inventing an order.
 *
 * @param {Queue} q
 * @param {unknown} lane
 * @param {{ blocker: string, blockee: string }[]|undefined} blocks_edges
 */
function applyLaneBlocksOrder(q, lane, blocks_edges) {
  const index = serialLaneIndex(lane);
  if (index === null || index >= q.serial_lane_count) {
    return;
  }
  const target = q.serial_lanes[index];
  const topo = orderLaneByBlocks(
    target.entries.map((e) => e.bead_id),
    Array.isArray(blocks_edges) ? blocks_edges : []
  );
  if (topo.cycle) {
    return;
  }
  const by_id = new Map(target.entries.map((e) => [e.bead_id, e]));
  target.entries = topo.order.map(
    (bead_id) => /** @type {QueueEntry} */ (by_id.get(bead_id))
  );
}

/**
 * Move the selected rows of the written lane behind everything they wait for,
 * in any lane or repository, and report whether nobody new is left waiting on
 * each other (UI-ua50). A write without `waits` keeps the direct correction
 * alone, and the parallel lane orders nobody.
 *
 * @param {import('../../app/utils/placement/lane-order.js').SerialSeats} before
 * @param {Queue} next
 * @param {unknown} lane
 * @param {string[]} selected
 * @param {import('../../app/utils/placement/lane-order.js').Wait[]|undefined} waits
 * @returns {boolean}
 */
function settleLaneWaits(before, next, lane, selected, waits) {
  const index = serialLaneIndex(lane);
  if (!waits || index === null) {
    return true;
  }
  const target = next.serial_lanes[index];
  const order = settleSeats(before, serialSeats(next), selected, waits)?.[
    target.id
  ].rows;
  if (!order) {
    return false;
  }
  const by_id = new Map(target.entries.map((entry) => [entry.bead_id, entry]));
  target.entries = order.map(
    (bead_id) => /** @type {QueueEntry} */ (by_id.get(bead_id))
  );
  return true;
}

/**
 * The beads that are doing work right now: an active attempt, a PR wait, or a
 * discard in flight. Resume leaves the parent `paused` as history, so only a
 * non-withdrawn leaf pause still counts.
 *
 * @param {Queue} q
 * @param {LaneHoldFacts} [facts]
 * @returns {Set<string>}
 */
function activeBeadIds(q, facts = laneHoldFacts(q)) {
  /** @type {Set<string>} */
  const active = new Set();
  for (const attempt of Object.values(q.attempts)) {
    if (
      !isWithdrawnAttempt(attempt) &&
      !(
        attempt.status === 'paused' && facts.resumed_ids.has(attempt.attempt_id)
      ) &&
      !TERMINAL_ATTEMPT_STATUSES.has(String(attempt.status))
    ) {
      active.add(attempt.bead_id);
    }
  }
  for (const entry of q.pr_wait) {
    active.add(entry.bead_id);
  }
  for (const operation of Object.values(q.discard_operations)) {
    if (discardOperationActive(operation)) {
      active.add(operation.bead_id);
    }
  }
  return active;
}

/**
 * @param {Queue} queue
 * @param {string} bead_id
 */
export function handoffSeat(queue, bead_id) {
  return (
    queue.queue.find((row) => row.bead_id === bead_id) ??
    queue.serial_lanes
      .flatMap((lane) => lane.entries)
      .find((row) => row.bead_id === bead_id)
  );
}

/**
 * Remove a bead from every lane (used for two-way moves + dedupe).
 *
 * The merge queue goes with them (UI-5v7d §1): a merge turn only means anything
 * while the bead is in `pr_wait`, so a bead that left the lane — merged and
 * cleaned, discarded, dragged back to 대기 — must not keep a place in line. The
 * driver reads the same disappearance and moves on to the next item.
 *
 * @param {Queue} q
 * @param {string} bead_id
 * @param {boolean} [preserve_authoring] - True for a move within the same placement.
 */
function removeFromLanes(q, bead_id, preserve_authoring = false) {
  q.queue = q.queue.filter((e) => e.bead_id !== bead_id);
  for (const lane of q.serial_lanes) {
    lane.entries = lane.entries.filter((e) => e.bead_id !== bead_id);
  }
  q.pr_wait = q.pr_wait.filter((e) => e.bead_id !== bead_id);
  // Leaving `done` ends that run, so its direct-request evidence must not be
  // inherited by the next placement; a done row keeps its own snapshot.
  if (q.done.some((e) => e.bead_id === bead_id)) {
    delete q.request_origins[bead_id];
  }
  q.done = q.done.filter((e) => e.bead_id !== bead_id);
  q.merge_queue = q.merge_queue.filter((e) => e.bead_id !== bead_id);
  // The auto-merge exclusion describes a `pr_wait` member (UI-yk55 §3.2.1): a
  // bead that merged, was discarded, or was dragged back out of the lane carries
  // no exclusion into whatever happens to it next.
  delete q.auto_merge_skips[bead_id];
  // The shelf goes with every lane exit too (UI-sd12 §3.1), and so do the
  // release from it and the authorities a hold took out (UI-yvny §2, §3). The
  // ONE caller that must keep them — a `pr_wait` re-entry — restores them
  // itself (`moveToPrWait`).
  delete q.merge_shelved[bead_id];
  delete q.merge_released?.[bead_id];
  delete q.merge_returns?.[bead_id];
  if (!preserve_authoring) {
    delete q.authoring_placements[bead_id];
  }
}

/**
 * @param {Queue} next
 * @param {string} bead_id
 * @param {'held'|'cancelled'} [state]
 */
function removePlacement(next, bead_id, state = 'cancelled') {
  removeFromLanes(next, bead_id);
  settleFollowup(next, bead_id, state);
  clearFailureResume(next, bead_id, true);
  rebindLineageLane(next, bead_id, null);
  delete next.admission[bead_id];
  delete next.cleanup_failed[bead_id];
}

/**
 * @param {Queue} q
 * @param {string} bead_id
 * @param {Exclude<FollowupState,'pending'>} state
 */
function settleFollowup(q, bead_id, state) {
  const request = Object.hasOwn(q.followup_requests, bead_id)
    ? q.followup_requests[bead_id]
    : null;
  if (request) {
    // A later screen placement can consume a pending generation but cannot
    // turn an already rejected or cancelled submission into a successful one.
    if (state !== 'consumed' || request.state === 'pending') {
      request.state = state;
    }
    delete request.recovered_seat;
    delete request.request_ref;
  }
  if (request || Object.hasOwn(q.followup_invalid_through, bead_id)) {
    q.followup_invalid_through[bead_id] = q.revision;
  }
}

/**
 * @param {Queue} q
 * @param {string} lane
 * @param {number} index
 * @param {string} bead_id
 * @param {{blocker:string, blockee:string}[]} edges
 */
function followupPremises(q, lane, index, bead_id, edges) {
  const order = waitingLaneEntries(q, lane)?.map((entry) => entry.bead_id);
  return JSON.stringify({
    order,
    before: order?.[index - 1] ?? null,
    after: order?.[index] ?? null,
    lane_count: q.serial_lane_count,
    slots: q.slots,
    occupancy: heldSerialLaneOf(q, bead_id),
    edges: edges.map((edge) => [edge.blocker, edge.blockee]).sort()
  });
}

/**
 * Settle one attempt as withdrawn (2026-10-01 stall-reconcile D7) inside the
 * caller's mutation: `paused` with the `withdrawn` stamp, the bead out of every
 * waiting lane with its serial-lane binding released, and every automatic
 * continuation of it — the retry lineage and the auto-resume receipts — gone,
 * all in ONE persist so a restart never sees half of it.
 *
 * The cause becomes `withdrawn` so every cause-keyed continuation path
 * (`provider_outage:*` recovery, `account_preempt:*` relaunch) passes it by;
 * what the ✕ found survives in the stamp.
 *
 * @param {Queue} q
 * @param {Attempt} cur
 * @param {AttemptWithdrawal} withdrawal
 * @param {Partial<Attempt>} [patch]
 */
function applyWithdrawal(q, cur, withdrawal, patch = {}) {
  q.attempts[cur.attempt_id] = makeAttempt({
    ...cur,
    ...patch,
    attempt_id: cur.attempt_id,
    bead_id: cur.bead_id,
    status: 'paused',
    cause: 'withdrawn',
    finished_at: patch.finished_at ?? cur.finished_at ?? withdrawal.at,
    auto_resume_refusal: null,
    withdrawn: withdrawal
  });
  removeFromLanes(q, cur.bead_id);
  settleFollowup(q, cur.bead_id, 'cancelled');
  clearFailureResume(q, cur.bead_id, true);
  rebindLineageLane(q, cur.bead_id, null);
  delete q.admission[cur.bead_id];
  q.lineages = q.lineages.filter((lineage) => lineage.bead_id !== cur.bead_id);
  q.auto_resume_pending = q.auto_resume_pending.filter(
    (entry) => entry.attempt_id !== cur.attempt_id
  );
}

/**
 * @param {Queue} q
 * @param {string} bead_id
 */
function hasActiveDiscardOperation(q, bead_id) {
  return Object.values(q.discard_operations).some(
    (operation) =>
      operation.bead_id === bead_id && discardOperationActive(operation)
  );
}

/**
 * Whether a bead may take a place in the merge queue (UI-wwby §2).
 *
 * The EXTERNAL bypass stays — an external row has no durable `pr_wait` entry to
 * be a member of, which is the whole reason it exists (UI-7agi §4) — but it is
 * now subordinate to lane exclusivity: a bead sitting in `queue` or `done` is
 * refused whatever the caller claims about it. That makes the store the final
 * gate rather than the overlay, so the exclusivity `removeFromLanes` just
 * established cannot be undone a moment later by a stale registry row. Both
 * enqueue paths share it deliberately: a manual [머지] click must not be a way
 * around a rule the automatic enroller obeys.
 *
 * @param {Queue} q
 * @param {string} bead_id
 * @param {boolean} external
 */
function enqueueMember(q, bead_id, external) {
  if (inNonPrWaitLane(q, bead_id)) {
    return false;
  }
  return external || q.pr_wait.some((e) => e.bead_id === bead_id);
}

/**
 * Whether a bead sits in `queue`, a serial lane, or `done` — every lane other
 * than `pr_wait`. Membership there excludes the states that only a `pr_wait`
 * member (or a lane-less external row) can be in: a merge turn and a
 * post-merge cleanup failure.
 *
 * @param {Queue} q
 * @param {string} bead_id
 */
function inNonPrWaitLane(q, bead_id) {
  return (
    q.queue.some((e) => e.bead_id === bead_id) ||
    q.serial_lanes.some((lane) =>
      lane.entries.some((e) => e.bead_id === bead_id)
    ) ||
    q.done.some((e) => e.bead_id === bead_id)
  );
}

/**
 * Insert runnable work immediately before the durable yielded suffix.
 *
 * Every NEW merge-queue entry comes through here, so this is where the shelf
 * invariant is canonical (UI-sd12 §3.3): a shelved bead is refused and nothing
 * is written. Callers check {@link isMergeShelved} first wherever the refusal
 * must also skip their own side effects or name a reason.
 *
 * @param {Queue} q
 * @param {MergeQueueEntry} entry
 * @returns {boolean} false when the bead is shelved and nothing was inserted.
 */
function insertRunnableMergeEntry(q, entry) {
  if (isMergeShelved(q, entry.bead_id)) {
    return false;
  }
  const yielded_at = q.merge_queue.findIndex(
    (item) => item.resolution?.state === 'yielded'
  );
  const index = yielded_at < 0 ? q.merge_queue.length : yielded_at;
  q.merge_queue.splice(index, 0, entry);
  return true;
}

/**
 * Put a queued entry behind the other runnable ones. The entry a merge turn is
 * judged by is the first one, so a root that waits must not stay there.
 *
 * @param {Queue} q
 * @param {string} bead_id
 * @returns {boolean} Whether the order changed.
 */
function moveBehindRunnable(q, bead_id) {
  const before = q.merge_queue;
  const entry = before.find((item) => item.bead_id === bead_id);
  if (!entry) {
    return false;
  }
  q.merge_queue = before.filter((item) => item !== entry);
  insertRunnableMergeEntry(q, entry);
  return q.merge_queue.some((item, index) => item !== before[index]);
}

/**
 * Give the merge queue a person's own authority over one PR at one commit
 * (UI-ttvg). The caller has decided the row may take it.
 *
 * @param {Queue} next
 * @param {DirectMergePin} direct
 * @param {string} id - The authority id the merge is recorded under.
 * @param {number} at
 */
function grantDirectMerge(next, direct, id, at) {
  const { bead_id, head_sha, target_base } = direct;
  const intent = next.completion_intents[bead_id];
  if (intent) {
    intent.phase = 'merging';
    intent.subject.head_sha = head_sha;
    intent.terminal_reason = null;
    intent.hold = null;
    intent.auto_resolution = null;
    intent.paused_resolution = null;
    delete intent.followup_wait;
    delete intent.hold_return;
    delete intent.merge_retry;
  }
  delete next.auto_merge_skips[bead_id];
  if (next.direct_merges) {
    delete next.direct_merges[bead_id];
  }
  const authority = {
    source: /** @type {const} */ ('manual'),
    id,
    requested_head_sha: head_sha,
    target_base,
    granted_at: at,
    direct
  };
  const entry = next.merge_queue.find((item) => item.bead_id === bead_id);
  if (entry) {
    entry.authority = authority;
    delete entry.hold;
  } else {
    insertRunnableMergeEntry(next, {
      bead_id,
      authority,
      resolution: null,
      resolution_rounds: 0,
      rebase_rounds: 0
    });
  }
}

/**
 * Drop the closing marks the forced requests left on this Bead: its row is
 * finished, so the Bead stays closed whoever finished it.
 *
 * @param {Queue} next
 * @param {string} bead_id
 */
function forgetForceClosing(next, bead_id) {
  for (const record of Object.values(next.force_requests)) {
    if (record.closing?.bead_id === bead_id) {
      delete record.closing;
    }
  }
}

/**
 * Put one step on a forced request's record. A step run again replaces its own
 * line, so a resumed request keeps one line per step.
 *
 * @param {import('./force/records.js').ForceRequestRecord} record
 * @param {import('./force/records.js').ForceStep} step
 */
function putForceStep(record, step) {
  const index = record.steps.findIndex((item) => item.step === step.step);
  if (index >= 0) {
    record.steps[index] = step;
  } else {
    record.steps.push(step);
  }
}

/**
 * Move one merged row to `done` with everything the Worker still kept for it
 * (UI-sdcc). A row only the PR scan knows has no durable entry to carry over.
 *
 * @param {Queue} next
 * @param {string} bead_id
 * @param {string} merge_sha
 * @param {number} at
 * @returns {boolean}
 */
function landPrWaitRow(next, bead_id, merge_sha, at) {
  const row = next.pr_wait.find((entry) => entry.bead_id === bead_id);
  const done_entry = row
    ? normalizeEntry({ ...row, merge_sha, added_at: at })
    : makeQueueEntry(bead_id, at);
  if (!done_entry) {
    return false;
  }
  removeFromLanes(next, bead_id);
  removeVerifyRepairs(next, bead_id);
  dropMergeSends(next, bead_id);
  releaseLandedLineageLanes(next, new Set([bead_id]));
  clearFailureResume(next, bead_id, true);
  delete next.cleanup_failed[bead_id];
  delete next.fix_waits[bead_id];
  delete next.completion_intents[bead_id];
  delete next.review_waivers[bead_id];
  forgetForceClosing(next, bead_id);
  next.lineages = next.lineages.filter(
    (lineage) => lineage.bead_id !== bead_id
  );
  for (const attempt of Object.values(next.attempts)) {
    if (
      attempt.bead_id === bead_id &&
      attempt.status === 'retry_wait' &&
      attempt.retry
    ) {
      attempt.retry.next_at = null;
    }
  }
  done_entry.request_origin = next.request_origins[bead_id] ?? null;
  next.done.push(done_entry);
  return true;
}

/**
 * Take back a deployment asked for by hand that nothing launched yet.
 *
 * @param {ManualDeployRequest|undefined} request
 * @param {number} at
 * @returns {boolean} False when there is nothing left to take back.
 */
function withdrawManualDeploy(request, at) {
  if (
    !request ||
    request.execution_id !== null ||
    request.failure ||
    request.cancelled_at !== undefined
  ) {
    return false;
  }
  request.cancelled_at = at;
  delete request.resource_wait;
  return true;
}

/**
 * Whether a held operation has no Bead any more: a person cleared the last one
 * while nobody could say its script was over (worker-force-api §2).
 *
 * @param {RepoOperation} operation
 */
export function heldWithoutBead(operation) {
  return !!operation.execution_hold && !!operation.dismissed;
}

/**
 * Whether a verify is held because its check never got a seat. It is stored as
 * a cancel, not as an `execution_hold`: nothing of it can still be running, so
 * it blocks no other operation, and like every cancel it carries no verdict and
 * only a person runs it again.
 *
 * @param {RepoOperation|null|undefined} operation
 */
export function heldForSeat(operation) {
  return (
    operation?.state === 'cancelled' &&
    operation.cancellation_reason === SEAT_WAIT_EXPIRED
  );
}

/**
 * End a repository operation a person settled by hand (worker-force-api §2,
 * §3), together with everything that would start it again by itself: the
 * reserved retry, the launch claim and hold, and the repair wait that reruns
 * it when its fix lands.
 *
 * @param {Queue} next
 * @param {string} operation_id
 * @param {'failed'|'cancelled'} state
 * @param {number} at
 */
function endRepoOperation(next, operation_id, state, at) {
  const operation = next.repo_operations[operation_id];
  operation.state = state;
  operation.finished_at ??= at;
  operation.process_identity = null;
  if (operation.retry?.outcome === 'pending') {
    operation.retry.outcome = 'not_applicable';
    operation.retry.blocked_reason = 'user_request';
  }
  for (const field of /** @type {const} */ ([
    'execution_hold',
    'hold_reason',
    'deploy_launch_requested_at',
    'verify_wait_timeout_ms',
    'verify_wait_attempt_id',
    'resource_wait',
    'fix_wait'
  ])) {
    delete operation[field];
  }
  for (const [key, wait] of Object.entries(next.fix_waits)) {
    if (
      key === `repo-op:${operation_id}` ||
      wait.chain_head === operation_id ||
      wait.rerun_from_operation_id === operation_id
    ) {
      delete next.fix_waits[key];
    }
  }
}

/**
 * Settle every unsettled review session of the given beads as cancelled — the
 * shared half of [취소] and [보관] (UI-d7fy §5.6, UI-sd12 §3.2). The authority
 * those sessions were dispatched under leaves in the same write, and the
 * caller stops the processes AFTER the persist.
 *
 * @param {Queue} next
 * @param {string[]} bead_ids
 * @param {number} at
 * @returns {string[]} The attempt ids this write settled.
 */
function cancelReviewSessions(next, bead_ids, at) {
  /** @type {string[]} */
  const cancelled = [];
  for (const attempt of Object.values(next.attempts)) {
    if (
      attempt.kind !== 'review_session' ||
      !bead_ids.includes(attempt.bead_id) ||
      TERMINAL_ATTEMPT_STATUSES.has(String(attempt.status))
    ) {
      continue;
    }
    attempt.status = 'failed';
    attempt.cause = 'cancelled';
    attempt.control = null;
    attempt.finished_at = at;
    cancelled.push(attempt.attempt_id);
  }
  return cancelled;
}

/**
 * Whether a red-base wait stands for `head_sha` — the same-head row the
 * automatic enroller must not put back in the merge queue and the poller must
 * not verify (UI-ty6k §4.1 4단계), exactly as a `holding` intent's held head is
 * not re-enrolled. A new head is neither: its verify runs, its row comes back
 * and the stale rule ends the wait.
 *
 * @param {CompletionIntent} intent
 * @param {unknown} head_sha
 * @returns {boolean}
 */
export function followupWaitStands(intent, head_sha) {
  return (
    intent.phase === 'waiting_followup' &&
    typeof head_sha === 'string' &&
    intent.followup_wait?.head_sha === head_sha
  );
}

/**
 * Where a held root's pending hold-return request stands (UI-nqbx §4.3). The
 * request stays on the record until a launch is confirmed, so a restart in
 * between still launches it once:
 * - `used`: a conversation of the row launched at or after the request — the
 *   return conversation itself, or one a person opened — so it is spent.
 * - `deferred`: an earlier conversation window of the row is still open.
 * - `due`: nothing stands in the way of the launch.
 * Null `request` when there is none, or it no longer names the held head and
 * PR.
 *
 * @param {Queue} queue
 * @param {string} root_bead_id
 * @returns {{ request: CompletionHoldReturn, state: 'used'|'deferred'|'due' }|{ request: null, state: null }}
 */
export function completionHoldReturnState(queue, root_bead_id) {
  const intent = queue.completion_intents?.[root_bead_id];
  const request = intent?.hold_return;
  if (
    !intent ||
    !request ||
    intent.phase !== 'holding' ||
    !intent.hold ||
    request.head_sha !== intent.hold.head_sha ||
    request.head_sha !== intent.subject.head_sha ||
    request.pr_url !== intent.subject.pr_url
  ) {
    return { request: null, state: null };
  }
  const windows = Object.values(queue.interactive_sessions || {}).filter(
    (record) => record?.bead_id === root_bead_id
  );
  if (windows.some((record) => record.launched_at >= request.requested_at)) {
    return { request, state: 'used' };
  }
  if (windows.some((record) => record.settled_at === null)) {
    return { request, state: 'deferred' };
  }
  return { request, state: 'due' };
}

/**
 * Resume one paused saga without discarding its current subject or lineage.
 * The merged SHA is the durable discriminator between pre-merge gating and
 * post-merge cleanup replay.
 *
 * @param {Queue} next
 * @param {string} root_bead_id
 * @param {Pick<MergeQueueEntry, 'authority'|'review_enrolled_head_sha'>} [enrollment]
 */
function resumeCompletionIntentRecord(next, root_bead_id, enrollment = {}) {
  const intent = next.completion_intents[root_bead_id];
  if (
    next.auto_merge !== true ||
    !intent ||
    intent.phase !== 'paused' ||
    intent.active_op !== null ||
    // A shelved root stays paused (UI-sd12 §3.3): resuming would hand it a
    // queue position, which the shelf exists to withhold.
    isMergeShelved(next, root_bead_id)
  ) {
    return false;
  }
  const parked = intent.paused_resolution;
  if (parked) {
    // The OFF boundary parked a live resolution, so resuming restores it
    // verbatim — same class, same attempts, same schedule. A pause that handed
    // back a fresh budget would be an unbounded retry ladder with extra steps.
    intent.auto_resolution = parked;
    intent.paused_resolution = null;
    intent.phase = COMPLETION_AUTO_RESOLUTION_PHASE[parked.class];
  } else {
    intent.phase = intent.subject.merged_sha === null ? 'gating' : 'cleaning';
  }
  // A red-base wait is observed off-queue (UI-ty6k §4.1 4단계); a row would
  // halt the merge queue behind it.
  if (
    intent.phase !== 'waiting_followup' &&
    !next.merge_queue.some((entry) => entry.bead_id === root_bead_id)
  ) {
    insertRunnableMergeEntry(next, {
      bead_id: root_bead_id,
      resolution_rounds: 0,
      rebase_rounds: 0,
      resolution: null,
      ...enrollment
    });
  }
  if (next.auto_merge_skips[root_bead_id]) {
    delete next.auto_merge_skips[root_bead_id];
  }
  return true;
}

/**
 * Return the sole immutable root attempt used to anchor a completion lineage.
 * Completion repair descendants carry a non-null operation id, so they can
 * never be mistaken for the root provenance record.
 *
 * @param {Queue} queue
 * @param {string} root_bead_id
 * @returns {Attempt|null}
 */
function originalCompletionAnchor(queue, root_bead_id) {
  const anchors = Object.values(queue.attempts).filter(
    (attempt) =>
      attempt.bead_id === root_bead_id &&
      attempt.completion_root_id === root_bead_id &&
      attempt.completion_op_id === null
  );
  return anchors.length === 1 ? anchors[0] : null;
}

/**
 * Backfill the one unambiguous root provenance record written before root
 * anchors existed. Current completion intake writes its anchor atomically.
 *
 * @param {Queue} queue
 */
function recoverLegacyCompletionAnchors(queue) {
  for (const [root_bead_id, intent] of Object.entries(
    queue.completion_intents
  )) {
    if (originalCompletionAnchor(queue, root_bead_id)) {
      continue;
    }
    const candidates = Object.values(queue.attempts).filter(
      (attempt) =>
        attempt.bead_id === root_bead_id &&
        attempt.target_base === intent.target_base &&
        attempt.base_oid === intent.subject.base_sha &&
        attempt.completion_root_id === null &&
        attempt.completion_op_id === null &&
        attempt.completion_failure_key === null
    );
    if (candidates.length === 1) {
      candidates[0].completion_root_id = root_bead_id;
      candidates[0].completion_op_id = null;
    }
  }
}

/**
 * Validate that an attempt can become a completion intent's sole root anchor.
 * This is intentionally separate from the mutation so callers can reject an
 * invalid intake without partially placing its merge-queue entry.
 *
 * @param {Queue} queue
 * @param {string} root_bead_id
 * @param {string|null|undefined} source_attempt_id
 * @param {string} target_base
 * @param {CompletionSubject} subject
 * @returns {Attempt|null}
 */
function completionSourceForAnchor(
  queue,
  root_bead_id,
  source_attempt_id,
  target_base,
  subject
) {
  if (typeof source_attempt_id !== 'string' || source_attempt_id.length === 0) {
    return null;
  }
  const source = queue.attempts[source_attempt_id];
  if (
    !source ||
    source.bead_id !== root_bead_id ||
    source.target_base !== target_base ||
    source.base_oid !== subject.base_sha ||
    (source.completion_root_id !== null &&
      source.completion_root_id !== root_bead_id) ||
    source.completion_op_id !== null ||
    source.completion_failure_key !== null
  ) {
    return null;
  }
  const anchors = Object.values(queue.attempts).filter(
    (attempt) =>
      attempt.bead_id === root_bead_id &&
      attempt.completion_root_id === root_bead_id &&
      attempt.completion_op_id === null
  );
  return anchors.length === 0 ||
    (anchors.length === 1 && anchors[0].attempt_id === source_attempt_id)
    ? source
    : null;
}

/**
 * The root's Done transition is also the saga's durable completion receipt.
 * Repair children are not keys in this map, so their own cleanup cannot close
 * the root by accident.
 *
 * @param {Queue} q
 * @param {string} bead_id
 */
function completeIntentForDone(q, bead_id) {
  const intent = q.completion_intents[bead_id];
  if (!intent) {
    return;
  }
  intent.phase = 'completed';
  intent.active_op = null;
  intent.auto_resolution = null;
  intent.paused_resolution = null;
  intent.terminal_reason = null;
}

/**
 * Has this completion saga FINISHED — the `done`이 "saga 종료 후" transferable
 * becomes true (§7)?
 *
 * The predicate is the intent's own record of its termination, not the presence
 * of its key: {@link completeIntentForDone} is what ends a saga, and it writes
 * `completed` with no `active_op` and no `terminal_reason`. The key itself
 * survives that until the done-lane prune sweeps it days later, so holding on
 * key presence would pin every finished bead's records for exactly as long.
 *
 * `needs_human` is NOT finished. That phase stops the saga on a question a
 * human still has to answer, and answering it resumes the same intent — the
 * records it names must still be in the queue when that happens.
 *
 * @param {CompletionIntent|undefined} intent
 * @returns {boolean}
 */
function isFinishedCompletionIntent(intent) {
  // The migration hands this the RAW file's intents, where a value may be
  // anything at all; anything that is not a recognizable finished saga holds.
  return isRecord(intent) && intent.phase === 'completed' && !intent.active_op;
}

/**
 * Attempt statuses whose record is a PROCESSED terminal — the ones §7 moves out
 * of `queue.json` into the bead's own directory.
 *
 * `failed` is deliberately absent: a failure is processed only once it carries a
 * `dismissed_at`, which {@link isProcessedTerminalAttempt} checks separately. So
 * are `paused`, `stopped` and `orphaned` — `paused` is resumable, and the other
 * two are still judged on the board. `waiting` is absent for the same reason
 * (waiting-tier spec §4.5): its held tile and its re-dispatch judgment both
 * keep reading the record, so it stays in `queue.json`.
 *
 * @type {ReadonlySet<string>}
 */
const PROCESSED_TERMINAL_STATUSES = Object.freeze(
  new Set(['done', 'discarded', 'superseded'])
);

/**
 * The timeline kinds that can carry an attempt's terminal fact (§5). Used both
 * to WRITE the ordering guarantee's event and to recognize one a producer
 * already wrote, so the transfer never records the same ending twice.
 *
 * @type {ReadonlySet<string>}
 */
const TERMINAL_TIMELINE_KINDS = Object.freeze(
  new Set(['session_ended', 'attempt_failed'])
);

/**
 * @param {Attempt} attempt
 * @returns {boolean} Whether this record is a processed terminal (§7).
 */
function isProcessedTerminalAttempt(attempt) {
  // A `stopped` record waits on the board like a failure does; a person's
  // forced `clear` is what acknowledges it (worker-force-api §3).
  if (attempt.status === 'failed' || attempt.status === 'stopped') {
    return typeof attempt.dismissed_at === 'number';
  }
  return PROCESSED_TERMINAL_STATUSES.has(String(attempt.status));
}

/**
 * The bead ids whose attempt records must ALL stay in `queue.json`, whatever
 * their own status says.
 *
 * These are the beads whose PROCESSED-terminal records are still live material
 * for a reader, so the suffix rule below is not enough for them (§4):
 *
 *   - a `pr_wait` member — `pr-poller.js` reads the PR number out of its
 *     `verify_result`, and `pr-actions.js` reads `target_base` for
 *     `expectedBaseFor` and the newest implementation attempt for the receipt
 *     baseline, all of them off a `done` record;
 *   - a `merge_queue` member — `merge-candidates.js` builds the completion
 *     subject (`target_base`, `base_oid`) from the same kind of record;
 *   - an UNFINISHED completion saga — the intent names the `done` attempt it
 *     is still driving, and `needs_human` is not finished;
 *   - a discard operation still in flight — `discard-coordinator.js` already
 *     reads the union, but an operation in progress must not watch its own
 *     input set change underneath it.
 *
 * The waiting lanes (`queue`, the serial lanes) are deliberately NOT held. A
 * waiting bead's readers ask either for its last implementation attempt, which
 * the suffix invariant preserves, or for unprocessed residue only, which the
 * processed-terminal definition preserves. Serial-lane OCCUPANCY is guarded by
 * the record itself in {@link isTransferableRecord}, not by lane membership, so
 * a lane hold here would buy nothing but accumulation. The `done` lane is not
 * held either: that is the settled archive, and holding it would pin every
 * finished bead's history in the state file forever.
 *
 * "Any unprocessed attempt holds its whole bead" is likewise gone. What kept
 * that rule honest was never the grouping but the ORDER — transferring a newer
 * `done` while an older undismissed `failed` stays behind is what resurrects a
 * settled failure as the bead's last attempt. {@link transferableAttempts}
 * enforces exactly that, per attempt, so the coarse hold is no longer the thing
 * standing between the readers and a wrong answer.
 *
 * @param {Queue} q
 * @returns {Set<string>}
 */
function heldBeads(q) {
  /** @type {Set<string>} */
  const held = new Set();
  for (const entry of q.pr_wait) {
    held.add(entry.bead_id);
  }
  for (const entry of q.merge_queue) {
    held.add(entry.bead_id);
  }
  for (const [bead_id, intent] of Object.entries(q.completion_intents)) {
    if (!isFinishedCompletionIntent(intent)) {
      held.add(bead_id);
    }
  }
  for (const operation of Object.values(q.discard_operations)) {
    if (discardOperationActive(operation)) {
      held.add(operation.bead_id);
    }
  }
  return held;
}

/**
 * Whether ONE record may leave `queue.json` — processed-terminal (§7), owing no
 * claim, and not holding a serial lane (§3).
 *
 * The lane half is {@link attemptHoldsSerialLane}, the same judgment
 * `scheduler.js` `activeLaneLineages` reads: `dismissed_at` is a UI hide, never
 * a release, so a dismissed `failed` and a `superseded` leaf that are their
 * bead's latest are processed terminals that still hold a lane — transferring
 * one would let another lineage walk into an occupied lane.
 *
 * This predicate says nothing about ORDER. Whether a transferable record may
 * actually go is decided by {@link transferableAttempts}, and the order it
 * decides on is the INSERTION order of `q.attempts` — the order every "which is
 * this bead's last attempt" reader walks. The timestamp sort in
 * {@link createQueueStore.readAttemptsForBead} is a DISPLAY order and must
 * never be used here: a clock that went backwards, or a legacy record with a
 * smaller `finished_at` than the failure it followed, would sort the suffix
 * apart from the way the readers read it.
 *
 * @param {Attempt} attempt
 * @param {LaneHoldFacts} facts
 * @returns {boolean}
 */
function isTransferableRecord(attempt, facts) {
  if (hubWindowPending(attempt)) {
    return false;
  }
  if (!isProcessedTerminalAttempt(attempt)) {
    return false;
  }
  // Only the records here are ever asked to give a claim back (UI-rh8q). A
  // delivered bead's status belongs to its delivery.
  if (attempt.status !== 'done' && owesClaimRelease(attempt)) {
    return false;
  }
  return (
    serialLaneIndex(attempt.serial_lane_id) === null ||
    !attemptHoldsSerialLane(attempt, facts)
  );
}

/**
 * The attempts this pass may move out of `queue.json` (§3). No per-bead cap:
 * a cap would evict by count, and the record it evicted first would be the
 * oldest unprocessed failure — exactly the one a human still has to look at.
 *
 * The rule is a SUFFIX invariant: what stays in `queue.json` is the newest
 * suffix of each bead's history, so an attempt leaves only when every OLDER
 * attempt of the same bead leaves in the same pass. That is what keeps the
 * readers correct without moving any of them to the union: the maximum of a
 * non-empty suffix is the maximum of the whole history, and an empty suffix
 * means the whole history is processed-terminal, which every reader already
 * reads as "nothing to judge". Kind is not filtered — the suffix of the whole
 * order is also a suffix of the implementation-only subsequence, so a reader
 * that skips review or repair records gets the same answer.
 *
 * "Older" is INSERTION order, never a timestamp — see
 * {@link isTransferableRecord}.
 *
 * Exported for `record-retention.js`: the one-time migration (§8.3 step 1)
 * transfers exactly the same set out of the pre-split `queue.json`, and a
 * second copy of this judgment would be free to drift from the live one.
 *
 * @param {Queue} q
 * @returns {Attempt[]}
 */
export function transferableAttempts(q) {
  const held = heldBeads(q);
  const facts = laneHoldFacts(q);
  /** @type {Set<string>} */
  const stopped = new Set();
  /** @type {Attempt[]} */
  const candidates = [];
  for (const attempt of Object.values(q.attempts)) {
    if (
      (attempt.continuity && attempt.hub_phase !== 'closed') ||
      held.has(attempt.bead_id) ||
      stopped.has(attempt.bead_id) ||
      q.attempt_failure_resumes?.[attempt.bead_id]?.reservation
    ) {
      continue;
    }
    if (!isTransferableRecord(attempt, facts)) {
      stopped.add(attempt.bead_id);
      continue;
    }
    candidates.push(attempt);
  }
  return candidates;
}

/**
 * The terminal timeline event that has to be durable BEFORE an attempt may
 * leave the queue (§5).
 *
 * `discarded` and `superseded` are reported as `session_ended` rather than
 * `user_action`/`attempt_retry`: this event answers "how did this attempt end",
 * and the presence check that keeps the transfer from double-recording an
 * ending has to be able to recognize it unambiguously. A `user_action` line can
 * be any click.
 *
 * A failed attempt's line says its cause in dictionary words and carries the
 * raw code and the failure incident as fields (UI-lx9o §4.3): the landing's
 * incident when one was recorded, else the attempt itself.
 *
 * @param {Attempt} attempt
 * @returns {{ kind: string, summary: string, code?: string, incident?: string }}
 */
function terminalEventFor(attempt) {
  if (attempt.status === 'failed') {
    const cause =
      typeof attempt.cause === 'string' && attempt.cause.length > 0
        ? attempt.cause
        : null;
    const landing = /** @type {any} */ (attempt.quickfix_landing);
    const incident =
      typeof landing?.incident === 'string' && landing.incident.length > 0
        ? landing.incident
        : typeof landing?.deploy_operation_id === 'string' &&
            landing.deploy_operation_id.length > 0
          ? landing.deploy_operation_id
          : attempt.attempt_id;
    return {
      kind: 'attempt_failed',
      summary: `세션 실패 — ${
        cause === null &&
        !(
          typeof attempt.cause_detail?.summary === 'string' &&
          attempt.cause_detail.summary.trim().length > 0
        )
          ? '원인 미상'
          : failedEventWords({
              cause,
              summary:
                typeof attempt.cause_detail?.summary === 'string'
                  ? attempt.cause_detail.summary
                  : null
            })
      }`,
      ...(cause === null ? {} : { code: cause }),
      incident
    };
  }
  if (attempt.status === 'discarded') {
    return { kind: 'session_ended', summary: '세션 종료 — 폐기됨' };
  }
  if (attempt.status === 'superseded') {
    return { kind: 'session_ended', summary: '세션 종료 — 재시도로 대체됨' };
  }
  return { kind: 'session_ended', summary: '세션 종료 — 완료' };
}

/**
 * Only a validated UI preview opts into changing the strategy in a placement
 * transaction. Other queue writes preserve the value from the cloned queue.
 *
 * @param {Queue} queue
 * @param {PlacementStrategy|undefined} strategy
 * @param {boolean} preview
 */
function applyPreviewStrategy(queue, strategy, preview) {
  if (strategy === undefined) {
    return true;
  }
  if (!preview || !isPlacementStrategy(strategy)) {
    return false;
  }
  queue.placement_strategy = strategy;
  return true;
}

/**
 * Project only queue-owned placement premises, preserving meaningful row order.
 *
 * @param {Queue} queue
 * @returns {string}
 */
export function placementFingerprint(queue) {
  return JSON.stringify({
    queue: queue.queue.map((entry) => ({
      bead_id: entry.bead_id,
      added_at: entry.added_at,
      serial_lane_id: entry.serial_lane_id,
      external: entry.external
    })),
    placement_strategy: queue.placement_strategy,
    serial_lane_count: queue.serial_lane_count,
    serial_lanes: queue.serial_lanes.map((lane) => ({
      id: lane.id,
      entries: lane.entries.map((entry) => ({
        bead_id: entry.bead_id,
        added_at: entry.added_at
      }))
    })),
    done: queue.done.map((entry) => ({
      bead_id: entry.bead_id,
      added_at: entry.added_at
    })),
    pr_wait: queue.pr_wait.map((entry) => ({
      bead_id: entry.bead_id,
      serial_lane_id: entry.serial_lane_id
    })),
    merge_shelved: Object.keys(queue.merge_shelved).sort(),
    merge_queue: queue.merge_queue.map((entry) => entry.bead_id),
    attempts: Object.values(queue.attempts).map((attempt) => ({
      attempt_id: attempt.attempt_id,
      bead_id: attempt.bead_id,
      kind: attempt.kind,
      status: attempt.status,
      serial_lane_id: attempt.serial_lane_id,
      resumed_from: attempt.resumed_from,
      completion_root_id: attempt.completion_root_id,
      started_at: attempt.started_at,
      finished_at: attempt.finished_at,
      session_id: attempt.session_id,
      bead_session_ref: attempt.bead_session_ref,
      external_conflict: attempt.external_conflict,
      withdrawn: Boolean(attempt.withdrawn),
      dismissed_at: typeof attempt.dismissed_at === 'number'
    })),
    discard_operations: Object.values(queue.discard_operations)
      .filter(discardOperationActive)
      .map((operation) =>
        JSON.stringify([operation.bead_id, operation.attempt_id])
      )
      .sort(),
    interactive_sessions: Object.values(queue.interactive_sessions)
      .map((record) => JSON.stringify([record.bead_id, record.session_id]))
      .sort()
  });
}

/**
 * Create a Worker queue store. A single instance is shared server-wide so all
 * connections (and thus all clients dragging concurrently) observe one coherent
 * in-memory revision, making the CAS authoritative in-process.
 *
 * `timeline` is the workspace's bead timeline (record-timeline-retention §5).
 * It is OPTIONAL, and a store without one never transfers a record out of
 * `queue.json`: the ordering guarantee is "the terminal event is durable
 * first", so with no writer there is nothing that could make it true. Because
 * one store serves every workspace while a timeline belongs to exactly one,
 * production registers per workspace through {@link useTimeline}; this option
 * is the single-workspace shorthand.
 *
 * `providerHolds` is the server-global provider-hold source (UI-3v1h §5.1).
 * The runtime builds one and hands it here, so every workspace this store
 * serves reads the same holds; a store built without one owns its own.
 *
 * @param {{ now?: () => number, recordDeployment?:typeof import("./deployment-history.js").recordDeployment, randomUUID?: () => string, filePathFor?: (workspace: string) => string, fs?: typeof import('node:fs'), delegationStore?: ReturnType<typeof import('./delegation-store.js').createDelegationStore>, timeline?: ReturnType<typeof import('./bead-timeline.js').createBeadTimeline>, providerHolds?: ReturnType<typeof createProviderHoldStore>, humanWaitBlocked?: (workspace: string, bead_id: string) => boolean }} [options]
 */
export function createQueueStore(options = {}) {
  // Keep launch leases beside the synchronous queue mutation. No reservation
  // survives process exit; durable attempts take over at scheduler handoff.
  /** @typedef {{bead_id:string,lineage_id:string,serial_lane_id:string|null}} Launch */
  /** @type {Map<string,Map<string,Launch>>} */
  const launches = new Map();
  /** @param {string} workspace */
  function laneLaunches(workspace) {
    const key = keyFor(workspace);
    let active = launches.get(key);
    if (!active) {
      active = new Map();
      launches.set(key, active);
    }
    return active;
  }
  const now = options.now || (() => Date.now());
  const humanWaitBlocked = options.humanWaitBlocked || (() => false);
  /**
   * Launch leases and human waits can change without a queue revision.
   *
   * @param {string} workspace
   * @param {string} root
   * @param {string} [duplicate]
   */
  function followupBlocked(workspace, root, duplicate) {
    const ids = duplicate ? [root, duplicate] : [root];
    return (
      ids.some((id) => humanWaitBlocked(workspace, id)) ||
      [...laneLaunches(workspace).values()].some(
        (launch) =>
          ids.includes(launch.bead_id) || ids.includes(launch.lineage_id)
      )
    );
  }
  /**
   * Whether no run of the Bead may start: a person holds it, or a closed
   * attempt may still have a process in its work folder (worker-force-api §2).
   *
   * @param {string} workspace
   * @param {string} bead_id
   * @returns {boolean}
   */
  function launchBlocked(workspace, bead_id) {
    return (
      humanWaitBlocked(workspace, bead_id) ||
      Object.hasOwn(ensureLoaded(workspace).process_unconfirmed, bead_id)
    );
  }
  const randomUUID = options.randomUUID || (() => nodeCrypto.randomUUID());
  const filePathFor = options.filePathFor || queueFilePath;
  const fs = options.fs || nodeFs;
  const provider_holds =
    options.providerHolds || createProviderHoldStore({ fs, now });
  /**
   * The process-wide live subagent tally (UI-2mpn §5.2), when one is wired. A
   * Claude subagent has no receipt file to scan, so terminal settlement is the
   * only moment its sessions and receipts can become durable.
   *
   * @type {ReturnType<typeof import('./delegation-store.js').createDelegationStore>|null}
   */
  const delegation_store = options.delegationStore || null;

  /**
   * The fallback bead timeline for every workspace this store was not given a
   * per-workspace one for. Null in production (the runtime builds one store for
   * all workspaces, so a shared instance would write one workspace's history
   * into another's directory); set only by a single-workspace caller.
   *
   * @type {ReturnType<typeof import('./bead-timeline.js').createBeadTimeline>|null}
   */
  const default_timeline = options.timeline || null;
  /**
   * Per-workspace timelines registered by that workspace's attachment.
   *
   * @typedef {{bead_id:string, attempt_id?:string, settled?:boolean}} DoneTransition
   * @typedef {ReturnType<typeof import('./bead-timeline.js').createBeadTimeline> & {onQueueChange?:(previous:Queue, current:Queue, attempts:Attempt[], done?:DoneTransition)=>void, appendRepository?:(fact:{source_event_id:string, operation:string, kind:'force_request', force:import('./bead-timeline.js').TimelineForce})=>{ok:boolean}}} WorkspaceTimeline
   */
  /** @type {Map<string, WorkspaceTimeline>} */
  const timelines = new Map();
  /** @type {Map<string, (attempt: Attempt) => Promise<void>>} */
  const attempt_settlement_observers = new Map();

  /**
   * Provenance fields for a row the automatic enroller queues. An automatic
   * authority exists so the driver can tell enrolment provenance apart from a
   * manual click — a row whose head or base the enroller could not read gets
   * no authority at all and behaves like a legacy entry.
   *
   * @param {unknown} head_sha
   * @param {unknown} target_base
   * @returns {{ authority: MergeAuthority }|{}}
   */
  function automaticAuthorityFields(head_sha, target_base) {
    if (
      typeof head_sha !== 'string' ||
      !SHA40_RE.test(head_sha) ||
      typeof target_base !== 'string' ||
      target_base.length === 0
    ) {
      return {};
    }
    return {
      authority: {
        id: randomUUID(),
        source: 'automatic',
        granted_at: now(),
        requested_head_sha: head_sha.toLowerCase(),
        target_base
      }
    };
  }

  /**
   * @param {string} bead_id
   * @param {string} head_sha
   * @param {string|undefined} target_base
   * @returns {MergeQueueEntry}
   */
  function automaticMergeEntry(bead_id, head_sha, target_base) {
    return {
      bead_id,
      resolution_rounds: 0,
      rebase_rounds: 0,
      resolution: null,
      ...automaticAuthorityFields(head_sha, target_base)
    };
  }

  /** @type {Map<string, Queue>} */
  const cache = new Map();
  // Profile writes include clearing an already-null identity before a kv write.
  // Comparing just the values would miss that reservation.
  /** @type {Map<string, Record<string, number>>} */
  const profile_revisions = new Map();
  /** @type {WeakMap<Queue, { holds_key: string, queue: Queue }>} */
  const exports = new WeakMap();
  /** @type {Map<string, Map<number, string>>} */
  const placement_fingerprints = new Map();
  const action_history = createActionHistory();

  /** @param {string} workspace
   * @param {number} revision
   * @param {string[]} keys */
  function actionRevisionMatches(workspace, revision, keys) {
    const current = ensureLoaded(workspace);
    return (
      revision === current.revision ||
      (revision < current.revision &&
        action_history.matches(keyFor(workspace), revision, keys))
    );
  }

  /**
   * Remember only the latest 1024 revisions, including gaps on projection failure.
   *
   * @param {string} workspace
   * @param {Queue} queue
   */
  function rememberPlacementFingerprint(workspace, queue) {
    const key = keyFor(workspace);
    action_history.observe(key, queue);
    /** @type {Map<number, string>} */
    const history = placement_fingerprints.get(key) || new Map();
    placement_fingerprints.set(key, history);
    try {
      history.set(queue.revision, placementFingerprint(queue));
    } catch {
      // A failed projection leaves this revision eligible only for exact CAS.
    }
    for (const revision of history.keys()) {
      if (revision <= queue.revision - 1024) {
        history.delete(revision);
      }
    }
  }

  /**
   * Accept a remembered revision only when its placement premise still holds.
   *
   * @param {string} workspace
   * @param {number} expected_revision
   * @returns {boolean}
   */
  function placementRevisionMatches(workspace, expected_revision) {
    const current = ensureLoaded(workspace);
    if (
      !Number.isInteger(expected_revision) ||
      expected_revision > current.revision
    ) {
      return false;
    }
    if (expected_revision === current.revision) {
      return true;
    }
    const history = placement_fingerprints.get(keyFor(workspace));
    const expected = history?.get(expected_revision);
    return (
      expected !== undefined && expected === history?.get(current.revision)
    );
  }

  /**
   * Repair-lane sagas this process's cold load withheld, per workspace
   * (UI-8w4t §2). In memory only, and emptied one root at a time by
   * {@link retireRepairLane}.
   *
   * @type {Map<string, RepairLaneRetirement[]>}
   */
  const repair_lane_retirements = new Map();
  /**
   * Retired-lane attempts this process's cold load terminalized, per workspace
   * (UI-d7fy §3.8). In memory only: the durable half already happened in
   * normalization, so this is just the list of processes the caller still owes
   * a stop.
   *
   * @type {Map<string, RetiredKindAttempt[]>}
   */
  const retired_kind_attempts = new Map();
  /**
   * Workspaces whose cold load could not read their queue file (anything but
   * a missing file). Their cached queue started empty, so for the rest of
   * this process it cannot say what ran before; a strict snapshot refuses
   * them.
   *
   * @type {Set<string>}
   */
  const load_failures = new Set();
  /**
   * Cross-lane ids this process's cold load disarmed, per workspace (UI-jaua
   * §5.1). Process-lifetime only — it is deliberately NOT part of the cached
   * queue, so no mutation can flush it to disk.
   *
   * @type {Map<string, Set<string>>}
   */

  /**
   * @param {string} workspace
   * @returns {string}
   */
  function keyFor(workspace) {
    return path.resolve(String(workspace || ''));
  }

  /**
   * Cold-load a workspace queue from disk (once per process), forcing
   * `auto_advance = false` for restart safety. Subsequent calls return the
   * cached in-memory queue.
   *
   * @param {string} workspace
   * @returns {Queue}
   */
  function ensureLoaded(workspace) {
    const key = keyFor(workspace);
    const cached = cache.get(key);
    if (cached) {
      return cached;
    }
    let q = emptyQueue();
    /** @type {RepairLaneRetirement[]} */
    let retirements = [];
    /** @type {RetiredKindAttempt[]} */
    let retired_kinds = [];
    try {
      const raw = fs.readFileSync(filePathFor(workspace), 'utf8');
      const parsed = JSON.parse(raw);
      retirements = planRepairLaneRetirements(parsed);
      retired_kinds = planRetiredKindAttempts(parsed);
      q = normalizeQueue(parsed);
      if (isRecord(parsed) && parsed.auto_advance === true) {
        q.auto_advance_restart_pending = true;
      }
      correctHubRetryHistory(workspace, q);
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.startsWith('post_merge_job_repair_malformed:')
      ) {
        throw error;
      }
      if (/** @type {NodeJS.ErrnoException} */ (error)?.code !== 'ENOENT') {
        load_failures.add(key);
      }
      q = emptyQueue();
      retirements = [];
      retired_kinds = [];
    }
    repair_lane_retirements.set(key, retirements);
    retired_kind_attempts.set(key, retired_kinds);
    // Stay OFF until this workspace finishes recovery.
    q.auto_advance = false;
    cache.set(key, deepFreeze(q));
    // A cold load cannot vouch for any earlier revision.
    profile_revisions.set(key, {
      applied_exec_preset: q.revision,
      applied_quick_fix_preset: q.revision
    });
    rememberPlacementFingerprint(workspace, q);
    return q;
  }

  /**
   * The hold set one workspace actually sees (UI-3v1h §5.3): the global
   * targets with that workspace's memberships bound onto them, plus its own
   * account-unresolved targets.
   *
   * @param {Queue} q
   * @returns {Record<string, ProviderHold>}
   */
  function effectiveHoldsOf(q) {
    return /** @type {Record<string, ProviderHold>} */ (
      effectiveProviderHolds(
        provider_holds.holds(),
        q.provider_hold,
        q.provider_hold_members
      )
    );
  }

  /**
   * Whether this attempt waits on a hold that still stands: a membership whose
   * global target exists, or one of the workspace's own unresolved targets.
   * The one "still held" predicate the stale-receipt rule and the refused
   * resume re-arm share (§5.4).
   *
   * @param {Queue} q
   * @param {string} attempt_id
   * @returns {boolean}
   */
  function attemptHeld(q, attempt_id) {
    const member = q.provider_hold_members[attempt_id];
    if (member && provider_holds.has(member.target_id)) {
      return true;
    }
    return Object.values(q.provider_hold).some((hold) =>
      hold.targets.some((target) => target.attempt_ids.includes(attempt_id))
    );
  }

  /**
   * Whether a standing hold still owns this attempt's recovery, so the
   * refused-resume re-arm must leave it to the prober: a hold binds the
   * attempt itself, or one blocks its whole runner (a runner-scoped outage,
   * or this workspace's own unresolved target). Another account's limit —
   * possibly observed by another workspace (UI-3v1h §5.1) — is not one.
   *
   * @param {Queue} q
   * @param {Attempt} attempt
   * @returns {boolean}
   */
  function holdOwnsRecovery(q, attempt) {
    if (attemptHeld(q, attempt.attempt_id)) {
      return true;
    }
    const hold =
      typeof attempt.runner === 'string'
        ? effectiveHoldsOf(q)[attempt.runner]
        : undefined;
    return Boolean(
      hold?.targets.some((target) => providerTargetScope(target) !== 'account')
    );
  }

  /**
   * Every account a standing hold names, global or this workspace's own —
   * the set a switch candidate must avoid (§5.3).
   *
   * @param {Queue} q
   * @returns {Set<string>}
   */
  function heldAccountsOf(q) {
    const accounts = provider_holds.heldAccounts();
    for (const hold of Object.values(q.provider_hold)) {
      for (const target of hold.targets) {
        if (typeof target.account === 'string') {
          accounts.add(target.account);
        }
      }
    }
    return accounts;
  }

  /**
   * The policy a decision for `runner` follows inside a mutation: the
   * workspace's own stored one, normalized — no server-global setting
   * overrides it (UI-32oq §4.1). Stored values are never rewritten here.
   *
   * @param {Queue} next
   * @param {string} runner
   * @returns {ProviderLimitPolicy}
   */
  function limitPolicyOf(next, runner) {
    return normalizeProviderLimitPolicyEntry(
      runner === 'claude' || runner === 'codex' || runner === 'agy'
        ? next.provider_limit_policy?.[runner]
        : null,
      runner
    );
  }

  /**
   * Decide one usage-limit entry's automatic switch from the workspace policy.
   * The candidate was chosen OUTSIDE the mutation against an async catalog
   * read, so the allowed set is re-read here: a user who unchecked that
   * account meanwhile must not be switched onto (2026-09-09 spec §3.2 row 3).
   *
   * @param {Queue} next
   * @param {string} runner
   * @param {string|null} candidate_account
   * @returns {'disabled'|'unconfigured'|'none'|'switch'}
   */
  function switchDecision(next, runner, candidate_account) {
    const policy = limitPolicyOf(next, runner);
    if (policy.mode !== 'switch') {
      return 'disabled';
    }
    if (policy.accounts.length === 0) {
      return 'unconfigured';
    }
    if (
      !candidate_account ||
      !policy.accounts.includes(candidate_account) ||
      heldAccountsOf(next).has(candidate_account)
    ) {
      return 'none';
    }
    return 'switch';
  }

  /**
   * Whether one attempt is a still-paused usage-limit leaf its hold may move
   * on (the `switchHeldProviderAttempts` rule, UI-np4t §4.1): paused on an
   * account limit hold, neither withdrawn nor dismissed, no resumed
   * child, no discard running, and no receipt pending unless `receipt_ok`
   * says the caller's own receipt is the one.
   *
   * @param {Queue} next
   * @param {string} attempt_id
   * @param {boolean} [receipt_ok]
   * @returns {boolean}
   */
  function heldLimitLeaf(next, attempt_id, receipt_ok = false) {
    const attempt = next.attempts[attempt_id];
    return Boolean(
      attempt &&
      attempt.status === 'paused' &&
      isProviderUsageLimitCause(attempt.cause) &&
      !attempt.withdrawn &&
      typeof attempt.dismissed_at !== 'number' &&
      (receipt_ok ||
        !next.auto_resume_pending.some(
          (entry) => entry.attempt_id === attempt_id
        )) &&
      !Object.values(next.attempts).some(
        (candidate) => candidate.resumed_from === attempt_id
      ) &&
      !Object.values(next.discard_operations).some(
        (operation) =>
          operation.attempt_id === attempt_id &&
          discardOperationActive(operation)
      )
    );
  }

  /**
   * The limit kind a matching, resumable leaf membership was held on.
   * Legacy members inherit the target's observation.
   *
   * @param {Queue} next
   * @param {string} attempt_id
   * @param {import('./provider-holds.js').GlobalProviderTarget} target
   * @returns {string|null}
   */
  function crossCandidateLimitKind(next, attempt_id, target) {
    const member = next.provider_hold_members[attempt_id];
    const attempt = next.attempts[attempt_id];
    if (
      member?.cross_runner !== true ||
      (member.runner !== 'codex' && member.runner !== 'claude') ||
      member.target_id !== target.target_id ||
      !(heldLimitLeaf(next, attempt_id) || activeLeafLimitQuestion(attempt))
    ) {
      return null;
    }
    return member.limit_kind ?? target.limit_kind ?? 'account';
  }

  /**
   * @param {Queue} q
   * @param {Attempt} attempt
   * @param {import('./provider-holds.js').GlobalProviderTarget} target
   * @param {ClaudeReview} review
   */
  function claudeReviewHeld(q, attempt, target, review) {
    return (
      q.auto_advance &&
      q.provider_hold_members[attempt.attempt_id]?.account === target.account &&
      attempt.status === 'paused' &&
      attempt.cause === 'provider_outage:usage_limit' &&
      !attempt.control &&
      !attempt.awaiting_user_present &&
      !attempt.leaf_limit_question &&
      !review.candidate &&
      attempt.continuation_choice !== 'prior_attempt' &&
      attempt.session_id === review.session_id &&
      attempt.base_oid === review.base &&
      attempt.stop_head_oid === review.head &&
      target.kind === 'usage_limit' &&
      target.detail === 'usage_limit' &&
      target.model === review.model &&
      !providerAutoResumeCapped(q.attempts, attempt) &&
      isDeepStrictEqual(attempt.cause_detail?.claude_review, review)
    );
  }

  /** @param {Attempt|undefined} attempt */
  function activeLeafLimitQuestion(attempt) {
    return attempt?.status === 'running' &&
      !attempt.withdrawn &&
      typeof attempt.dismissed_at !== 'number'
      ? attempt.leaf_limit_question
      : null;
  }

  /**
   * Whether this workspace waits out a usage limit on `runner` (policy
   * `wait`, UI-np4t §4.1).
   *
   * @param {Queue} next
   * @param {string} runner
   * @returns {boolean}
   */
  function waitPolicyOf(next, runner) {
    return (
      (runner === 'claude' || runner === 'codex') &&
      limitPolicyOf(next, runner).mode === 'wait'
    );
  }

  /**
   * Whether one membership is a wait-follow member by everything the
   * workspace itself records (UI-np4t §4.1): the policy waits, the membership
   * names its account, and the attempt is a held usage-limit leaf. The bound
   * target's kind lives in the global store and is the caller's to read.
   *
   * @param {Queue} next
   * @param {string} attempt_id
   * @param {import('./provider-holds.js').ProviderHoldMember} member
   * @returns {boolean}
   */
  function waitMemberOf(next, attempt_id, member) {
    // A cross-runner member waits on its leaf's account, not on the account a
    // fresh dispatch of its own runner would use (UI-gggh §3.3).
    return (
      member.cross_runner !== true &&
      waitPolicyOf(next, member.runner) &&
      typeof member.account === 'string' &&
      heldLimitLeaf(next, attempt_id)
    );
  }

  /**
   * The pending receipt a consume-time wait judgment addresses: same attempt
   * and generation, still carrying a wait marker. -1 when it moved.
   *
   * @param {Queue} next
   * @param {{ attempt_id: string, generation: number }} input
   * @returns {number}
   */
  function waitReceiptIndex(next, input) {
    return next.auto_resume_pending.findIndex(
      (entry) =>
        entry.attempt_id === input.attempt_id &&
        entry.generation === input.generation &&
        (entry.origin === 'wait_follow' || entry.origin === 'wait_release')
    );
  }

  /**
   * Whether a membership or target still records a planned switch
   * (`switch_ready_at`/`switch_ready_account`).
   *
   * @param {{ switch_ready_at?: number|null, switch_ready_account?: string|null }} entry
   * @returns {boolean}
   */
  function switchReadyRecorded(entry) {
    return (
      (entry.switch_ready_at ?? null) !== null ||
      (entry.switch_ready_account ?? null) !== null
    );
  }

  /**
   * Set the workspace's switch state for one global target on every
   * membership bound to it. The state is the workspace's verdict on the
   * target, as it was when it lived on the per-repository target itself.
   * A cross-runner member keeps none (UI-gggh §3.3).
   *
   * @param {Queue} next
   * @param {string} target_id
   * @param {'none'|'unconfigured'|'disabled'|null} auto_switch
   * @returns {boolean} Whether any membership changed.
   */
  function bindMemberSwitch(next, target_id, auto_switch) {
    let changed = false;
    for (const member of Object.values(next.provider_hold_members)) {
      if (member.target_id !== target_id || member.cross_runner === true) {
        continue;
      }
      if (
        member.auto_switch !== auto_switch ||
        (auto_switch !== 'none' && switchReadyRecorded(member))
      ) {
        changed = true;
      }
      member.auto_switch = auto_switch;
      if (auto_switch !== 'none') {
        member.switch_ready_at = null;
        member.switch_ready_account = null;
      }
    }
    return changed;
  }

  /**
   * The switch verdict a hold recorded at entry is the policy's verdict, so a
   * held attempt follows the policy in effect while it waits: re-bind this
   * runner's hold members and local targets to `switchDecision` now, clearing
   * `switch_ready_*` unless the verdict is `none`. A null verdict is no
   * usage-limit decision (an outage, or a target whose switched members
   * already left) and stays null. Shared by the repo policy write and the
   * start-up re-binding the UI-32oq migration leaves pending.
   *
   * @param {Queue} next
   * @param {string} runner
   * @returns {boolean} Whether any member or target changed.
   */
  function rebindSwitchVerdicts(next, runner) {
    if (runner !== 'claude' && runner !== 'codex') {
      return false;
    }
    const verdict = /** @type {'disabled'|'unconfigured'|'none'} */ (
      switchDecision(next, runner, null)
    );
    let changed = false;
    const target_ids = new Set(
      Object.values(next.provider_hold_members)
        .filter(
          (member) => member.runner === runner && member.auto_switch !== null
        )
        .map((member) => member.target_id)
    );
    for (const target_id of target_ids) {
      if (bindMemberSwitch(next, target_id, verdict)) {
        changed = true;
      }
    }
    for (const target of next.provider_hold[runner]?.targets ?? []) {
      if (target.kind === 'usage_limit' && target.auto_switch) {
        if (
          target.auto_switch !== verdict ||
          (verdict !== 'none' && switchReadyRecorded(target))
        ) {
          changed = true;
        }
        target.auto_switch = verdict;
        if (verdict !== 'none') {
          target.switch_ready_at = null;
          target.switch_ready_account = null;
        }
      }
    }
    return changed;
  }

  /**
   * Share a frozen queue with consumers. `provider_hold` leaves as
   * the workspace's effective hold (UI-3v1h §5.5), so the gate, the wait
   * judge, and every screen read one projection; the raw field stays on disk.
   *
   * @param {string} workspace
   * @param {Queue} q
   * @returns {Queue}
   */
  function exportQueue(workspace, q) {
    const holds = effectiveHoldsOf(q);
    const holds_key = JSON.stringify(holds);
    const prior = exports.get(q);
    if (prior && prior.holds_key === holds_key) {
      return prior.queue;
    }
    const out = { ...q, provider_hold: deepFreeze(holds) };
    Object.defineProperty(out, 'placement_batches', { enumerable: false });
    Object.defineProperty(out, 'session_handoffs', { enumerable: false });
    for (const attempt of Object.values(q.attempts)) {
      if (!attempt.role_evidence && !attempt.session_handoff) {
        continue;
      }
      if (out.attempts === q.attempts) {
        out.attempts = { ...q.attempts };
      }
      const copy = { ...attempt };
      delete copy.role_evidence;
      if (copy.session_handoff) {
        Object.defineProperty(copy, 'session_handoff', { enumerable: false });
      }
      out.attempts[attempt.attempt_id] = Object.freeze(copy);
    }
    if (q.auto_advance_restart_pending === true) {
      Object.defineProperty(out, 'auto_advance_restart_pending', {
        enumerable: false
      });
    }
    if (canRestoreAutoAdvance(q)) {
      out.auto_advance_pause_reason = 'restart';
    }
    // The repair journal carries launch and log context only the server reads.
    Object.defineProperty(out, 'verify_repairs', { enumerable: false });
    Object.defineProperty(out, 'attempt_failure_resumes', {
      enumerable: false
    });
    Object.defineProperty(out, 'codex_limit_requests', { enumerable: false });
    // The force API's own records. The screens read a projection of them.
    for (const field of [
      'force_requests',
      'force_patches',
      'process_unconfirmed',
      'dropped_prs',
      'review_waivers',
      'unconfirmed_acceptances'
    ]) {
      Object.defineProperty(out, field, { enumerable: false });
    }
    for (const { reservation } of Object.values(q.attempt_failure_resumes)) {
      const failed = reservation && q.attempts[reservation.failed_attempt_id];
      if (failed && failed.status === 'failed') {
        if (out.attempts === q.attempts) {
          out.attempts = { ...q.attempts };
        }
        out.attempts[failed.attempt_id] = Object.freeze({
          ...out.attempts[failed.attempt_id],
          attempt_failure_resume_pending: /** @type {const} */ (true)
        });
      }
    }
    Object.freeze(out.attempts);
    Object.freeze(out);
    exports.set(q, { holds_key, queue: out });
    return out;
  }

  /**
   * Atomically persist a queue for a workspace (temp file + rename).
   *
   * @param {string} workspace
   * @param {Queue} q
   */
  function persist(workspace, q) {
    const file = filePathFor(workspace);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    const serialized = JSON.stringify(serializable(workspace, q), null, 2);
    fs.writeFileSync(tmp, serialized);
    try {
      fs.renameSync(tmp, file);
    } catch (error) {
      // An interrupted rename can report failure after installing the file.
      if (q.placement_batches) {
        try {
          if (fs.readFileSync(file, 'utf8') === serialized) {
            return;
          }
        } catch {
          // The first write may have no previous file. Keep the rename error.
        }
      }
      throw error;
    }
  }

  /**
   * The payload {@link persist} writes: the queue, plus every still-withheld
   * repair-lane record exactly as it was read (UI-8w4t §2).
   *
   * The §2 order says the session dies BEFORE the keys that name it are
   * dropped. The withheld records are absent from the in-memory snapshot, so
   * any unrelated write between cold load and retirement would drop them from
   * DISK first and break that order. Merging here — at serialization only —
   * keeps the snapshot clean while the file keeps naming the live session.
   *
   * Merged ONLY when the root has no record in `q` yet: {@link retireRepairLane}
   * writes the terminal record and empties its pending entry AFTERWARDS, so an
   * unconditional merge would overwrite the retirement with the very record it
   * just retired and replan it forever. A root the queue has re-created (a
   * human re-clicked [머지]) is likewise the newer truth.
   *
   * @param {string} workspace
   * @param {Queue} q
   * @returns {unknown}
   */
  function serializable(workspace, q) {
    const pending = repair_lane_retirements.get(keyFor(workspace)) || [];
    if (pending.length === 0) {
      return q;
    }
    /** @type {Record<string, unknown>} */
    const intents = { ...q.completion_intents };
    let merged = false;
    for (const plan of pending) {
      if (
        plan.raw_intent === undefined ||
        Object.hasOwn(intents, plan.root_bead_id)
      ) {
        continue;
      }
      intents[plan.root_bead_id] = plan.raw_intent;
      merged = true;
    }
    return merged ? { ...q, completion_intents: intents } : q;
  }

  /**
   * The bead timeline that owns this workspace's history, or null when none was
   * registered — in which case nothing is ever transferred (§5 ordering).
   *
   * @param {string} workspace
   */
  function timelineFor(workspace) {
    return timelines.get(keyFor(workspace)) || default_timeline;
  }

  /**
   * Append ONE event to a bead's permanent history through the workspace's
   * registered writer (record-timeline-retention §5).
   *
   * The result is dropped on purpose: {@link transferProcessedAttempts} is the
   * single caller §5 makes depend on a durable append, and it asks for its own.
   * Everywhere else a lost history line must cost history and never a queue
   * decision. A workspace with no writer, or an event with no bead, records
   * nothing.
   *
   * @param {string} workspace
   * @param {import('./bead-timeline.js').TimelineAppendInput} input
   */
  function appendTimeline(workspace, input) {
    const timeline = timelineFor(workspace);
    if (!timeline || String(input.bead_id ?? '').length === 0) {
      return;
    }
    timeline.append(input);
  }

  /**
   * The directory holding one bead's transferred attempt records. Derived from
   * the record path so the `beads/<bead>/attempts/` layout is stated once, in
   * `state-paths.js` (§4).
   *
   * @param {string} workspace
   * @param {string} bead_id
   * @returns {string}
   */
  function attemptRecordDir(workspace, bead_id) {
    return path.dirname(attemptRecordPath(workspace, bead_id, 'probe'));
  }

  /**
   * Make sure this attempt's terminal event is on the bead timeline, durably
   * (§5). Returns false when it is not — the caller then leaves the attempt in
   * the queue and the next pass tries again, so a lost append costs a delay
   * rather than the bead's history.
   *
   * The timeline is READ first, once per bead per pass: a producer may already
   * have recorded the ending, and re-recording it under this function's own
   * `event_id` would show a human the same ending twice. Nothing else here is
   * conditional on that read — a re-run after a failed record write appends the
   * same `event_id`, which the reader dedupes.
   *
   * @param {ReturnType<typeof import('./bead-timeline.js').createBeadTimeline>} timeline
   * @param {Attempt} attempt
   * @param {Map<string, Set<string>>} recorded_by_bead - Per-pass memo.
   * @returns {boolean}
   */
  function ensureTerminalTimelineEvent(timeline, attempt, recorded_by_bead) {
    let recorded = recorded_by_bead.get(attempt.bead_id);
    if (!recorded) {
      recorded = new Set(
        timeline
          .readTimeline(attempt.bead_id)
          .filter(
            (event) =>
              TERMINAL_TIMELINE_KINDS.has(event.kind) &&
              typeof event.attempt_id === 'string'
          )
          .map((event) => String(event.attempt_id))
      );
      recorded_by_bead.set(attempt.bead_id, recorded);
    }
    if (recorded.has(attempt.attempt_id)) {
      return true;
    }
    const terminal = terminalEventFor(attempt);
    const appended = timeline.append({
      bead_id: attempt.bead_id,
      attempt_id: attempt.attempt_id,
      kind: terminal.kind,
      summary: terminal.summary,
      ...(terminal.code ? { code: terminal.code } : {}),
      ...(terminal.incident ? { incident: terminal.incident } : {}),
      // One ending per attempt, so the id is fixed rather than sequenced: a
      // retry after a failed write re-appends the same line and the reader
      // keeps one.
      seq: 'terminal',
      ...(typeof attempt.finished_at === 'number' && attempt.finished_at > 0
        ? { at: attempt.finished_at }
        : {}),
      ...(typeof attempt.log_path === 'string' && attempt.log_path.length > 0
        ? { log_path: attempt.log_path }
        : {})
    });
    if (!appended.ok) {
      return false;
    }
    recorded.add(attempt.attempt_id);
    return true;
  }

  /**
   * Write one transferred attempt record with the same atomicity {@link persist}
   * uses — temp file, rename — plus a readback, because this write is what makes
   * it safe to drop the record from `queue.json`. A failure is logged and
   * reported, never thrown: the attempt simply stays in the queue.
   *
   * @param {string} workspace
   * @param {Attempt} attempt
   * @returns {boolean} Whether the record is readable on disk.
   */
  function writeAttemptRecord(workspace, attempt) {
    const file = attemptRecordPath(
      workspace,
      attempt.bead_id,
      attempt.attempt_id
    );
    try {
      if (
        (Object.hasOwn(attempt, 'system_prompt') ||
          Object.hasOwn(attempt, 'task_prompt')) &&
        !writeAttemptPrompts(workspace, attempt, { if_missing: true })
      ) {
        return false;
      }
      const record = { ...attempt };
      delete record.system_prompt;
      delete record.task_prompt;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(record, null, 2));
      fs.renameSync(tmp, file);
      const readback = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!isRecord(readback) || readback.attempt_id !== attempt.attempt_id) {
        throw new Error('readback did not return the record just written');
      }
      return true;
    } catch (err) {
      log('attempt record write failed for %s: %s', file, errorDetail(err));
      return false;
    }
  }

  /**
   * Move every processed-terminal attempt of a settled bead out of the queue
   * being written (§7), mutating `next` in place.
   *
   * Runs INSIDE the mutation that is about to persist, so the reduced queue and
   * the mutation reach disk in the same atomic write. A record whose event or
   * whose file could not be written is left in `next.attempts` and retried on
   * the next mutation — the queue keeps moving either way, which is the whole
   * point of reporting append failures instead of throwing them.
   *
   * @param {string} workspace
   * @param {Queue} next
   */
  function transferProcessedAttempts(workspace, next) {
    const timeline = timelineFor(workspace);
    if (!timeline) {
      return;
    }
    const candidates = transferableAttempts(next);
    if (candidates.length === 0) {
      return;
    }
    // A withheld repair-lane saga (UI-8w4t §2) still names its attempts in the
    // file `serializable` reconstructs, and its retirement is an ORDERED write
    // that has to find them. They leave with everything else once
    // {@link retireRepairLane} has emptied its plan.
    /** @type {Set<string>} */
    const withheld = new Set(
      (repair_lane_retirements.get(keyFor(workspace)) || []).flatMap(
        (plan) => plan.attempt_ids
      )
    );
    /** @type {Map<string, Set<string>>} */
    const recorded_by_bead = new Map();
    // A candidate that cannot go takes the rest of ITS bead with it for this
    // pass (§7). The candidates arrive in insertion order, so skipping only the
    // stuck record would transfer newer ones past it and break the suffix — the
    // exact shape that resurrects an older undismissed failure as the bead's
    // last attempt. Withholding and write failure are the same case here: both
    // mean this record is still in the queue when the pass ends.
    /** @type {Set<string>} */
    const stopped_beads = new Set();
    for (const attempt of candidates) {
      if (stopped_beads.has(attempt.bead_id)) {
        continue;
      }
      if (
        withheld.has(attempt.attempt_id) ||
        !ensureTerminalTimelineEvent(timeline, attempt, recorded_by_bead) ||
        !writeAttemptRecord(workspace, attempt)
      ) {
        stopped_beads.add(attempt.bead_id);
        continue;
      }
      delete next.attempts[attempt.attempt_id];
      // Only the membership leaves (UI-3v1h §5.4): a global target keeps
      // blocking its account for every workspace until the probe releases it.
      delete next.provider_hold_members[attempt.attempt_id];
      for (const [runner, hold] of Object.entries(next.provider_hold)) {
        for (const target of hold.targets) {
          target.attempt_ids = target.attempt_ids.filter(
            (id) => id !== attempt.attempt_id
          );
        }
        hold.targets = hold.targets.filter(
          (target) =>
            target.kind !== 'usage_limit' || target.attempt_ids.length > 0
        );
        if (hold.targets.length === 0) {
          delete next.provider_hold[runner];
        }
      }
    }
  }

  /**
   * Read one transferred record. A missing or unreadable file is null, never a
   * throw: the caller's question is "is there a record", and a corrupt file
   * answers it the same way an absent one does.
   *
   * @param {string} workspace
   * @param {string} bead_id
   * @param {string} attempt_id
   * @returns {Attempt|null}
   */
  function readTransferredAttempt(workspace, bead_id, attempt_id) {
    const file = attemptRecordPath(workspace, bead_id, attempt_id);
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (
        !isRecord(parsed) ||
        typeof parsed.attempt_id !== 'string' ||
        typeof parsed.bead_id !== 'string'
      ) {
        throw new Error('record is not an attempt');
      }
      return makeAttempt(
        /** @type {Partial<Attempt> & { attempt_id: string, bead_id: string }} */ (
          parsed
        )
      );
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err)?.code !== 'ENOENT') {
        log('attempt record read failed for %s: %s', file, errorDetail(err));
      }
      return null;
    }
  }

  /**
   * Every transferred record of one bead. A missing directory is an empty
   * result — a bead has none before its first transfer — and unreadable files
   * are skipped with a logged COUNT, the same fail-quiet posture the timeline
   * reader takes toward a torn line.
   *
   * @param {string} workspace
   * @param {string} bead_id
   * @param {boolean} [strict] - Placement must distinguish unreadable history from absence.
   * @returns {Attempt[]}
   */
  function readTransferredAttempts(workspace, bead_id, strict = false) {
    const dir = attemptRecordDir(workspace, bead_id);
    /** @type {string[]} */
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err)?.code !== 'ENOENT') {
        if (strict) {
          throw err;
        }
        log('attempt record listing failed for %s: %s', dir, errorDetail(err));
      }
      return [];
    }
    /** @type {Attempt[]} */
    const out = [];
    let skipped = 0;
    for (const name of names) {
      // `.tmp` is the half-written half of the atomic write above.
      if (!name.endsWith('.json')) {
        continue;
      }
      const record = readTransferredAttempt(
        workspace,
        bead_id,
        name.slice(0, -'.json'.length)
      );
      if (record && (!strict || record.bead_id === bead_id)) {
        out.push(record);
      } else {
        skipped += 1;
      }
    }
    if (skipped > 0) {
      if (strict) {
        throw new Error('Incomplete attempt history for ' + bead_id);
      }
      log('attempt records in %s: skipped %d unreadable file(s)', dir, skipped);
    }
    return out;
  }

  /**
   * Apply a CAS-guarded mutation. Builds the next state on a clone, persists it,
   * and only commits to the cache on a successful write — so a failed write
   * leaves both memory and disk at the prior revision (atomic op).
   *
   * @param {string} workspace
   * @param {number} expected_revision
   * @param {(next: Queue) => boolean} mutate - Returns false to reject.
   * @param {boolean} [placement] - Compare placement premises instead of exact revisions.
   * @param {boolean} [reserve] - A profile clear reserves the next write even when the value is null.
   * @returns {QueueOpResult}
   */
  function applyMutation(
    workspace,
    expected_revision,
    mutate,
    placement = false,
    reserve = false
  ) {
    const cur = ensureLoaded(workspace);
    if (
      placement
        ? !placementRevisionMatches(workspace, expected_revision)
        : expected_revision !== cur.revision
    ) {
      return { ok: false, conflict: true, queue: exportQueue(workspace, cur) };
    }
    const next = clone(cur);
    if (!mutate(next)) {
      return { ok: false, conflict: false, queue: exportQueue(workspace, cur) };
    }
    return persistMutation(workspace, cur, next, undefined, reserve);
  }

  /**
   * @param {string} workspace
   * @param {number} expected_revision
   * @param {(next: Queue) => boolean} mutate
   * @returns {QueueOpResult}
   */
  function applyPlacement(workspace, expected_revision, mutate) {
    return applyMutation(workspace, expected_revision, mutate, true);
  }

  /**
   * @param {string} workspace
   * @param {QueueOpResult} result
   * @param {Iterable<string>} fields
   */
  function recordProfileWrite(workspace, result, fields) {
    const revisions = profile_revisions.get(keyFor(workspace));
    if (result.ok && revisions) {
      for (const field of fields) {
        revisions[field] = result.queue.revision;
      }
    }
    return result;
  }

  /**
   * Apply a scheduler-owned mutation WITHOUT a revision CAS. Client drags use
   * the CAS-guarded ops above; the scheduler is the single in-process writer for
   * attempt lifecycle + lane transitions, so its mutations always apply against
   * the current in-memory revision (which it still bumps so subscribers refresh).
   *
   * @param {string} workspace
   * @param {(next: Queue) => boolean} mutate
   * @param {DoneTransition} [done]
   * @returns {QueueOpResult}
   */
  function applyUnconditional(workspace, mutate, done) {
    const cur = ensureLoaded(workspace);
    const next = clone(cur);
    if (!mutate(next)) {
      return { ok: false, conflict: false, queue: exportQueue(workspace, cur) };
    }
    return persistMutation(workspace, cur, next, done);
  }

  /**
   * Capture first settlements before history transfer can remove the attempt.
   * Notify only after the mutation is durable, outside its caller's stack.
   *
   * @param {string} workspace
   * @param {Queue} cur
   * @param {Queue} next
   * @param {DoneTransition} [done]
   * @param {boolean} [reserve]
   * @returns {QueueOpResult}
   */
  function persistMutation(workspace, cur, next, done, reserve = true) {
    // Replanning and bundled moves may recreate the seat. Only an already
    // linked record follows a move. A removed seat retires its link.
    for (const [id, record] of Object.entries(next.session_handoffs)) {
      if (record.steps.includes('placed')) {
        const seat = handoffSeat(next, id);
        if (seat) {
          seat.handoff = id;
        } else {
          delete next.session_handoffs[id];
        }
      }
    }
    // Every placement path writes through here: a Bead with a waiting seat was
    // placed again after its PR row was taken down, so the PR may show again.
    for (const id of Object.keys(next.dropped_prs)) {
      if (
        [next.queue, ...next.serial_lanes.map((serial) => serial.entries)].some(
          (entries) => entries.some((entry) => entry.bead_id === id)
        )
      ) {
        delete next.dropped_prs[id];
      }
    }
    const observe = attempt_settlement_observers.get(keyFor(workspace));
    const attempts = Object.values(next.attempts);
    const settled = attempts.filter(
      (attempt) =>
        isImplementationAttempt(attempt) &&
        typeof attempt.finished_at === 'number' &&
        cur.attempts[attempt.attempt_id]?.finished_at == null
    );
    const recording = settled.filter(
      (attempt) =>
        !attempt.role_evidence &&
        attempt.session_id &&
        ['codex', 'claude', 'agy'].includes(attempt.runner ?? '') &&
        Number.isFinite(attempt.started_at)
    );
    for (const attempt of recording) {
      attempt.role_evidence = roleEvidence({
        ...attempt,
        implementation: { reason: 'source_missing' }
      });
    }
    if (next.auto_advance === true) {
      delete next.auto_advance_restart_pending;
    }
    syncMergeRetryClocks(next, now());
    transferProcessedAttempts(workspace, next);
    pruneRequestOrigins(next);
    // Even an unchanged setting can retire processed attempts on this pass.
    if (!reserve && isDeepStrictEqual(cur, next)) {
      return { ok: true, conflict: false, queue: exportQueue(workspace, cur) };
    }
    next.revision = cur.revision + 1;
    reconcileBatchChanges(cur, next);
    persist(workspace, next);
    cache.set(keyFor(workspace), deepFreeze(next));
    rememberPlacementFingerprint(workspace, next);
    // The transfer can remove the ending attempt. Publish only after persist.
    try {
      timelines
        .get(keyFor(workspace))
        ?.onQueueChange?.(cur, next, attempts, done);
    } catch {
      log('worker history unavailable');
    }
    if (options.recordDeployment) {
      void options
        .recordDeployment(workspace, cur, next)
        .catch(() => log('deployment history unavailable'));
    }
    for (const attempt of recording) {
      void recordRoleEvidence(workspace, attempt).catch(() =>
        log('attempt role evidence unavailable')
      );
    }
    if (observe) {
      for (const attempt of settled) {
        Promise.resolve()
          .then(() => observe(attempt))
          .catch((err) => log('attempt settlement observer failed: %o', err));
      }
    }
    return { ok: true, conflict: false, queue: exportQueue(workspace, next) };
  }

  /**
   * The original write already settled the execution. Re-check its owner after
   * asynchronous observation, including when retention has transferred it.
   *
   * @param {string} workspace
   * @param {Attempt} attempt
   */
  async function recordRoleEvidence(workspace, attempt) {
    const { createCompareSources } =
      await import('./compare-direct-sessions.js');
    const { codexSessionsRootFor } = await import('./codex-children/reader.js');
    const { attempt_id, bead_id } = attempt;
    const attempts = [
      ...Object.values(ensureLoaded(workspace).attempts),
      ...readTransferredAttempts(workspace, bead_id).filter(
        (item) => !ensureLoaded(workspace).attempts[item.attempt_id]
      )
    ];
    const original = attempts.find((row) => row.attempt_id === attempt_id);
    if (!original) {
      return;
    }
    const implementation = await createCompareSources().implementation(
      original,
      { root_dir: workspace, attempts },
      codexSessionsRootFor(original)
    );
    if (!implementation || implementation.reason === 'source_missing') {
      return;
    }
    retainRoleEvidence(workspace, attempt, implementation);
  }

  /**
   * @param {string} workspace
   * @param {Record<string,any>} attempt
   * @param {Record<string,any>} implementation
   */
  function retainRoleEvidence(workspace, attempt, implementation) {
    const { attempt_id, bead_id } = attempt;
    const current = ensureLoaded(workspace).attempts[attempt_id];
    const row =
      current ?? readTransferredAttempt(workspace, bead_id, attempt_id);
    if (
      !row ||
      row.role_evidence?.version !== 1 ||
      row.bead_id !== bead_id ||
      row.started_at !== attempt.started_at ||
      row.finished_at !== attempt.finished_at ||
      executionKey(row) !== executionKey(attempt) ||
      row.role_evidence?.implementation?.executors?.length ||
      (row.role_evidence.implementation?.commands?.length &&
        !implementation.commands?.length)
    ) {
      return;
    }
    const evidence = roleEvidence({ ...row, implementation });
    if (isDeepStrictEqual(row.role_evidence, evidence)) {
      return;
    }
    if (current) {
      applyUnconditional(workspace, (next) => {
        next.attempts[attempt_id].role_evidence = evidence;
        return true;
      });
    } else if (
      !writeAttemptRecord(workspace, { ...row, role_evidence: evidence })
    ) {
      log('transferred role evidence unavailable');
    }
  }

  /**
   * Apply a retry event while preserving the budget carried by a resumed attempt.
   *
   * @param {Queue} next - the in-flight clone being mutated.
   * @param {import('./queue-hold.js').RetryEvent} event
   * @param {number} at
   * @returns {import('./queue-hold.js').RetryResult}
   */
  function applyRetryState(next, event, at) {
    if (event.kind === 'retry_scheduled') {
      const retry = next.attempts[event.attempt_id]?.retry;
      if (
        retry?.origin_attempt_id &&
        retry.origin_attempt_id === event.origin_attempt_id &&
        !next.lineages.some((lineage) => lineage.bead_id === event.bead_id)
      ) {
        // An ended timer is absent from the queue; its consumed budget remains
        // on the resumed attempt and must seed the same reducer lineage.
        next.lineages.push({
          bead_id: event.bead_id,
          origin_attempt_id: retry.origin_attempt_id,
          cause: retry.cause,
          attempts: retry.attempts,
          ...(retry.base_moved_count
            ? { base_moved_count: retry.base_moved_count }
            : {}),
          next_at: null
        });
      }
    }
    const outcome = reduceRetryState({ lineages: next.lineages }, event, at);
    next.lineages = outcome.state.lineages;
    return outcome;
  }

  /**
   * Fold the terminal receipt scan into the SAME queue mutation that settles an
   * attempt. Files stay untouched until that atomic write succeeds, so a queue
   * persistence failure is retried from the inbox rather than losing evidence.
   *
   * @param {string} workspace
   * @param {string} attempt_id
   * @param {Partial<Attempt>} patch
   * @param {string|null} [given_cause] - Cause of a transcript read the caller already ran.
   * @returns {{ patch: Partial<Attempt>, files: string[], drain?: { workspace: string, attempt_id: string } }}
   */
  function terminalReceiptPatch(
    workspace,
    attempt_id,
    patch,
    given_cause = null
  ) {
    const current = ensureLoaded(workspace).attempts[attempt_id];
    if (!current) {
      return { patch, files: [] };
    }
    // Every later update of a terminal attempt re-enters this function, so the
    // transcript fold and the missing-observation event run on the first
    // terminal settle only, and `observation_checked` records that they ran.
    const observation_pass =
      !current.observation_checked &&
      TERMINAL_ATTEMPT_STATUSES.has(patch.status ?? current.status ?? '');
    /** @type {string|null} */
    let observation_cause = given_cause;
    if (observation_pass) {
      const reuse_usage =
        current.transport === 'hub' &&
        current.exec !== 'session' &&
        patch.usage_segments?.length;
      if (current.interactive && patch.observation_checked !== true) {
        const observed = readTerminalObservation({ ...current, ...patch });
        const { model_observations } = observed.patch;
        patch = {
          ...patch,
          ...(reuse_usage ? {} : observed.patch),
          ...(model_observations
            ? {
                model_observations: normalizeModelObservations([
                  ...(current.model_observations || []),
                  ...(patch.model_observations || []),
                  ...model_observations
                ])
              }
            : {})
        };
        observation_cause = observed.cause;
      }
      patch = { ...patch, observation_checked: true };
    }
    /** @type {{ legs: UsageLeg[], files: string[], warnings: string[] }} */
    let scanned_receipts = { legs: [], files: [], warnings: [] };
    let receipts_read = false;
    try {
      scanned_receipts = readAttemptUsageReceipts(workspace, attempt_id, {
        known_legs: current.usage_legs
      });
      receipts_read = true;
    } catch {
      // Terminal settlement still persists without optional receipt evidence.
    }
    /** @type {DelegationSession[]} */
    let scanned_sessions = [];
    try {
      scanned_sessions = readAttemptDelegationStreams(workspace, attempt_id, {
        known_sessions: current.delegation_sessions
      }).sessions;
    } catch {
      // Terminal settlement still persists without optional monitor evidence.
    }
    // The live Claude subagent state joins the same two lists (UI-2mpn §5.4).
    // Dropping the entry is DEFERRED to `consumeTerminalReceipts`, on the same
    // contract as the receipt files above: a subagent has no inbox file to
    // rescan, so clearing before the persist succeeds would be the one way its
    // evidence is lost for good.
    const live_delegations = delegation_store
      ? delegation_store.get(workspace, attempt_id)
      : { sessions: [], legs: [] };
    // Codex native children have no inbox file and no live store: the rollout
    // files Codex itself wrote ARE the durable evidence, and this is the one
    // point where the observation is normalized onto the record (UI-mn5u §6.3).
    // The same call serves the live overlay and a post-restart re-read, so the
    // three results cannot disagree. `parent_terminated` is what turns a child
    // with no terminal evidence into `interrupted` — an observation mark, not a
    // claim that anything was killed.
    /** @type {import('./codex-children/accumulate.js').CodexChildRow[]} */
    let native_children = [];
    try {
      native_children = observeCodexChildren({
        attempt: { ...current, ...patch },
        parent_terminated: true
      });
    } catch {
      // Terminal settlement still persists without optional child evidence.
    }
    if (
      observation_pass &&
      !hasSessionObservation({ ...current, ...patch }) &&
      !(patch.model_observations ?? current.model_observations)?.length &&
      scanned_receipts.legs.length === 0 &&
      live_delegations.legs.length === 0 &&
      native_children.length === 0
    ) {
      appendTimeline(workspace, {
        seq: 0,
        bead_id: current.bead_id,
        attempt_id,
        kind: 'observation_missing',
        summary: '실행 관측 기록 없음',
        reason: observation_cause || 'file_missing'
      });
    }
    return {
      ...(delegation_store ? { drain: { workspace, attempt_id } } : {}),
      patch: {
        ...patch,
        ...(receipts_read ||
        live_delegations.legs.length > 0 ||
        (patch.usage_legs || []).length > 0
          ? {
              usage_legs: normalizeUsageLegs([
                ...(Array.isArray(current.usage_legs)
                  ? current.usage_legs
                  : []),
                ...scanned_receipts.legs,
                ...(patch.usage_legs || []),
                ...live_delegations.legs
              ])
            }
          : {}),
        // Scanned first: `normalizeDelegationSessions` keeps the FIRST record
        // per launch_id, and a re-settlement's durable copy is the stale one.
        // The reader already dropped any scanned session that conflicts with
        // its durable twin, so whatever survives here is strictly fresher —
        // which is what lets a legacy record without `effort` pick the value up
        // from a re-observed stream. Matches the terminal recovery path's order.
        ...(native_children.length > 0
          ? { codex_children: native_children }
          : {}),
        delegation_sessions: finalizeDelegationSessions(
          [
            ...live_delegations.sessions,
            ...scanned_sessions,
            ...(Array.isArray(current.delegation_sessions)
              ? current.delegation_sessions
              : [])
          ],
          true
        )
      },
      files: scanned_receipts.files
    };
  }

  /**
   * Release the terminal evidence a settled attempt no longer needs — but only
   * once the queue mutation that recorded it actually persisted. A failed write
   * keeps both halves: the inbox files for the next scan, and the live
   * delegation entry, which is the ONLY copy a Claude subagent has.
   *
   * @param {QueueOpResult} result
   * @param {string[]} files
   * @param {{ workspace: string, attempt_id: string }} [drain]
   */
  function consumeTerminalReceipts(result, files, drain) {
    if (!result.ok) {
      return;
    }
    if (files.length > 0) {
      consumeUsageReceiptFiles(files);
    }
    if (drain && delegation_store) {
      delegation_store.clearAttempt(drain.workspace, drain.attempt_id);
    }
  }

  /**
   * @param {ResolveOpening} opening
   * @param {string} root
   * @param {string} target
   */
  function canReserveResolvePlacement(opening, root, target) {
    ensureLoaded(root);
    if (load_failures.has(keyFor(root))) {
      return false;
    }
    const current = liveResolveOpening(
      ensureLoaded(opening.root),
      opening.root,
      opening.session
    );
    return (
      !!current &&
      current.row === opening.row &&
      current.opening_id === opening.opening_id &&
      (!current.reservation ||
        (current.reservation.root === root &&
          current.reservation.target === target))
    );
  }

  return {
    // Read already loaded, immutable records only. Loading or decorating a
    // workspace here would turn sampling into a queue mutation or a bd query.
    resourceSources() {
      return new Map(
        [...cache].map(
          ([root, { attempts, repo_operations, manual_deploy_requests }]) => [
            root,
            { attempts, repo_operations, manual_deploy_requests }
          ]
        )
      );
    },
    canReserveResolvePlacement,
    /**
     * @param {string} workspace
     * @param {import('./repo-resolution.js').RepoResolution} group
     * @param {number} revision
     */
    saveResolution(workspace, group, revision) {
      return applyUnconditional(workspace, (next) => {
        if (next.revision !== revision) {
          return false;
        }
        next.repo_resolutions[group.kind] = clone(group);
        return true;
      }).ok;
    },
    /**
     * @param {string} workspace
     * @param {InteractiveSession} record
     * @param {string|null} reason
     */
    observeResolutionOwner(workspace, record, reason) {
      const kind = record.shared_kind;
      if (!kind) {
        return;
      }
      const active = ensureLoaded(workspace).repo_resolutions[kind]?.active;
      if (
        !active ||
        active.opening_id !== record.opening_id ||
        (active.reason || null) === reason
      ) {
        return;
      }
      applyUnconditional(workspace, (next) => {
        const current = next.repo_resolutions[kind]?.active;
        if (!current || current.opening_id !== record.opening_id) {
          return false;
        }
        if (reason) {
          current.reason = reason;
        } else {
          delete current.reason;
        }
        return true;
      });
    },
    /**
     * Journal links before appending. Timeline event ids make the append
     * idempotent across an interruption before the final acknowledgement.
     *
     * @param {string} workspace
     * @param {import('./repo-resolution.js').ResolutionKind} kind
     * @param {string|null} session_id
     * @param {string|null} url
     */
    recordResolutionThreads(workspace, kind, session_id, url) {
      const current = ensureLoaded(workspace).repo_resolutions[kind];
      if (!current) {
        return;
      }
      if (url && session_id && current.active?.session_id === session_id) {
        const group = clone(current);
        captureLinks(group, url, now());
        if (group.links.length !== current.links.length) {
          applyUnconditional(workspace, (next) => {
            next.repo_resolutions[kind] = group;
            return true;
          });
        }
      }
      const timeline = timelineFor(workspace);
      const group = ensureLoaded(workspace).repo_resolutions[kind];
      if (!timeline || !group) {
        return;
      }
      const saved = group.links.flatMap((link, index) =>
        !link.saved && timeline.append(threadEvent(link, kind)).ok
          ? [index]
          : []
      );
      if (saved.length) {
        applyUnconditional(workspace, (next) => {
          const updated = next.repo_resolutions[kind];
          if (!updated) {
            return false;
          }
          for (const index of saved) {
            updated.links[index].saved = true;
          }
          return true;
        });
      }
    },
    /**
     * @param {string} workspace
     * @param {string} operation_id
     * @param {string} success_id
     * @param {RepoOperation['subjects']} included - Exact merges proven contained under the repo lock.
     */
    recordSubjectCoverage(workspace, operation_id, success_id, included) {
      return applyUnconditional(workspace, (next) => {
        const prior = next.repo_operations[operation_id];
        const success = next.repo_operations[success_id];
        if (
          !prior ||
          !success ||
          !validSubjectDelivery(prior, success) ||
          !success.target_sha
        ) {
          return false;
        }
        let changed = false;
        for (const { bead_id, merged_sha } of prior.subjects) {
          if (
            prior.subject_coverage?.[bead_id] ||
            prior.pr_skips?.[bead_id] ||
            !included.some(
              (subject) =>
                subject.bead_id === bead_id && subject.merged_sha === merged_sha
            )
          ) {
            continue;
          }
          prior.subject_coverage = {
            ...prior.subject_coverage,
            [bead_id]: {
              operation_id: success_id,
              attempt_id: success.attempt_id,
              target_sha: success.target_sha,
              merged_sha
            }
          };
          changed = true;
        }
        return changed;
      });
    },
    placementRevisionMatches,
    actionRevisionMatches,
    /**
     * Journal-only writes neither renew a preview nor change public queue
     * state. A seat and its receipt use the guarded mutation below instead.
     *
     * @param {string} workspace
     * @param {(journal:import('./queue-placement-batch-records.js').Journal)=>boolean} edit
     * @param {boolean} [invalidate] - Advance the revision for a confirmed external transition.
     */
    editPlacementBatches(workspace, edit, invalidate = false) {
      const current = ensureLoaded(workspace);
      if (
        load_failures.has(keyFor(workspace)) ||
        current.placement_batches === null
      ) {
        throw new Error('placement_history_unreadable');
      }
      const journal = clone(
        current.placement_batches || { records: [], deferring: [] }
      );
      if (!edit(journal)) {
        return false;
      }
      if (invalidate) {
        return applyUnconditional(workspace, (next) => {
          next.placement_batches = journal;
          return true;
        }).ok;
      }
      const next = { ...current, placement_batches: journal };
      persist(workspace, next);
      cache.set(keyFor(workspace), deepFreeze(next));
      return true;
    },
    /**
     * Advance a preset apply past unrelated queue activity only. Other queue
     * callers still require their original revision.
     *
     * @param {string} workspace
     * @param {number} expected_revision
     * @param {string} applies_to
     */
    presetApplyRevision(workspace, expected_revision, applies_to) {
      const current = ensureLoaded(workspace).revision;
      const revisions = profile_revisions.get(keyFor(workspace));
      const last = revisions?.[APPLIED_PRESET_FIELDS[applies_to]];
      return last !== undefined &&
        Number.isInteger(expected_revision) &&
        last <= expected_revision &&
        expected_revision <= current
        ? current
        : expected_revision;
    },
    humanWaitBlocked,
    launchBlocked,
    laneLaunches,
    followupBlocked,

    /**
     * @param {string} workspace
     * @param {{bead_id:string,source_id:string,digest:string,lane:string,index?:number,expected_revision:number,submitted_revision?:number,auto_selection?:{lane?:string,index?:number},blockers:string[],prior_attempt_ids:string[],blocks_edges:{blocker:string,blockee:string}[],request_ref?:string}} input
     */
    acceptFollowup(workspace, input) {
      return applyPlacement(workspace, input.expected_revision, (q) => {
        const { bead_id, source_id, digest, lane, blockers } = input;
        // A lane an automatic request still has to open counts as empty here;
        // `place` opens it together with the seat, so a request that never
        // gets seated leaves the lane count alone.
        const entries =
          waitingLaneEntries(q, lane) ??
          (input.auto_selection && serialLaneIndex(lane) !== null ? [] : null);
        if (
          humanWaitBlocked(workspace, bead_id) ||
          !entries ||
          Object.hasOwn(Object.prototype, bead_id) ||
          hasActiveDiscardOperation(q, bead_id) ||
          input.expected_revision <=
            (q.followup_invalid_through[bead_id] ?? -1) ||
          q.followup_requests[bead_id]?.state === 'pending'
        ) {
          return false;
        }
        const index = clampIndex(input.index ?? entries.length, entries.length);
        q.followup_requests[bead_id] = {
          bead_id,
          ...(input.auto_selection
            ? { auto_selection: input.auto_selection }
            : {}),
          ...(validRequestRef(input.request_ref)
            ? { request_ref: input.request_ref }
            : {}),
          source_id,
          digest,
          lane,
          index,
          blockers,
          prior_attempt_ids: input.prior_attempt_ids,
          submitted_revision:
            input.submitted_revision ?? input.expected_revision,
          accepted_revision: q.revision + 1,
          accepted_at: now(),
          lane_length: entries.length,
          state: 'pending',
          premises: followupPremises(
            q,
            lane,
            index,
            bead_id,
            input.blocks_edges
          )
        };
        return true;
      });
    },

    /**
     * @param {string} workspace
     * @param {FollowupRequest} request
     * @param {Exclude<FollowupState,'pending'>} state
     */
    endFollowup(workspace, request, state) {
      return applyUnconditional(workspace, (q) => {
        const current = q.followup_requests[request.bead_id];
        if (
          current?.state !== 'pending' ||
          current.accepted_revision !== request.accepted_revision
        ) {
          return false;
        }
        settleFollowup(q, request.bead_id, state);
        return true;
      });
    },

    /**
     * @param {string} workspace
     * @param {(attempt: Attempt) => Promise<void>} observe
     */
    useAttemptSettlementObserver(workspace, observe) {
      attempt_settlement_observers.set(keyFor(workspace), observe);
    },

    /**
     * The server-global provider-hold source this store projects from (UI-3v1h
     * §5.1); the probe controller releases targets through it.
     */
    providerHolds: provider_holds,

    /**
     * Cold-load (and cache) a workspace queue, forcing auto_advance=false.
     *
     * @param {string} workspace
     * @returns {Queue}
     */
    load(workspace) {
      return exportQueue(workspace, ensureLoaded(workspace));
    },

    /**
     * Move legacy queue prompts before ordinary startup drivers run. One
     * mutation removes only fields whose separate file is already durable.
     *
     * @param {string} workspace
     * @returns {QueueOpResult}
     */
    migrateAttemptPrompts(workspace) {
      return applyUnconditional(workspace, (next) => {
        let changed = false;
        for (const attempt of Object.values(next.attempts)) {
          if (
            !Object.hasOwn(attempt, 'system_prompt') &&
            !Object.hasOwn(attempt, 'task_prompt')
          ) {
            continue;
          }
          if (!writeAttemptPrompts(workspace, attempt, { if_missing: true })) {
            continue;
          }
          delete attempt.system_prompt;
          delete attempt.task_prompt;
          changed = true;
        }
        return changed;
      });
    },

    /**
     * Current in-memory snapshot (loads on first access). With `strict`, a
     * workspace whose cold load could not read its queue file throws instead
     * of answering with the empty queue it started from.
     *
     * Use `copy` only when the caller needs a writable, isolated queue.
     *
     * @param {string} workspace
     * @param {{ strict?: boolean, copy?: boolean }} [options]
     * @returns {Queue}
     */
    snapshot(workspace, options = {}) {
      const q = ensureLoaded(workspace);
      if (options.strict && load_failures.has(keyFor(workspace))) {
        throw new Error('queue_unreadable');
      }
      const snapshot = exportQueue(workspace, q);
      return options.copy ? clone(snapshot) : snapshot;
    },

    /**
     * Persist the wait and the chain clock together, before any rerun.
     *
     * @param {string} workspace
     * @param {string} bead_id
     * @param {FixWait} wait
     */
    recordFixWait(workspace, bead_id, wait) {
      return applyUnconditional(workspace, (next) => {
        const normalized = normalizeFixWait(wait);
        if (!normalized) {
          return false;
        }
        next.fix_waits[bead_id] = normalized;
        if (
          normalized.chain_head &&
          next.repo_operations[normalized.chain_head]
        ) {
          next.repo_operations[normalized.chain_head].fix_wait = normalized;
        }
        return true;
      });
    },

    /**
     * @param {string} workspace
     * @param {string} operation_id
     */
    claimEarlyDiagnosis(workspace, operation_id) {
      return applyUnconditional(workspace, (next) => {
        const operation = next.repo_operations[operation_id];
        if (!operation || typeof operation.early_diagnosis_at === 'number') {
          return false;
        }
        operation.early_diagnosis_at = now();
        return true;
      });
    },

    /**
     * Spend one subject row's coverage resume of a failed deploy (UI-8ufc):
     * only a failed record a succeeded record superseded qualifies — never
     * a retry that owns this row's cleanup — and only once per
     * subject Bead, so rows sharing one deploy run each keep their own.
     *
     * @param {string} workspace
     * @param {string} operation_id
     * @param {string} bead_id
     */
    claimCoverageResume(workspace, operation_id, bead_id) {
      return applyUnconditional(workspace, (next) => {
        const operation = next.repo_operations[operation_id];
        if (
          typeof bead_id !== 'string' ||
          bead_id.length === 0 ||
          !deployCoversRow(next, operation_id, bead_id) ||
          typeof operation.coverage_resumed?.[bead_id] === 'number'
        ) {
          return false;
        }
        operation.coverage_resumed = {
          ...operation.coverage_resumed,
          [bead_id]: now()
        };
        return true;
      });
    },

    /**
     * @param {string} root
     * @param {string} session
     */
    resolveOpening(root, session) {
      const opening = liveResolveOpening(
        ensureLoaded(root),
        keyFor(root),
        session
      );
      return resolveOpening(opening);
    },

    /**
     * @param {ResolveOpening} opening
     * @param {string} root
     * @param {string} target
     */
    reserveResolvePlacement(opening, root, target) {
      if (!canReserveResolvePlacement(opening, root, target)) {
        return false;
      }
      const current = ensureLoaded(opening.root).resolve_openings[
        opening.session
      ];
      if (current.reservation) {
        return true;
      }
      return applyUnconditional(opening.root, (next) => {
        next.resolve_openings[opening.session].reservation = { root, target };
        return true;
      }).ok;
    },

    /**
     * @param {ResolveOpening} opening
     * @param {string} root
     * @param {string} target
     */
    releaseResolvePlacement(opening, root, target) {
      // The target queue writes this receipt atomically with the seat. A failed
      // retry after a crash must preserve the reservation for a placed target.
      const placements = ensureLoaded(root).resolve_placements;
      if (
        load_failures.has(keyFor(root)) ||
        placements[opening.opening_id] === target
      ) {
        return;
      }
      applyUnconditional(opening.root, (next) => {
        const current = next.resolve_openings[opening.session];
        if (
          current?.opening_id !== opening.opening_id ||
          current.reservation?.root !== root ||
          current.reservation.target !== target
        ) {
          return false;
        }
        delete current.reservation;
        return true;
      });
    },

    /**
     * @param {string} workspace
     * @param {InteractiveSession|Record<string, unknown>} record
     * @returns {QueueOpResult}
     */
    recordInteractiveSession(workspace, record) {
      return applyUnconditional(workspace, (next) => {
        const records = normalizeInteractiveSessions({ record });
        if (Object.keys(records).length === 0) {
          return false;
        }
        // An unsettled conversation holding a handoff reservation is ended
        // only by the reconcile pass that continues it (UI-nuwy §3.4): no new
        // launch may overwrite the reservation before that settlement.
        if (
          Object.keys(records).some((key) =>
            holdsHandoffReservation(next.interactive_sessions[key])
          )
        ) {
          return false;
        }
        for (const record of Object.values(records)) {
          const prior =
            next.interactive_sessions[record.bead_id + ':' + record.kind];
          if (
            prior?.shared_kind &&
            (prior.opening_id !== record.opening_id ||
              prior.pane_id !== record.pane_id ||
              prior.shared_kind !== record.shared_kind)
          ) {
            return false;
          }
          if (
            record.source !== 'recovered' &&
            conflictAttemptOwns(next, record)
          ) {
            return false;
          }
          if (!recordAuthoringOpening(next, keyFor(workspace), record)) {
            return false;
          }
          if (recordResolveOpening(next, keyFor(workspace), record) === false) {
            return false;
          }
        }
        Object.assign(next.interactive_sessions, records);
        // A new conversation answers the last refusal (UI-18a5 §3.4): the
        // card names only the refusal of the conversation it came from.
        for (const record of Object.values(records)) {
          if (record.conversation && next.conversation_refusals) {
            delete next.conversation_refusals[record.bead_id];
          }
        }
        return true;
      });
    },

    /**
     * Record why a failure or 외부 작업 완료 conversation's handoff did not
     * run (UI-18a5 §3.4 실행 전 거절).
     *
     * @param {string} workspace
     * @param {string} bead_id
     * @param {{ reason: string, kind: 'resolve'|'external_resume'|'spec_authoring', row_identity?: string|null }} input
     * @returns {QueueOpResult}
     */
    recordConversationRefusal(workspace, bead_id, input) {
      return applyUnconditional(workspace, (next) => {
        next.conversation_refusals ||= {};
        next.conversation_refusals[bead_id] = {
          reason: input.reason,
          at: now(),
          kind: input.kind,
          ...(typeof input.row_identity === 'string'
            ? { row_identity: input.row_identity }
            : {})
        };
        return true;
      });
    },

    /**
     * Persist display-only feedback independently of the external-wait contract.
     *
     * @param {string} workspace
     * @param {string} wait_id
     * @param {Omit<import('../../app/protocol.js').ExternalWaitFeedback, 'version'>|null} input
     * @param {number} [expected_version]
     */
    recordExternalWaitFeedback(workspace, wait_id, input, expected_version) {
      return applyUnconditional(workspace, (next) => {
        const prior = next.external_wait_feedback[wait_id];
        if (
          expected_version !== undefined &&
          prior?.version !== expected_version
        ) {
          return false;
        }
        if (input === null) {
          if (!prior) {
            return false;
          }
          delete next.external_wait_feedback[wait_id];
        } else {
          next.external_wait_feedback[wait_id] = {
            bead_id: input.bead_id,
            kind: input.kind,
            reason: input.reason,
            at: input.at,
            session_ref: input.session_ref,
            owner_tmux: input.owner_tmux,
            version: next.revision + 1,
            ...(input.focus_error ? { focus_error: input.focus_error } : {})
          };
        }
        return true;
      });
    },

    /**
     * Reserve the one automatic spec conversation before performing any IO.
     *
     * @param {string} workspace
     * @param {string} bead_id
     * @param {boolean} [followup]
     * @returns {QueueOpResult}
     */
    claimSpecAuthoring(workspace, bead_id, followup = false) {
      return applyUnconditional(workspace, (next) => {
        const launches = followup
          ? next.followup_spec_authoring_launches
          : next.spec_authoring_launches;
        if (Object.hasOwn(launches, bead_id)) {
          return false;
        }
        launches[bead_id] = {
          at: now(),
          session: 'pending',
          reason: null
        };
        return true;
      });
    },

    /**
     * Preserve the launch outcome without releasing its once reservation.
     *
     * @param {string} workspace
     * @param {string} bead_id
     * @param {{ session: string, reason: string|null }} outcome
     * @param {boolean} [followup]
     * @returns {QueueOpResult}
     */
    finishSpecAuthoring(workspace, bead_id, outcome, followup = false) {
      return applyUnconditional(workspace, (next) => {
        const launches = followup
          ? next.followup_spec_authoring_launches
          : next.spec_authoring_launches;
        const record = launches[bead_id];
        if (!record) {
          return false;
        }
        launches[bead_id] = { ...record, ...outcome };
        return true;
      });
    },

    /**
     * Take back the opening the switch refused, as one change, so that however
     * many callers reach for it at once only one opens the window. A record in
     * any other state, and one a person has clicked since, stays as it is.
     *
     * @param {string} workspace
     * @param {string} bead_id
     * @returns {QueueOpResult}
     */
    reopenSpecAuthoring(workspace, bead_id) {
      return applyUnconditional(workspace, (next) => {
        if (!specOpeningRefused(next.spec_authoring_launches[bead_id])) {
          return false;
        }
        next.spec_authoring_launches[bead_id] = {
          at: now(),
          session: 'pending',
          reason: null
        };
        return true;
      });
    },

    /**
     * Note on the automatic opening's own record that a person opened the
     * window. Without a record there is nothing to note: making one here would
     * spend the automatic opening.
     *
     * @param {string} workspace
     * @param {string} bead_id
     * @returns {QueueOpResult}
     */
    markSpecAuthoringClick(workspace, bead_id) {
      return applyUnconditional(workspace, (next) => {
        const record = next.spec_authoring_launches[bead_id];
        if (!record) {
          return false;
        }
        next.spec_authoring_launches[bead_id] = {
          ...record,
          clicked_at: now()
        };
        return true;
      });
    },

    /**
     * Reserve the one notice about a prerequisite a person has to queue.
     *
     * @param {string} workspace - The workspace that owns the prerequisite.
     * @param {string} bead_id
     * @returns {QueueOpResult}
     */
    claimDirectPlacementNotice(workspace, bead_id) {
      return applyUnconditional(workspace, (next) => {
        if (Object.hasOwn(next.direct_placement_notices, bead_id)) {
          return false;
        }
        next.direct_placement_notices[bead_id] = { at: now() };
        return true;
      });
    },

    /**
     * Drop a Bead's refusal record once its row is gone.
     *
     * @param {string} workspace
     * @param {string} bead_id
     * @returns {QueueOpResult}
     */
    clearConversationRefusal(workspace, bead_id) {
      return applyUnconditional(workspace, (next) => {
        if (!Object.hasOwn(next.conversation_refusals || {}, bead_id)) {
          return false;
        }
        delete next.conversation_refusals[bead_id];
        return true;
      });
    },

    /**
     * Register or refresh one session-owned human-needed row (UI-gske §3.1):
     * an open row of the same (repo, ref) takes the new fields and no new row
     * is made; a changed `session_id` resets it to `waiting`. Without an open
     * row a new one is made even when a closed one exists. `notify` stamps
     * `notified_at` on a NEW row in the same write, before anything is sent.
     *
     * @param {string} workspace
     * @param {import('./session-inquiry/contract.js').InquiryRequest} request
     * @param {{ at: number, makeId: () => string, notify: boolean }} options
     * @returns {{ ok: boolean, created: boolean, changed: boolean, row: import('./session-inquiry/contract.js').SessionInquiry|null }}
     */
    upsertSessionInquiry(workspace, request, options) {
      /** @type {{ created: boolean, changed: boolean, row: import('./session-inquiry/contract.js').SessionInquiry|null }} */
      const outcome = { created: false, changed: false, row: null };
      const result = applyUnconditional(workspace, (next) => {
        next.session_inquiries ||= {};
        const open = Object.values(next.session_inquiries).find(
          (row) =>
            isOpenInquiry(row) &&
            row.repo === request.repo &&
            row.ref === request.ref
        );
        if (open) {
          const before = JSON.stringify(open);
          const session_changed = open.session_id !== request.session_id;
          Object.assign(open, {
            session_id: request.session_id,
            runner: request.runner,
            cwd: request.cwd,
            summary: request.summary,
            bundles: request.bundles,
            related_beads: request.related_beads
          });
          if (session_changed) {
            open.state = 'waiting';
            open.liveness = null;
          }
          outcome.row = open;
          if (JSON.stringify(open) === before) {
            return false;
          }
          open.updated_at = options.at;
          outcome.changed = true;
          return true;
        }
        let id = options.makeId();
        while (Object.hasOwn(next.session_inquiries, id)) {
          id = options.makeId();
        }
        next.session_inquiries[id] = {
          id,
          ...request,
          state: 'waiting',
          created_at: options.at,
          updated_at: options.at,
          notified_at: options.notify ? options.at : null,
          auto_resume_consumed: [],
          liveness: null,
          closed_reason: null,
          note: null
        };
        outcome.row = next.session_inquiries[id];
        outcome.created = true;
        outcome.changed = true;
        return true;
      });
      return {
        ok: result.ok || outcome.row !== null,
        ...outcome,
        row: outcome.row ? clone(outcome.row) : null
      };
    },

    /**
     * Move one row by the contract's transition table. The same state is a
     * no-op and a transition outside the table changes nothing; the caller
     * answers both (dotfiles workflow-state.yaml session_inquiry).
     *
     * @param {string} workspace
     * @param {string} id
     * @param {{ state: string, note?: string|null, closed_reason?: string|null, at: number }} input
     * @returns {{ outcome: 'unknown'|'same'|'invalid'|'moved', row: import('./session-inquiry/contract.js').SessionInquiry|null }}
     */
    transitionSessionInquiry(workspace, id, input) {
      /** @type {{ outcome: 'unknown'|'same'|'invalid'|'moved', row: import('./session-inquiry/contract.js').SessionInquiry|null }} */
      const out = { outcome: 'unknown', row: null };
      applyUnconditional(workspace, (next) => {
        const row = next.session_inquiries?.[id];
        if (!row) {
          return false;
        }
        out.row = clone(row);
        if (row.state === input.state) {
          out.outcome = 'same';
          return false;
        }
        if (!(INQUIRY_TRANSITIONS[row.state] || []).includes(input.state)) {
          out.outcome = 'invalid';
          return false;
        }
        row.state = /** @type {any} */ (input.state);
        row.updated_at = input.at;
        if (input.note !== undefined && input.note !== null) {
          row.note = input.note;
        }
        if (input.state === 'closed') {
          row.closed_reason = input.closed_reason ?? null;
        }
        out.outcome = 'moved';
        out.row = clone(row);
        return true;
      });
      return out;
    },

    /**
     * Patch one row's observation fields in place. `mutate` returns false
     * when nothing changed, so an unchanged observation bumps no revision.
     *
     * @param {string} workspace
     * @param {string} id
     * @param {(row: import('./session-inquiry/contract.js').SessionInquiry) => boolean} mutate
     * @returns {QueueOpResult}
     */
    patchSessionInquiry(workspace, id, mutate) {
      return applyUnconditional(workspace, (next) => {
        const row = next.session_inquiries?.[id];
        return row ? mutate(row) : false;
      });
    },

    /**
     * Compare and set before switching or submitting. A crash leaves a spent request.
     *
     * @param {string} workspace
     * @param {string} digest
     * @param {string|undefined} expected
     * @param {string} result
     */
    recordCodexLimit(workspace, digest, expected, result) {
      return applyUnconditional(workspace, (next) => {
        if (next.codex_limit_requests[digest] !== expected) {
          return false;
        }
        next.codex_limit_requests[digest] = result;
        return true;
      });
    },

    /**
     * @param {string} workspace
     * @param {string} key
     * @param {Partial<InteractiveSession>} patch
     * @returns {QueueOpResult}
     */
    updateInteractiveSession(workspace, key, patch) {
      return applyUnconditional(workspace, (next) => {
        const current = next.interactive_sessions[key];
        if (!current) {
          return false;
        }
        const record = normalizeInteractiveSessions({
          record: {
            ...current,
            ...patch,
            authoring: current.authoring,
            shared_kind: current.shared_kind,
            opening_id: current.opening_id
          }
        })[key];
        if (!record) {
          return false;
        }
        if (
          current.session_id !== null &&
          (current.authoring ||
            (current.opening_id &&
              next.resolve_openings[current.session_id]?.opening_id ===
                current.opening_id)) &&
          current.session_id !== record.session_id
        ) {
          return false;
        }
        if (!recordAuthoringOpening(next, keyFor(workspace), record)) {
          return false;
        }
        if (recordResolveOpening(next, keyFor(workspace), record) === false) {
          return false;
        }
        next.interactive_sessions[key] = record;
        return true;
      });
    },

    /**
     * Reserve an accepted `자동 진행` result and use up its failure
     * fingerprint in one mutation (UI-19sj §3.3): either both land or
     * neither does. Fails when the record is no longer the same pane launch
     * or the fingerprint was already used.
     *
     * @param {string} workspace
     * @param {string} key
     * @param {{ pane_id: string|null, launched_at: number }} expected
     * @param {ConversationState} conversation
     * @param {string} fingerprint
     * @param {AutoProceedUse} use
     * @returns {QueueOpResult}
     */
    reserveAutoProceed(
      workspace,
      key,
      expected,
      conversation,
      fingerprint,
      use
    ) {
      return applyUnconditional(workspace, (next) => {
        const current = next.interactive_sessions[key];
        if (
          !current ||
          current.pane_id !== expected.pane_id ||
          current.launched_at !== expected.launched_at ||
          Object.hasOwn(next.auto_proceed_used || {}, fingerprint)
        ) {
          return false;
        }
        const record = normalizeInteractiveSessions({
          record: { ...current, conversation }
        })[key];
        const normalized_use = normalizeAutoProceedUsed({
          [fingerprint]: use
        })[fingerprint];
        if (!record?.conversation?.handoff || !normalized_use) {
          return false;
        }
        next.interactive_sessions[key] = record;
        next.auto_proceed_used ||= {};
        next.auto_proceed_used[fingerprint] = normalized_use;
        return true;
      });
    },

    /**
     * @param {string} workspace
     * @param {string} key
     * @param {{ pane_id: string|null, launched_at: number }} expected
     * @param {ConversationState} conversation
     * @param {number} at
     * @param {string} line
     */
    reserveAutoReverify(workspace, key, expected, conversation, at, line) {
      return applyUnconditional(workspace, (next) => {
        const current = next.interactive_sessions[key];
        const basis = current?.conversation?.reverify;
        const intent = current && next.completion_intents[current.bead_id];
        if (
          !current ||
          !basis ||
          !intent ||
          current.pane_id !== expected.pane_id ||
          current.launched_at !== expected.launched_at ||
          current.conversation?.handoff ||
          !reverifyHoldMatches(intent, basis) ||
          !!intent.worker_decision ||
          intent.reverify_uses?.some((use) => sameReverifyRound(use, basis))
        ) {
          return false;
        }
        const record = normalizeInteractiveSessions({
          record: { ...current, conversation }
        })[key];
        if (!record?.conversation?.handoff) {
          return false;
        }
        next.interactive_sessions[key] = record;
        intent.reverify_uses = [
          ...(intent.reverify_uses || []),
          { pr_url: basis.pr_url, head_sha: basis.head_sha, used_at: at, line }
        ];
        return true;
      });
    },

    /**
     * Persist a successor with its failed operation, before the queue or
     * cleanup cursor sees it. A duplicate can only observe the first grant.
     *
     * @param {string} workspace
     * @param {string} bead_id
     * @param {string} operation_id
     */
    reserveVerificationProgress(workspace, bead_id, operation_id) {
      return applyUnconditional(workspace, (next) => {
        const intent = next.completion_intents[bead_id];
        if (
          !intent?.worker_decision ||
          hasActiveDiscardOperation(next, bead_id) ||
          Object.values(next.interactive_sessions).some(
            (row) => row.bead_id === bead_id && row.state === 'live'
          ) ||
          next.merge_queue.some(
            (row) => row.bead_id === bead_id && row.authority?.direct
          ) ||
          intent.verification_progress?.some(
            (row) => row.operation_id === operation_id
          )
        ) {
          return false;
        }
        const proof = verificationProgress(next, bead_id);
        if (!proof || proof.operation_id !== operation_id) {
          return false;
        }
        const at = now();
        intent.verification_progress = [
          ...(intent.verification_progress || []),
          { ...proof, reserved_at: at }
        ];
        if (proof.stage === 'post_merge') {
          return true;
        }
        if (
          !permitsWaitReturn(next, bead_id) ||
          next.merge_queue.some((row) => row.bead_id === bead_id)
        ) {
          return false;
        }
        const basis = {
          pr_url: proof.pr_url,
          head_sha: proof.head_sha,
          operation_id,
          script_path: proof.script_path,
          script_blob_sha: proof.script_blob_sha,
          related_sha256: proof.related_sha256,
          comparisons: []
        };
        intent.reverify_uses = [
          ...(intent.reverify_uses || []),
          { ...reverifyKey(basis), used_at: at, line: 'worker-progress-v1' }
        ];
        delete intent.hold_return;
        return insertAutoReverify(
          next,
          bead_id,
          basis,
          intent.target_base,
          at,
          randomUUID(),
          proof.base_sha
        );
      });
    },

    /**
     * @param {string} workspace
     * @param {string} id
     * @param {string} operation_id
     */
    reserveVerificationDiagnosis(workspace, id, operation_id) {
      return applyUnconditional(workspace, (next) => {
        const intent = next.completion_intents[id];
        if (
          !intent?.worker_decision ||
          !next.auto_merge ||
          !next.repo_ops_auto_resolve ||
          next.cleanup_failed[id]?.verify_operation_id !== operation_id ||
          intent.worker_decision.diagnosis === operation_id ||
          isMergeShelved(next, id) ||
          hasActiveDiscardOperation(next, id) ||
          intent.phase !== 'cleaning' ||
          intent.active_op
        ) {
          return false;
        }
        intent.worker_decision = {
          ...intent.worker_decision,
          diagnosis: operation_id
        };
        return true;
      });
    },

    /**
     * @param {string} workspace
     * @param {string} bead_id
     * @param {ReverifyBasis} basis
     * @param {string} target_base
     */
    enqueueAutoReverify(workspace, bead_id, basis, target_base) {
      return applyUnconditional(workspace, (next) => {
        const intent = next.completion_intents[bead_id];
        const use = intent?.reverify_uses?.find((item) =>
          sameReverifyRound(item, basis)
        );
        if (
          !intent ||
          !use ||
          (intent.worker_decision && !reservedProgress(intent, basis)) ||
          !reverifyHoldMatches(intent, basis) ||
          !enqueueMember(next, bead_id, intent.session_pr === true) ||
          next.merge_queue.some((entry) => entry.bead_id === bead_id) ||
          intent.reverify_results?.some((item) =>
            sameReverifyRound(item, basis)
          )
        ) {
          return false;
        }
        return insertAutoReverify(
          next,
          bead_id,
          basis,
          target_base,
          use.used_at,
          randomUUID()
        );
      });
    },

    /**
     * A predecessor merged while this return waited its turn. Only an
     * unclaimed return can move its subject and verify declaration together.
     *
     * @param {string} workspace
     * @param {{bead_id:string,expect:CompletionIntent,base_sha:string,script_path:string,script_blob_sha:string}} input
     */
    advanceFollowupBase(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        const { bead_id, base_sha, script_path, script_blob_sha } = input;
        const intent = next.completion_intents[bead_id];
        const active = activeFollowupRecheck(next, bead_id, now());
        const authority = next.merge_queue.find(
          (row) => row.bead_id === bead_id
        )?.authority;
        if (
          !active ||
          !authority?.reverify ||
          !isDeepStrictEqual(intent, input.expect) ||
          intent.phase !== 'gating' ||
          intent.active_op ||
          active.claim.operation_id !== null ||
          followupBlocked(workspace, bead_id, active.claim.duplicate) ||
          !isSha(base_sha) ||
          base_sha === intent.followup_wait?.base_sha ||
          !script_path ||
          !isSha(script_blob_sha) ||
          Object.values(next.repo_operations).some(
            (op) => op.followup_authority_id === authority.id
          )
        ) {
          return false;
        }
        intent.subject.base_sha = base_sha;
        authority.reverify_base_sha = base_sha;
        authority.reverify = {
          ...authority.reverify,
          script_path,
          script_blob_sha
        };
        return true;
      });
    },

    /**
     * @param {string} workspace
     * @param {string} bead_id
     * @param {string} authority_id
     * @param {string} base_sha
     */
    pinAutoReverifyBase(workspace, bead_id, authority_id, base_sha) {
      return applyUnconditional(workspace, (next) => {
        const entry = next.merge_queue.find((item) => item.bead_id === bead_id);
        const authority = entry?.authority;
        if (
          !next.auto_merge ||
          authority?.source !== AUTO_REVERIFY ||
          authority.id !== authority_id ||
          authority.reverify_base_sha ||
          !isSha(base_sha)
        ) {
          return false;
        }
        authority.reverify_base_sha = base_sha.toLowerCase();
        return true;
      });
    },

    /**
     * @param {string} workspace
     * @param {string} bead_id
     */
    recordAutoReverifyMerge(workspace, bead_id) {
      return applyUnconditional(workspace, (next) => {
        const basis = reverifyAuthority(next, bead_id)?.reverify;
        const intent = next.completion_intents[bead_id];
        if (
          !basis ||
          !intent ||
          intent.followup_wait?.recheck ||
          intent.reverify_results?.some((item) =>
            sameReverifyRound(item, basis)
          )
        ) {
          return false;
        }
        intent.reverify_results = [
          ...(intent.reverify_results || []),
          {
            ...reverifyKey(basis),
            outcome: 'merged',
            at: now()
          }
        ];
        return true;
      });
    },

    /**
     * @param {string} workspace
     * @param {string} key
     * @returns {QueueOpResult}
     */
    removeInteractiveSession(workspace, key) {
      return applyUnconditional(workspace, (next) => {
        if (!next.interactive_sessions[key]) {
          return false;
        }
        const record = next.interactive_sessions[key];
        const attempt = next.attempts[record.attempt_id ?? ''];
        // A launch records its window before its attempt, so a server that died
        // in between left this record as the only proof that a window opened.
        if (
          record.kind === 'session_lane' &&
          attempt?.exec === 'session' &&
          !attempt.interactive?.pane_id
        ) {
          const { pane_id, tmux_session, tmux_window, mux } = record;
          attempt.interactive =
            normalizeSessionLaneWindow({
              ...attempt.interactive,
              pane_id,
              tmux_session,
              tmux_window,
              mux
            }) ?? undefined;
        }
        finishResolution(next, record, now());
        delete next.interactive_sessions[key];
        return true;
      });
    },

    /**
     * @param {string} workspace
     * @param {string} bead_id
     * @param {'done'|'discard'|'bd_closed'} settled_by
     * @returns {QueueOpResult}
     */
    markInteractiveSessionsSettled(workspace, bead_id, settled_by) {
      return applyUnconditional(workspace, (next) => {
        let closed = false;
        for (const group of Object.values(next.repo_resolutions)) {
          const active = group.active;
          if (
            active &&
            !active.closed.includes(bead_id) &&
            [active.item, ...group.pending].some((item) =>
              item.beads.includes(bead_id)
            )
          ) {
            active.closed.push(bead_id);
            closed = true;
          }
        }
        // A retry clears the failure before the PR leaves post-merge cleanup.
        const keep_resolve =
          settled_by === 'bd_closed' &&
          (Object.hasOwn(next.cleanup_failed, bead_id) ||
            next.pr_wait.some(
              (row) =>
                row.bead_id === bead_id && (row.merge_sha || row.cleanup_cursor)
            ));
        const records = Object.values(next.interactive_sessions).filter(
          (record) =>
            !record.shared_kind &&
            record.bead_id === bead_id &&
            record.settled_at === null &&
            !(keep_resolve && record.kind === 'resolve') &&
            !(
              record.kind === 'session_lane' &&
              record.attempt_id &&
              hubWindowPending(next.attempts[record.attempt_id])
            )
        );
        if (records.length === 0) {
          return closed;
        }
        const at = now();
        for (const record of records) {
          record.settled_at = at;
          record.settled_by = settled_by;
        }
        return true;
      });
    },

    /**
     * Settle conversation records a person forced aside (worker-force-api §2).
     * The windows stay open: `forced` is read like `merged`, as a record that
     * no longer owns anything. A shared repository conversation also gives its
     * group back, or the group would wait for a window nobody settles.
     *
     * @param {string} workspace
     * @param {string[]} keys
     * @returns {QueueOpResult}
     */
    forceSettleConversations(workspace, keys) {
      return applyUnconditional(workspace, (next) => {
        const at = now();
        let changed = false;
        for (const key of keys) {
          const record = next.interactive_sessions[key];
          if (!record || record.settled_at !== null) {
            continue;
          }
          if (record.shared_kind) {
            finishResolution(next, record, at);
          }
          record.settled_at = at;
          record.settled_by = 'forced';
          changed = true;
        }
        return changed;
      });
    },

    /**
     * Persist only active suppression keys and return newly claimed keys.
     * Unchanged judgments do not rewrite the queue or bump its revision.
     *
     * @param {string} workspace
     * @param {string[]} keys
     * @param {number} at
     * @returns {string[]}
     */
    claimWaitNotifications(workspace, keys, at) {
      const prior = ensureLoaded(workspace).wait_notified;
      const active = [...new Set(keys)];
      const fresh = active.filter((key) => !Object.hasOwn(prior, key));
      if (fresh.length === 0 && active.length === Object.keys(prior).length) {
        return [];
      }
      applyUnconditional(workspace, (next) => {
        next.wait_notified = Object.fromEntries(
          active.map((key) => [key, prior[key] ?? at])
        );
        return true;
      });
      return fresh;
    },

    /**
     * Register the workspace's bead timeline (record-timeline-retention §5).
     * One store serves every attached workspace while a timeline owns exactly
     * one, so the attachment hands its instance in here rather than at
     * construction. A workspace with no timeline registered keeps all of its
     * attempt records in `queue.json`.
     *
     * @param {string} workspace
     * @param {WorkspaceTimeline} timeline
     */
    useTimeline(workspace, timeline) {
      timelines.set(keyFor(workspace), timeline);
    },

    /**
     * Append ONE event to a bead's permanent history through the writer this
     * workspace registered (record-timeline-retention §5).
     *
     * Exposed for the producers that hold no `deps` object of their own — the
     * ws click handlers, which reach the store already and must NOT open the
     * timeline file themselves: §5's single-writer rule says the handler ASKS
     * the injected instance, and this is the ask. A workspace with no timeline
     * registered records nothing.
     *
     * @param {string} workspace
     * @param {import('./bead-timeline.js').TimelineAppendInput} input
     */
    recordTimelineEvent(workspace, input) {
      appendTimeline(workspace, input);
    },

    /**
     * Put one forced request on the history of the Bead it belongs to, or on
     * the repository's when it has none (worker-force-api §5). Unlike
     * {@link recordTimelineEvent} the caller learns whether the line landed:
     * the response says so, and nothing about the result changes.
     *
     * @param {string} workspace
     * @param {{ bead_id: string|null, operation_id: string|null, summary: string, force: import('./bead-timeline.js').TimelineForce }} input
     * @returns {boolean}
     */
    recordForceHistory(workspace, input) {
      const { bead_id, force } = input;
      // A request that started a merge has a second line when GitHub turns
      // that merge down.
      const seq = `force:${force.request_id}:${force.outcome}`;
      try {
        const timeline = timelineFor(workspace);
        if (bead_id !== null) {
          return (
            timeline?.append({
              bead_id,
              kind: 'user_action',
              seq,
              summary: input.summary,
              force
            }).ok === true
          );
        }
        const repository = /** @type {WorkspaceTimeline|null} */ (timeline);
        return (
          repository?.appendRepository?.({
            source_event_id: seq,
            operation: input.operation_id ?? 'worker-queue',
            kind: 'force_request',
            force
          }).ok === true
        );
      } catch (error) {
        log('force history failed for %s: %s', workspace, errorDetail(error));
        return false;
      }
    },

    /**
     * Open a forced request's record before anything is done for it
     * (worker-force-api §1). Refused when the id is already known.
     *
     * @param {string} workspace
     * @param {Pick<import('./force/records.js').ForceRequestRecord, 'request_id'|'digest'|'target'|'bead_id'|'action'|'actor'|'reason'|'pin'|'seen_revision'|'interrupt'|'path'|'value'|'skipped_checks'>} input
     * @returns {QueueOpResult}
     */
    openForceRequest(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        if (Object.hasOwn(next.force_requests, input.request_id)) {
          return false;
        }
        next.force_requests[input.request_id] = {
          ...input,
          at: now(),
          state: 'running',
          outcome: null,
          steps: [],
          failure: null,
          waiting_for: null,
          finished_at: null,
          history: null
        };
        return true;
      });
    },

    /**
     * Record one step of a forced request.
     *
     * @param {string} workspace
     * @param {string} request_id
     * @param {import('./force/records.js').ForceStep} step
     * @returns {QueueOpResult}
     */
    recordForceStep(workspace, request_id, step) {
      return applyUnconditional(workspace, (next) => {
        const record = next.force_requests[request_id];
        if (!record || record.state === 'done') {
          return false;
        }
        putForceStep(record, step);
        return true;
      });
    },

    /**
     * Mark which Bead a forced request closes next and what it was, before it
     * closes it. Without this a restart could not tell the close from a
     * person's own and would leave the Bead closed beside its unfinished row.
     *
     * @param {string} workspace
     * @param {string} request_id
     * @param {import('./force/records.js').ForceClosing} closing
     * @returns {QueueOpResult}
     */
    markForceClosing(workspace, request_id, closing) {
      return applyUnconditional(workspace, (next) => {
        const record = next.force_requests[request_id];
        if (!record || record.state === 'done') {
          return false;
        }
        record.closing = closing;
        return true;
      });
    },

    /**
     * Take the mark of {@link markForceClosing} away together with the step
     * that says what became of the Bead; none when it was not closed after all.
     * `ends` closes the request on that step too, so a Bead a restart could not
     * put back is reported once and never tried again.
     *
     * @param {string} workspace
     * @param {string} request_id
     * @param {{ step?: import('./force/records.js').ForceStep, ends?: boolean, notes?: string[] }} input
     * @returns {QueueOpResult}
     */
    settleForceClosing(workspace, request_id, input) {
      return applyUnconditional(workspace, (next) => {
        const record = next.force_requests[request_id];
        if (!record || record.state === 'done') {
          return false;
        }
        delete record.closing;
        const { step } = input;
        if (step) {
          putForceStep(record, step);
        }
        if (step && input.ends) {
          Object.assign(record, {
            state: 'done',
            outcome: 'failed',
            failure: { step: step.step, reason: step.reason ?? 'unknown' },
            waiting_for: null,
            finished_at: now(),
            ...(input.notes ? { notes: input.notes } : {})
          });
          pruneForceRequests(next.force_requests);
        }
        return true;
      });
    },

    /**
     * Move a forced request on: wait behind a running execution, start again
     * after it, or end. A finished request never changes its result; only the
     * history mark may still be written.
     *
     * @param {string} workspace
     * @param {string} request_id
     * @param {Partial<Pick<import('./force/records.js').ForceRequestRecord, 'state'|'outcome'|'failure'|'waiting_for'|'history'|'notes'|'skipped_checks'|'follow'>>} patch
     * @returns {QueueOpResult}
     */
    updateForceRequest(workspace, request_id, patch) {
      return applyUnconditional(workspace, (next) => {
        const record = next.force_requests[request_id];
        if (
          !record ||
          (record.state === 'done' &&
            Object.keys(patch).some((key) => key !== 'history'))
        ) {
          return false;
        }
        Object.assign(record, patch);
        if (patch.state === 'done') {
          delete record.closing;
          record.waiting_for = null;
          record.finished_at = now();
          pruneForceRequests(next.force_requests);
        }
        return true;
      });
    },

    /**
     * End a waiting forced request because a newer one on the same target took
     * its place (worker-force-api §8). The deployment it asked for and nothing
     * launched yet goes in the same write, or both would deploy. A Bead it had
     * closed when the server stopped goes over to the newer request, which has
     * to put it back.
     *
     * @param {string} workspace
     * @param {string} request_id
     * @param {string} by - The newer request.
     * @returns {QueueOpResult}
     */
    supersedeForceRequest(workspace, request_id, by) {
      return applyUnconditional(workspace, (next) => {
        const record = next.force_requests[request_id];
        const successor = next.force_requests[by];
        if (record?.state !== 'queued' || !successor) {
          return false;
        }
        if (record.closing) {
          successor.closing ??= record.closing;
          delete record.closing;
        }
        const at = now();
        const run_id = forcedRunId(request_id);
        withdrawManualDeploy(
          next.manual_deploy_requests.find((row) => row.request_id === run_id),
          at
        );
        Object.assign(record, {
          state: 'done',
          outcome: 'failed',
          failure: { step: 'queue:wait', reason: 'superseded' },
          waiting_for: null,
          finished_at: at
        });
        pruneForceRequests(next.force_requests);
        return true;
      });
    },

    /**
     * Give a request that answered `started` the verdict its merge got later
     * (worker-force-api §1). A refusal turns the step that queued the merge
     * into the failed one, so a resend reads what really happened.
     *
     * @param {string} workspace
     * @param {string} request_id
     * @param {{ outcome: 'applied'|'failed', reason: string|null }} verdict
     * @returns {QueueOpResult}
     */
    settleForceFollow(workspace, request_id, verdict) {
      return applyUnconditional(workspace, (next) => {
        const record = next.force_requests[request_id];
        if (!record?.follow) {
          return false;
        }
        delete record.follow;
        record.outcome = verdict.outcome;
        if (verdict.reason !== null) {
          const step = 'merge:pr';
          record.failure = { step, reason: verdict.reason };
          // The history has the line of the start. This end gets its own.
          record.history = null;
          record.steps = record.steps.map((item) =>
            item.step === step
              ? { step, result: 'failed', reason: String(verdict.reason) }
              : item
          );
        }
        return true;
      });
    },

    /**
     * One attempt record, wherever it now lives (§7).
     *
     * The LIVE queue is consulted first. The two locations are normally
     * exclusive — a record is removed from the queue in the same write that
     * makes its file durable — but a crash between the file write and that
     * persist leaves both, and then the queue's copy is the newer truth, which
     * is the same rule {@link readAttemptsForBead} dedupes by.
     *
     * @param {string} workspace
     * @param {string} bead_id
     * @param {string} attempt_id
     * @returns {Attempt|null}
     */
    readAttempt(workspace, bead_id, attempt_id) {
      const live = ensureLoaded(workspace).attempts[attempt_id];
      if (live && live.bead_id === bead_id) {
        return clone(live);
      }
      return readTransferredAttempt(workspace, bead_id, attempt_id);
    },
    retainRoleEvidence,

    /**
     * Every attempt of one bead: the live queue's rows plus the transferred
     * records, deduped by `attempt_id` with the live row winning. Oldest first,
     * by the time the attempt started.
     *
     * @param {string} workspace
     * @param {string} bead_id
     * @param {boolean} [strict]
     * @returns {Attempt[]}
     */
    readAttemptsForBead(workspace, bead_id, strict = false) {
      /** @type {Map<string, Attempt>} */
      const by_id = new Map();
      for (const record of readTransferredAttempts(
        workspace,
        bead_id,
        strict
      )) {
        by_id.set(record.attempt_id, record);
      }
      for (const attempt of Object.values(ensureLoaded(workspace).attempts)) {
        if (attempt.bead_id === bead_id) {
          by_id.set(attempt.attempt_id, clone(attempt));
        }
      }
      return [...by_id.values()].sort((left, right) => {
        const left_at = left.started_at ?? left.finished_at ?? 0;
        const right_at = right.started_at ?? right.finished_at ?? 0;
        return (
          left_at - right_at || left.attempt_id.localeCompare(right.attempt_id)
        );
      });
    },

    /**
     * Transferred records the one-time observation backfill still owes a
     * transcript read: terminal, unchecked, with a session id, no observation,
     * and no live queue row (the live row is the backfill's other half).
     *
     * @param {string} workspace
     * @returns {Array<{ bead_id: string, attempt_id: string }>}
     */
    transferredObservationBackfill(workspace) {
      /** @type {string[]} */
      let bead_ids = [];
      try {
        bead_ids = fs
          .readdirSync(beadsRootDir(workspace), { withFileTypes: true })
          .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
          .map((entry) => entry.name);
      } catch {
        return [];
      }
      const live = ensureLoaded(workspace).attempts;
      /** @type {Array<{ bead_id: string, attempt_id: string }>} */
      const out = [];
      for (const bead_id of bead_ids) {
        for (const record of readTransferredAttempts(workspace, bead_id)) {
          if (
            !live[record.attempt_id] &&
            !record.observation_checked &&
            typeof record.session_id === 'string' &&
            typeof record.status === 'string' &&
            TERMINAL_ATTEMPT_STATUSES.has(record.status) &&
            !hasSessionObservation(record)
          ) {
            out.push({ bead_id, attempt_id: record.attempt_id });
          }
        }
      }
      return out;
    },

    /**
     * Run the one-time transcript backfill on one transferred record and write
     * it back with `observation_checked`, recording `observation_missing` once
     * when the transcript yields nothing.
     *
     * @param {string} workspace
     * @param {{ bead_id: string, attempt_id: string }} input
     * @returns {boolean} Whether the record was rewritten.
     */
    backfillTransferredObservation(workspace, input) {
      const { bead_id, attempt_id } = input;
      const record = readTransferredAttempt(workspace, bead_id, attempt_id);
      if (
        !record ||
        ensureLoaded(workspace).attempts[attempt_id] ||
        record.observation_checked
      ) {
        return false;
      }
      const observed = readTerminalObservation(record);
      const next = makeAttempt({
        ...record,
        ...observed.patch,
        observation_checked: true,
        attempt_id,
        bead_id
      });
      if (!writeAttemptRecord(workspace, next)) {
        return false;
      }
      if (!hasSessionObservation(next) && !next.model_observations?.length) {
        appendTimeline(workspace, {
          seq: 0,
          bead_id,
          attempt_id,
          kind: 'observation_missing',
          summary: '실행 관측 기록 없음',
          reason: observed.cause || 'file_missing'
        });
      }
      return true;
    },

    /**
     * Restore the pre-restart ON intent after workspace recovery.
     *
     * @param {string} workspace
     * @returns {QueueOpResult}
     */
    restoreAutoAdvanceAfterRestart(workspace) {
      return applyUnconditional(workspace, (next) => {
        if (!canRestoreAutoAdvance(next)) {
          return false;
        }
        next.auto_advance = true;
        return true;
      });
    },

    /**
     * @param {string} workspace
     * @param {{expected_revision:number,placement_strategy:PlacementStrategy,finishBatch?:(next:Queue)=>boolean}} input
     */
    setPlacementStrategy(workspace, input) {
      return applyPlacement(workspace, input.expected_revision, (next) => {
        if (!isPlacementStrategy(input.placement_strategy)) {
          return false;
        }
        next.placement_strategy = input.placement_strategy;
        return input.finishBatch?.(next) ?? true;
      });
    },

    /**
     * Place a bead into a waiting lane at an index, removing it from every
     * other lane (single-membership invariant). CAS-guarded. `lane` names the
     * parallel lane (`'parallel'`, or absent for stale clients) or an active
     * serial lane (`'s1'`..); an unknown lane or a slot beyond the configured
     * count is REJECTED without a write. An automatic placement
     * (`auto_position`, or a follow-up accepted from one) instead opens the
     * missing lanes up to the one it names, in the same write as the seat.
     *
     * @param {string} workspace
     * @param {{ expected_revision: number, bead_id: string, handoff?:string, lane?: string, index?: number, request_origin?: RequestEvidence, followup_generation?:number, blocks_edges?: { blocker: string, blockee: string }[], waits?: { blocker: string, blockee: string }[], append_only?: boolean, auto_position?: boolean, placement_strategy?: PlacementStrategy, authoring?: AuthoringVerification, resolve_opening_id?: string,finishBatch?:(next:Queue)=>boolean }} input
     * @returns {QueueOpResult}
     */
    place(workspace, input) {
      const { expected_revision, bead_id, lane, index } = input;
      /** @type {string|null} */
      let reason = null;
      const result = applyPlacement(workspace, expected_revision, (next) => {
        const seats = serialSeats(next);
        const request = Object.hasOwn(next.followup_requests, bead_id)
          ? next.followup_requests[bead_id]
          : null;
        if (input.followup_generation !== undefined) {
          if (
            request?.state !== 'pending' ||
            request.accepted_revision !== input.followup_generation
          ) {
            return false;
          }
          if (
            request.premises !==
            followupPremises(
              next,
              request.lane,
              request.index,
              bead_id,
              input.blocks_edges || []
            )
          ) {
            settleFollowup(next, bead_id, 'changed');
            return true;
          }
        }
        if (typeof bead_id !== 'string' || bead_id.length === 0) {
          return false;
        }
        if (
          humanWaitBlocked(workspace, bead_id) ||
          hasActiveDiscardOperation(next, bead_id)
        ) {
          return false;
        }
        if (
          input.auto_position ||
          (input.followup_generation !== undefined && request?.auto_selection)
        ) {
          openRequestedLane(next, lane);
        }
        const previous = waitingLaneEntries(next, lane);
        if (
          previous === null ||
          (input.auto_position &&
            (activeBeadIds(next).has(bead_id) || handoffSeat(next, bead_id)))
        ) {
          return false;
        }
        if (
          !applyPreviewStrategy(
            next,
            input.placement_strategy,
            !!input.append_only || !!input.auto_position
          )
        ) {
          return false;
        }
        const expected = input.append_only
          ? [...previous.map((row) => row.bead_id), bead_id]
          : null;
        if (
          expected &&
          (index !== previous.length ||
            activeBeadIds(next).has(bead_id) ||
            next.queue.some((row) => row.bead_id === bead_id) ||
            next.serial_lanes.some((serial) =>
              serial.entries.some((row) => row.bead_id === bead_id)
            ))
        ) {
          return false;
        }
        const already_waiting =
          next.queue.some((row) => row.bead_id === bead_id) ||
          next.serial_lanes.some((serial) =>
            serial.entries.some((row) => row.bead_id === bead_id)
          );
        const record = next.session_handoffs[bead_id];
        if (input.handoff !== undefined) {
          if (
            input.handoff !== bead_id ||
            already_waiting ||
            !record?.steps.includes('open') ||
            next.revision !== expected_revision ||
            activeBeadIds(next).has(bead_id)
          ) {
            return false;
          }
          record.steps.push('placed');
        } else if (record && !record.steps.includes('placed')) {
          return false;
        }
        removeFromLanes(next, bead_id, already_waiting);
        const arr = /** @type {QueueEntry[]} */ (
          waitingLaneEntries(next, lane)
        );
        const added_at = now();
        arr.splice(
          clampIndex(index ?? arr.length, arr.length),
          0,
          makeQueueEntry(bead_id, added_at)
        );
        rebindLineageLane(
          next,
          bead_id,
          serialLaneIndex(lane) === null ? null : String(lane)
        );
        applyLaneBlocksOrder(next, lane, input.blocks_edges);
        if (!settleLaneWaits(seats, next, lane, [bead_id], input.waits)) {
          reason = 'dependency_conflict';
          return false;
        }
        if (
          expected &&
          waitingLaneEntries(next, lane)?.some(
            (row, i) => row.bead_id !== expected[i]
          )
        ) {
          return false;
        }
        settleFollowup(next, bead_id, 'consumed');
        if (request) {
          request.recovered_seat =
            input.followup_generation === request.accepted_revision;
          request.seat = {
            lane: lane || 'parallel',
            index: (waitingLaneEntries(next, lane) || []).findIndex(
              (row) => row.bead_id === bead_id
            )
          };
        }
        if (input.resolve_opening_id) {
          next.resolve_placements[input.resolve_opening_id] = bead_id;
        }
        if (input.authoring) {
          next.authoring_placements[bead_id] = input.authoring;
        }
        recordRequestOrigin(next, bead_id, input.request_origin, added_at);
        return input.finishBatch?.(next) ?? true;
      });
      return reason === null ? result : { ...result, reason };
    },

    /**
     * Explicit relocation uses the exact queue revision, including changes
     * which would be harmless to a recomputed placement recommendation.
     *
     * @param {string} workspace
     * @param {import('../../app/utils/placement/relocation.js').Relocation} input
     * @param {{blocker:string,blockee:string}[]} edges
     * @param {Set<string>} stale
     * @param {{blocker:string,blockee:string}[]} [waits] - Waits outside this
     * queue's serial lanes.
     */
    relocate(workspace, input, edges, stale, waits = []) {
      const { members, lane, expected_revision } = input;
      const ids = members.map((m) => m.bead_id);
      const selected = new Set(ids);
      const serial = lane === 'parallel' ? null : lane;
      const live = members.filter((m) => m.from === 'running');
      const waiting = members.filter((m) => m.from !== 'running');
      let reason = 'source_changed';
      let bead_ids = ids;
      /** @param {string} why
       * @param {string[]} [related] */
      function reject(why, related = ids) {
        reason = why;
        bead_ids = related;
        return false;
      }
      const result = applyMutation(workspace, expected_revision, (next) => {
        const seats = serialSeats(next);
        const target = waitingLaneEntries(next, lane);
        if (!target || selected.size !== members.length) {
          return reject('lane_invalid');
        }
        const lanes = [
          { id: 'parallel', entries: next.queue },
          ...next.serial_lanes
        ];
        const attempts = Object.values(next.attempts);
        const running = attempts.filter((a) => a.status === 'running');
        const holders = [...running, ...next.pr_wait];
        const orders = waitingOrders(lanes, holders);
        const facts = laneHoldFacts(next);
        const holds = laneHolds(next);
        const active = activeBeadIds(next, facts);
        const rows = new Map(
          lanes.flatMap((l) =>
            l.entries.map((e) => /** @type {const} */ ([e.bead_id, e]))
          )
        );
        const moving = new Set(ids);
        /** @type {Set<string>} */
        const transferring = new Set();
        for (const member of members) {
          const id = member.bead_id;
          if (
            hasActiveDiscardOperation(next, id) ||
            next.pr_wait.some((e) => e.bead_id === id)
          ) {
            return reject('source_changed', [id]);
          }
          const own = attempts.filter((a) => a.bead_id === id);
          const leaves = own.filter((a) => attemptHoldsSerialLane(a, facts));
          if (member.from === 'running') {
            const current = next.attempts[member.attempt_id];
            if (
              !current ||
              current.bead_id !== id ||
              current.status !== 'running' ||
              !isImplementationSource(current) ||
              current.external_conflict ||
              (current.serial_lane_id ?? 'parallel') !== member.lane ||
              own.filter((a) => a.status === 'running').length !== 1 ||
              !leaves.includes(current) ||
              facts.latest_implementation.get(id) !== current ||
              !orders.has(member.lane) ||
              (rows.has(id) &&
                !waitingLaneEntries(next, member.lane)?.some(
                  (row) => row.bead_id === id
                ))
            ) {
              return reject('source_changed', [id]);
            }
            if (member.lane === lane) {
              moving.delete(id);
            }
          } else if (member.from === 'waiting') {
            if (
              orders.get(member.lane)?.[member.index] !== id ||
              active.has(id)
            ) {
              return reject('source_changed', [id]);
            }
          } else if (
            rows.has(id) ||
            active.has(id) ||
            leaves.length ||
            humanWaitBlocked(workspace, id)
          ) {
            return reject('source_changed', [id]);
          }
          if (
            leaves.length > 1 ||
            leaves.some(
              (a) =>
                !isImplementationSource(a) ||
                (member.from !== 'new' &&
                  (a.serial_lane_id ?? 'parallel') !== member.lane)
            )
          ) {
            return reject('source_changed', [id]);
          }
          for (const leaf of leaves) {
            const lineage = serialLineageId(leaf) || id;
            transferring.add(lineage);
            const mixed = holds.find(
              (h) =>
                h.bead_id !== id &&
                (h.lineage_id === lineage || h.lane_id === leaf.serial_lane_id)
            );
            if (mixed) {
              return reject('lane_occupied', [id, mixed.bead_id]);
            }
          }
        }
        if (serial && live.length > 1) {
          return reject(
            'already_running_together',
            live.map((m) => m.bead_id)
          );
        }
        const order = (orders.get(lane) || []).filter(
          (id) => !selected.has(id)
        );
        const index = input.index ?? 0;
        if (index > order.length) {
          return reject('index_invalid');
        }
        order.splice(index, 0, ...waiting.map((m) => m.bead_id));
        const unchanged =
          members.every((m) => m.from !== 'new' && m.lane === lane) &&
          isDeepStrictEqual(order, orders.get(lane));
        if (unchanged) {
          return reject('unchanged');
        }
        // The scheduler holds these leases across awaits until the durable
        // attempt takes over. No await separates this check and persist.
        for (const launch of laneLaunches(workspace).values()) {
          if (
            selected.has(launch.bead_id) ||
            selected.has(launch.lineage_id) ||
            transferring.has(launch.lineage_id) ||
            (serial &&
              launch.serial_lane_id === serial &&
              (transferring.size || index === 0))
          ) {
            return reject('lane_occupied', [
              ...new Set([...ids, launch.bead_id])
            ]);
          }
        }
        const positions = new Map(
          (serial ? [...live.map((m) => m.bead_id), ...order] : ids).map(
            (id, i) => /** @type {const} */ ([id, i])
          )
        );
        for (const { blocker, blockee } of edges) {
          const first = positions.get(blocker);
          const second = positions.get(blockee);
          if (first !== undefined && second !== undefined && first >= second) {
            return reject('dependency_conflict', [blocker, blockee]);
          }
        }
        for (const source of lanes) {
          for (let i = source.entries.length - 1; i >= 0; i--) {
            if (moving.has(source.entries[i].bead_id)) {
              source.entries.splice(i, 1);
            }
          }
        }
        const at = now();
        for (const member of members) {
          const id = member.bead_id;
          if (member.from === 'new') {
            if (stale.has(id)) {
              next.admission[id] = {
                reason: 'spec_review_stale',
                stale: true,
                at
              };
            } else {
              delete next.admission[id];
            }
          }
          if (moving.has(id)) {
            rebindLineageLane(next, id, serial);
          }
          settleFollowup(next, id, 'consumed');
        }
        // Never create a waiting row for a rowless launch. A retained live
        // row precedes the first waiting index, including on a serial lane.
        const retained = live.flatMap((m) =>
          moving.has(m.bead_id) ? (rows.get(m.bead_id) ?? []) : []
        );
        target.unshift(...retained);
        const following = order[index + waiting.length];
        const insert =
          following === undefined
            ? target.length
            : target.findIndex((e) => e.bead_id === following);
        target.splice(
          insert,
          0,
          ...waiting.map(
            (m) => rows.get(m.bead_id) ?? makeQueueEntry(m.bead_id, at)
          )
        );
        if (serial) {
          const occupants = laneHolds(next).filter((h) => h.lane_id === serial);
          if (
            occupants.some((h) => selected.has(h.bead_id)) &&
            new Set(occupants.map((h) => h.bead_id)).size > 1
          ) {
            return reject('lane_occupied', [
              ...new Set(occupants.map((h) => h.bead_id))
            ]);
          }
        }
        // The user named every seat, so there is no order left to correct.
        const stuck = mutualWait(seats, serialSeats(next), waits);
        if (stuck) {
          return reject('dependency_conflict', [stuck.blocker, stuck.blockee]);
        }
        return true;
      });
      return {
        ...result,
        reason: result.conflict ? 'revision_changed' : reason,
        bead_ids
      };
    },

    /**
     * Replace the waiting lanes in one exact-revision write.
     *
     * @param {string} workspace
     * @param {{expected_revision:number,layout:Record<string,string[]>,pins:Record<string,{lane:string,index:number}>,added:string[], stale?:string[],placement_strategy?:PlacementStrategy,waits?:{blocker:string,blockee:string}[],finishBatch?:(next:Queue)=>boolean}} input
     */
    replan(workspace, input) {
      const { expected_revision } = input;
      /** @type {string|null} */
      let reason = null;
      const result = applyMutation(workspace, expected_revision, (next) => {
        const seats = serialSeats(next);
        if (!applyPreviewStrategy(next, input.placement_strategy, true)) {
          return false;
        }
        const { layout, pins, added } = input;
        const ids = Object.values(layout).flat();
        const unique = new Set(ids);
        /** @type {Map<string,QueueEntry>} */
        const existing = new Map();
        /** @type {Map<string,string>} */
        const source_lane = new Map();
        const lanes = [
          { id: 'parallel', entries: next.queue },
          ...next.serial_lanes
        ];
        const facts = laneHoldFacts(next);
        const active = activeBeadIds(next, facts);
        for (const attempt of Object.values(next.attempts)) {
          if (
            isImplementationAttempt(attempt) &&
            attemptHoldsSerialLane(attempt, facts)
          ) {
            active.add(attempt.bead_id);
          }
        }
        if (
          added.some((id) => humanWaitBlocked(workspace, id)) ||
          unique.size !== ids.length ||
          Object.keys(layout).some(
            (lane) => lane !== 'parallel' && !/^s[1-5]$/.test(lane)
          )
        ) {
          return false;
        }
        for (const lane of lanes) {
          if (!Array.isArray(layout[lane.id])) {
            return false;
          }
          for (const [index, row] of lane.entries.entries()) {
            const id = row.bead_id;
            existing.set(id, row);
            source_lane.set(id, lane.id);
            if (
              !unique.has(id) ||
              (active.has(id) && layout[lane.id][index] !== id)
            ) {
              return false;
            }
          }
        }
        for (const [id, pin] of Object.entries(pins)) {
          if (
            waitingLaneEntries(next, pin.lane)?.[pin.index]?.bead_id !== id ||
            layout[pin.lane]?.[pin.index] !== id
          ) {
            return false;
          }
        }
        const additions = new Set(added);
        if (
          ids.some(
            (id) => !existing.has(id) && (!additions.has(id) || active.has(id))
          ) ||
          added.some((id) => !unique.has(id) || existing.has(id))
        ) {
          return false;
        }
        const count = Math.max(
          next.serial_lane_count,
          ...Object.keys(layout)
            .filter((id) => id !== 'parallel')
            .map((id) => Number(id.slice(1)))
        );
        for (const id of added) {
          removeFromLanes(next, id);
          if (input.stale?.includes(id)) {
            next.admission[id] = {
              reason: 'spec_review_stale',
              stale: true,
              at: now()
            };
          } else {
            delete next.admission[id];
          }
        }
        growSerialLanes(next, count);
        for (const [lane, order] of Object.entries(layout)) {
          const entries = order.map(
            (id) => existing.get(id) || makeQueueEntry(id, now())
          );
          for (const id of order) {
            settleFollowup(next, id, 'consumed');
            if (!active.has(id) && lane !== source_lane.get(id)) {
              rebindLineageLane(next, id, lane === 'parallel' ? null : lane);
            }
          }
          if (lane === 'parallel') {
            next.queue = entries;
          } else {
            next.serial_lanes[Number(lane.slice(1)) - 1].entries = entries;
          }
        }
        if (mutualWait(seats, serialSeats(next), input.waits || [])) {
          reason = 'dependency_conflict';
          return false;
        }
        return input.finishBatch?.(next) ?? true;
      });
      return reason === null ? result : { ...result, reason };
    },

    /**
     * Reorder a bead within one waiting lane. CAS-guarded. A bead absent from
     * the named lane is REJECTED — cross-lane moves go through {@link place}.
     *
     * @param {string} workspace
     * @param {{ expected_revision: number, bead_id: string, lane?: string, to_index: number, blocks_edges?: { blocker: string, blockee: string }[], waits?: { blocker: string, blockee: string }[] }} input
     * @returns {QueueOpResult}
     */
    reorder(workspace, input) {
      const { expected_revision, bead_id, lane, to_index } = input;
      /** @type {string|null} */
      let reason = null;
      const result = applyPlacement(workspace, expected_revision, (next) => {
        const seats = serialSeats(next);
        if (hasActiveDiscardOperation(next, bead_id)) {
          return false;
        }
        const arr = waitingLaneEntries(next, lane);
        if (arr === null) {
          return false;
        }
        const from = arr.findIndex((e) => e.bead_id === bead_id);
        if (from < 0) {
          return false;
        }
        const [entry] = arr.splice(from, 1);
        arr.splice(clampIndex(to_index, arr.length), 0, entry);
        applyLaneBlocksOrder(next, lane, input.blocks_edges);
        if (!settleLaneWaits(seats, next, lane, [bead_id], input.waits)) {
          reason = 'dependency_conflict';
          return false;
        }
        return true;
      });
      return reason === null ? result : { ...result, reason };
    },

    /**
     * Resize the fixed serial-lane set (UI-04vo §1). CAS-guarded. Truncated
     * lanes RETURN their waiting entries to the parallel tail in lane order —
     * shrinking never loses beads. Active lineages are untouched: occupancy
     * lives on attempts, not on waiting entries.
     *
     * @param {string} workspace
     * @param {{ expected_revision: number, count: unknown }} input
     * @returns {QueueOpResult}
     */
    setSerialLaneCount(workspace, input) {
      const { expected_revision, count } = input;
      return applyPlacement(workspace, expected_revision, (next) => {
        const value = normalizeSerialLaneCount(count);
        if (value === null) {
          return false;
        }
        if (value < next.serial_lanes.length) {
          const removed = next.serial_lanes.slice(value);
          next.serial_lanes = next.serial_lanes.slice(0, value);
          for (const lane of removed) {
            next.queue.push(...lane.entries);
          }
        }
        growSerialLanes(next, value);
        next.serial_lane_count = value;
        return true;
      });
    },

    /**
     * Move an analysis-recommended group into one serial lane in a SINGLE CAS
     * (UI-04vo §9). All-or-nothing by construction: every membership,
     * activity, lane, and size check runs on the same clone the write lands
     * on, and one failure rejects the whole mutation without a revision bump —
     * there is no partial application and no second write to undo.
     *
     * Placement appends after the lane's existing entries in submit order, and
     * the blocks correction ({@link orderLaneByBlocks}) is the FINAL order:
     * a user-submitted sequence never overrides a hard dependency.
     *
     * @param {string} workspace
     * @param {{ expected_revision: number, lane: string, ordered_bead_ids: string[], blocks_edges?: { blocker: string, blockee: string }[] }} input
     * @returns {QueueOpResult & { reason?: string }}
     */
    applySerialGroup(workspace, input) {
      const { expected_revision, lane, ordered_bead_ids } = input;
      /** @type {string|null} */
      let reason = null;
      const result = applyMutation(workspace, expected_revision, (next) => {
        const index = serialLaneIndex(lane);
        if (index === null || index >= next.serial_lane_count) {
          reason = 'lane_invalid';
          return false;
        }
        if (!Array.isArray(ordered_bead_ids) || ordered_bead_ids.length < 2) {
          reason = 'group_size';
          return false;
        }
        if (new Set(ordered_bead_ids).size !== ordered_bead_ids.length) {
          reason = 'duplicate_member';
          return false;
        }
        const active = activeBeadIds(next);
        for (const bead_id of ordered_bead_ids) {
          const queued =
            next.queue.some((e) => e.bead_id === bead_id) ||
            next.serial_lanes.some((entry_lane) =>
              entry_lane.entries.some((e) => e.bead_id === bead_id)
            );
          if (!queued) {
            reason = 'member_absent';
            return false;
          }
          if (active.has(bead_id)) {
            reason = 'member_active';
            return false;
          }
        }
        const added_at = now();
        for (const bead_id of ordered_bead_ids) {
          removeFromLanes(next, bead_id, true);
          settleFollowup(next, bead_id, 'consumed');
        }
        const target = next.serial_lanes[index];
        for (const bead_id of ordered_bead_ids) {
          target.entries.push(makeQueueEntry(bead_id, added_at));
          rebindLineageLane(next, bead_id, String(lane));
        }
        applyLaneBlocksOrder(next, lane, input.blocks_edges);
        return true;
      });
      return reason === null ? result : { ...result, reason };
    },

    /**
     * Add a group of beads that are NOT in the queue yet to one serial lane in
     * a SINGLE CAS (UI-ruwu §3) — the add-mode sibling of
     * {@link applySerialGroup}, which only reorders members already queued.
     *
     * All-or-nothing on the clone the write lands on: a lane that is not an
     * active serial lane, fewer than two or duplicate ids, or ANY member that
     * is already queued or doing work (it may have been placed concurrently)
     * rejects the whole mutation without a revision bump. Members append after
     * the lane's existing entries in submit order, and the blocks correction
     * ({@link orderLaneByBlocks}) is the FINAL order. A member sitting in the
     * `done` lane is re-queued exactly as a single {@link place} would.
     *
     * @param {string} workspace
     * @param {{ expected_revision: number, lane: string, ordered_bead_ids: string[], blocks_edges?: { blocker: string, blockee: string }[], waits?: { blocker: string, blockee: string }[] }} input
     * @returns {QueueOpResult & { reason?: string }}
     */
    placeSerialGroup(workspace, input) {
      const { expected_revision, lane, ordered_bead_ids } = input;
      /** @type {string|null} */
      let reason = null;
      const result = applyPlacement(workspace, expected_revision, (next) => {
        const seats = serialSeats(next);
        const index = serialLaneIndex(lane);
        if (index === null || index >= next.serial_lane_count) {
          reason = 'lane_invalid';
          return false;
        }
        if (!Array.isArray(ordered_bead_ids) || ordered_bead_ids.length < 2) {
          reason = 'group_size';
          return false;
        }
        if (new Set(ordered_bead_ids).size !== ordered_bead_ids.length) {
          reason = 'duplicate_member';
          return false;
        }
        const active = activeBeadIds(next);
        for (const bead_id of ordered_bead_ids) {
          const queued =
            next.queue.some((e) => e.bead_id === bead_id) ||
            next.serial_lanes.some((entry_lane) =>
              entry_lane.entries.some((e) => e.bead_id === bead_id)
            );
          if (queued || active.has(bead_id)) {
            reason = 'member_present';
            return false;
          }
        }
        const added_at = now();
        for (const bead_id of ordered_bead_ids) {
          removeFromLanes(next, bead_id);
          settleFollowup(next, bead_id, 'consumed');
        }
        const target = next.serial_lanes[index];
        for (const bead_id of ordered_bead_ids) {
          target.entries.push(makeQueueEntry(bead_id, added_at));
          rebindLineageLane(next, bead_id, String(lane));
        }
        applyLaneBlocksOrder(next, lane, input.blocks_edges);
        if (
          !settleLaneWaits(seats, next, lane, ordered_bead_ids, input.waits)
        ) {
          reason = 'dependency_conflict';
          return false;
        }
        return true;
      });
      return reason === null ? result : { ...result, reason };
    },

    /**
     * Seat one placement bundle in a serial lane in a SINGLE CAS (UI-blx2
     * §3.4): bind at most one lane-less occupant to the lane, move or add the
     * steps in order, then apply the blocks correction. The lane is the
     * caller's; nothing here judges which lane suits a bead (ADR UI-hf8v).
     *
     * All-or-nothing on the clone the write lands on, like
     * {@link applySerialGroup}: one failed check rejects the whole mutation
     * without a revision bump and names it in `reason`:
     *
     *   - `lane_invalid`: not an active serial lane (with `auto_position` the
     *     missing lanes up to `s5` are opened in this same write instead);
     *   - `malformed`: `binds`/`steps` are not the documented arrays;
     *   - `group_size`: no step; `binds_size`: more than one bind;
     *   - `duplicate_member`: an id named twice across binds and steps;
     *   - `discard_active`: a member has a discard in flight;
     *   - `bind_holds_lane`: the bind bead already holds a serial lane;
     *   - `bind_not_holdable`: the bind bead has neither an implementation
     *     attempt that {@link attemptHoldsSerialLane} would let hold a lane nor
     *     an unshelved `pr_wait` entry;
     *   - `lane_occupied`: with a bind, the lane is held by another lineage —
     *     two holders would fence each other's continuations;
     *   - `member_active`: a step bead is doing work (a non-terminal attempt or
     *     a `pr_wait` entry);
     *   - `member_occupant`: a step bead has an implementation attempt that
     *     holds — or, stamped with the lane, would hold — a serial lane (a
     *     latest failed, `retry_wait` or `parked` record): seating it would add
     *     a second holder;
     *   - `dependency_conflict`: the seating would make beads wait on each
     *     other whatever order the steps take (UI-ua50).
     *
     * Writes: the bind lineage's non-releasing implementation attempts and its
     * `pr_wait` entry take the lane; each step leaves every other array and is
     * inserted at its `index`, counted among the lane's entries at that moment
     * WITHOUT the bound bead's own row (earlier steps included), with its
     * lineage rebound as {@link place} does; then the blocks correction. A
     * waiting row the bound bead left behind goes to the lane's front LAST, so
     * the holder stands ahead of every waiting row whatever the indices say
     * (the {@link rebindLineageLane} invariant: seat and occupancy agree).
     *
     * @param {string} workspace
     * @param {{ expected_revision: number, lane: string, binds: string[], steps: Array<{ bead_id: string, index: number }>, requested_step?: RequestedStep, blocks_edges?: { blocker: string, blockee: string }[], waits?: { blocker: string, blockee: string }[], append_only?: boolean, auto_position?: boolean, placement_strategy?: PlacementStrategy, authoring?: AuthoringVerification, shared_placement_id?:string,finishBatch?:(next:Queue)=>boolean }} input
     * @returns {QueueOpResult & { reason?: string }}
     */
    placeBundle(workspace, input) {
      const { expected_revision, lane } = input;
      /** @type {string|null} */
      let reason = null;
      const result = applyPlacement(workspace, expected_revision, (next) => {
        const seats = serialSeats(next);
        const parallel = lane === 'parallel' && !!input.auto_position;
        if (input.auto_position) {
          openRequestedLane(next, lane);
        }
        const previous = waitingLaneEntries(next, lane);
        if (!previous || (!parallel && serialLaneIndex(lane) === null)) {
          reason = 'lane_invalid';
          return false;
        }
        const binds = Array.isArray(input.binds) ? input.binds : null;
        const steps = Array.isArray(input.steps) ? input.steps : null;
        if (
          binds === null ||
          steps === null ||
          binds.some((id) => typeof id !== 'string' || id.length === 0) ||
          steps.some(
            (step) =>
              !step ||
              typeof step.bead_id !== 'string' ||
              step.bead_id.length === 0
          )
        ) {
          reason = 'malformed';
          return false;
        }
        if (steps.length === 0) {
          reason = 'group_size';
          return false;
        }
        if (binds.length > 1) {
          reason = 'binds_size';
          return false;
        }
        const member_ids = [...binds, ...steps.map((step) => step.bead_id)];
        if (
          input.auto_position &&
          (binds.length ||
            member_ids.some(
              (id) =>
                handoffSeat(next, id) ||
                humanWaitBlocked(workspace, id) ||
                next.session_handoffs[id]
            ))
        ) {
          reason = 'member_changed';
          return false;
        }
        if (
          !applyPreviewStrategy(
            next,
            input.placement_strategy,
            !!input.append_only || !!input.auto_position
          )
        ) {
          return false;
        }
        const expected = input.append_only
          ? [...previous.map((row) => row.bead_id), ...member_ids]
          : null;
        if (
          expected &&
          (binds.length > 0 ||
            steps.some((step, i) => step.index !== previous.length + i) ||
            [
              next.queue,
              ...next.serial_lanes.map((serial) => serial.entries)
            ].some((rows) =>
              rows.some((row) => member_ids.includes(row.bead_id))
            ))
        ) {
          reason = 'append_changed';
          return false;
        }
        if (new Set(member_ids).size !== member_ids.length) {
          reason = 'duplicate_member';
          return false;
        }
        if (member_ids.some((id) => hasActiveDiscardOperation(next, id))) {
          reason = 'discard_active';
          return false;
        }
        const facts = laneHoldFacts(next);
        /** @param {string} bead_id */
        const hasHoldableAttempt = (bead_id) =>
          Object.values(next.attempts).some(
            (attempt) =>
              attempt.bead_id === bead_id &&
              isImplementationAttempt(attempt) &&
              attemptHoldsSerialLane(attempt, facts)
          );
        const lane_id = String(lane);
        const bind_id = binds.length === 1 ? binds[0] : null;
        if (bind_id !== null) {
          if (heldSerialLaneOf(next, bind_id) !== null) {
            reason = 'bind_holds_lane';
            return false;
          }
          const unshelved_pr_wait = next.pr_wait.some(
            (entry) =>
              entry.bead_id === bind_id &&
              !Object.hasOwn(next.merge_shelved, bind_id)
          );
          if (!unshelved_pr_wait && !hasHoldableAttempt(bind_id)) {
            reason = 'bind_not_holdable';
            return false;
          }
          /** @type {Set<string>} */
          const bind_lineages = new Set([bind_id]);
          for (const attempt of Object.values(next.attempts)) {
            const lineage =
              attempt.bead_id === bind_id ? serialLineageId(attempt) : null;
            if (lineage !== null) {
              bind_lineages.add(lineage);
            }
          }
          const occupants = activeLaneLineages(next).get(lane_id);
          if (
            occupants &&
            [...occupants].some((lineage) => !bind_lineages.has(lineage))
          ) {
            reason = 'lane_occupied';
            return false;
          }
        }
        const active = activeBeadIds(next, facts);
        for (const step of steps) {
          if (active.has(step.bead_id)) {
            reason = 'member_active';
            return false;
          }
          if (hasHoldableAttempt(step.bead_id)) {
            reason = 'member_occupant';
            return false;
          }
        }
        /** @type {QueueEntry|null} */
        let bound_row = null;
        if (bind_id !== null) {
          rebindLineageLane(next, bind_id, lane_id);
          settleFollowup(next, bind_id, 'consumed');
          for (const entry of next.pr_wait) {
            if (entry.bead_id === bind_id) {
              entry.serial_lane_id = lane_id;
            }
          }
          // Only the WAITING row moves: `removeFromLanes` would also drop the
          // holder's `pr_wait` row, merge turn and shelf.
          bound_row = next.queue.find((e) => e.bead_id === bind_id) || null;
          next.queue = next.queue.filter((e) => e.bead_id !== bind_id);
          for (const serial_lane of next.serial_lanes) {
            bound_row =
              bound_row ||
              serial_lane.entries.find((e) => e.bead_id === bind_id) ||
              null;
            serial_lane.entries = serial_lane.entries.filter(
              (e) => e.bead_id !== bind_id
            );
          }
        }
        const added_at = now();
        const already_waiting = new Set(
          [
            ...next.queue,
            ...next.serial_lanes.flatMap((serial) => serial.entries)
          ].map((row) => row.bead_id)
        );
        for (const step of steps) {
          removeFromLanes(
            next,
            step.bead_id,
            already_waiting.has(step.bead_id)
          );
          settleFollowup(next, step.bead_id, 'consumed');
          const target = /** @type {QueueEntry[]} */ (
            waitingLaneEntries(next, lane)
          );
          target.splice(clampIndex(step.index, target.length), 0, {
            ...makeQueueEntry(step.bead_id, added_at),
            ...(input.shared_placement_id
              ? { shared_placement_id: input.shared_placement_id }
              : {})
          });
          rebindLineageLane(next, step.bead_id, parallel ? null : lane_id);
          if (!already_waiting.has(step.bead_id)) {
            if (input.authoring) {
              next.authoring_placements[step.bead_id] = input.authoring;
            } else if (input.requested_step?.bead_id === step.bead_id) {
              recordRequestOrigin(
                next,
                step.bead_id,
                input.requested_step.request_origin,
                added_at
              );
            }
          }
        }
        applyLaneBlocksOrder(next, lane, input.blocks_edges);
        if (
          !settleLaneWaits(
            seats,
            next,
            lane,
            steps.map((step) => step.bead_id),
            input.waits
          )
        ) {
          reason = 'dependency_conflict';
          return false;
        }
        const target = /** @type {QueueEntry[]} */ (
          waitingLaneEntries(next, lane)
        );
        if (
          input.auto_position &&
          target
            .filter((row) => member_ids.includes(row.bead_id))
            .some((row, i) => row.bead_id !== member_ids[i])
        ) {
          reason = 'selection_order_changed';
          return false;
        }
        if (expected && target.some((row, i) => row.bead_id !== expected[i])) {
          reason = 'append_changed';
          return false;
        }
        if (bound_row !== null) {
          target.unshift(bound_row);
        }
        return input.finishBatch?.(next) ?? true;
      });
      return reason === null ? result : { ...result, reason };
    },

    /**
     * Reapply the authoritative blocks order to one existing serial lane after
     * its dependency graph changes (UI-2gi1 §6.5). Scheduler-owned and non-CAS:
     * the dependency write is already durable outside the queue revision. A
     * cycle or already-correct order persists nothing and does not invalidate
     * client CAS revisions.
     *
     * @param {string} workspace
     * @param {{ lane: string, blocks_edges?: { blocker: string, blockee: string }[] }} input
     * @returns {QueueOpResult & { changed: boolean, cycle: boolean }}
     */
    recalibrateSerialLane(workspace, input) {
      const current = ensureLoaded(workspace);
      const index = serialLaneIndex(input.lane);
      if (index === null || index >= current.serial_lane_count) {
        return {
          ok: false,
          conflict: false,
          queue: exportQueue(workspace, current),
          reason: 'lane_invalid',
          changed: false,
          cycle: false
        };
      }
      const current_order = current.serial_lanes[index].entries.map(
        (entry) => entry.bead_id
      );
      const topo = orderLaneByBlocks(
        current_order,
        Array.isArray(input.blocks_edges) ? input.blocks_edges : []
      );
      if (topo.cycle) {
        return {
          ok: true,
          conflict: false,
          queue: exportQueue(workspace, current),
          changed: false,
          cycle: true
        };
      }
      const changed = topo.order.some(
        (bead_id, position) => bead_id !== current_order[position]
      );
      if (!changed) {
        return {
          ok: true,
          conflict: false,
          queue: exportQueue(workspace, current),
          changed: false,
          cycle: false
        };
      }
      const result = applyUnconditional(workspace, (next) => {
        applyLaneBlocksOrder(next, input.lane, input.blocks_edges);
        return true;
      });
      return { ...result, changed: result.ok, cycle: false };
    },

    /**
     * Set the concurrency cap (worker-phase2 §3). CAS-guarded, mirroring
     * {@link toggleAutoAdvance}. A value that is not an integer ≥ 1 is REJECTED
     * (`ok:false, conflict:false`) without a write, so a malformed client input
     * can never corrupt the stored cap.
     *
     * @param {string} workspace
     * @param {{ expected_revision: number, slots: unknown }} input
     * @returns {QueueOpResult}
     */
    setSlots(workspace, input) {
      const { expected_revision, slots } = input;
      return applyMutation(workspace, expected_revision, (next) => {
        const value = normalizeSlots(slots);
        if (value === null) {
          return false;
        }
        next.slots = value;
        return true;
      });
    },

    /**
     * Toggle the `auto_advance` flag. CAS-guarded. Phase 9 only persists the
     * flag — no execution is dispatched.
     *
     * @param {string} workspace
     * @param {{ expected_revision: number, on: boolean }} input
     * @returns {QueueOpResult}
     */
    toggleAutoAdvance(workspace, input) {
      const { expected_revision, on } = input;
      return applyMutation(workspace, expected_revision, (next) => {
        next.auto_advance = !!on;
        if (!on) {
          delete next.auto_advance_restart_pending;
        }
        return true;
      });
    },

    /**
     * @param {string} workspace
     * @param {{expected_revision: number, enabled: boolean}} input
     */
    setRepoOpsAutoResolve(workspace, input) {
      return applyMutation(workspace, input.expected_revision, (next) => {
        if (typeof input.enabled !== 'boolean') {
          return false;
        }
        next.repo_ops_auto_resolve = input.enabled;
        return true;
      });
    },

    /**
     * @param {string} workspace
     * @param {{expected_revision: number, enabled: boolean}} input
     */
    setSpecAuthoringAutoOpen(workspace, input) {
      return applyMutation(workspace, input.expected_revision, (next) => {
        if (typeof input.enabled !== 'boolean') {
          return false;
        }
        next.spec_authoring_auto_open = input.enabled;
        return true;
      });
    },

    /**
     * Opt this workspace out of (or back into) one DECLARED repository
     * operation kind (UI-lsti §1). A narrow authority: it stores a setting and
     * nothing else. An unknown kind or a non-boolean value is
     * refused WITHOUT a write, so a malformed request never advances the
     * revision that other clients are racing against.
     *
     * @param {string} workspace
     * @param {{ expected_revision: number, kind: 'verify'|'deploy', opted_out: boolean }} input
     * @returns {QueueOpResult}
     */
    setRepoOpsOptOut(workspace, input) {
      return applyMutation(workspace, input.expected_revision, (next) => {
        if (input.kind !== 'verify' && input.kind !== 'deploy') {
          return false;
        }
        if (typeof input.opted_out !== 'boolean') {
          return false;
        }
        next.repo_ops_opt_out = {
          ...next.repo_ops_opt_out,
          [input.kind]: input.opted_out
        };
        return true;
      });
    },

    /**
     * Remove records already appended to the repo-operation archive in one persist.
     * The archive pass selects and appends synchronously before calling this method.
     *
     * @param {string} workspace
     * @param {{ operation_ids: string[] }} input
     * @returns {QueueOpResult}
     */
    removeArchivedRepoOperations(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        let changed = false;
        for (const operation_id of input.operation_ids) {
          if (next.repo_operations[operation_id]?.state === 'succeeded') {
            delete next.repo_operations[operation_id];
            changed = true;
          }
        }
        return changed;
      });
    },

    /**
     * Create or adopt a durable queued operation. This is the write-ahead
     * record the coordinator must receive before it asks the runner to spawn.
     *
     * @param {string} workspace
     * @param {{ operation_id: string, repo_id: string, kind: 'verify'|'deploy'|'job', subjects: { bead_id: string, merged_sha: string }[], effective_base_sha: string, target_base: string, target_sha?: string, target_tree?: string, verify_head_sha?: string, verify_stage?: 'pre_merge'|'post_merge', verify_turn_required?: boolean, verify_wait_timeout_ms?: number, timeout_mode?: 'progress'|'total', timeout_ms?: number, deploy_worktree?: string, script_object_type?: string, script_path?: string, script_mode: string, script_blob_sha: string, attempt_id?: string, source?: 'automatic'|'manual', manual_run_id?: number, manual_request?: string, retry_of?: string, resubmit_id?: string, target?: 'base_only', auto_proceed?: true, force_request?: string, pr_verification?: { bead_id: string, binding: import('./pr-verification-display.js').PrVerificationDisplay } }} input
     * @returns {QueueOpResult}
     */
    ensureRepoOperation(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        if (
          !input.operation_id ||
          !input.repo_id ||
          !isSha(input.effective_base_sha) ||
          !isSha(input.script_blob_sha) ||
          !Array.isArray(input.subjects) ||
          input.subjects.length === 0 ||
          (input.kind !== 'verify' &&
            input.kind !== 'deploy' &&
            input.kind !== 'job')
        ) {
          return false;
        }
        const existing = next.repo_operations[input.operation_id];
        let manual_wait;
        if (input.manual_request) {
          const request = next.manual_deploy_requests.find(
            (row) => row.operation_id === input.manual_request
          );
          if (
            !request ||
            request.repo_id !== input.repo_id ||
            request.execution_id ||
            request.cancelled_at !== undefined ||
            request.failure ||
            input.kind !== 'deploy' ||
            input.source !== 'manual' ||
            existing ||
            input.manual_run_id !== nextExplicitManualRun(next)
          ) {
            return false;
          }
          request.execution_id = input.operation_id;
          manual_wait = deployPressureFields(request);
          next.manual_deploy_seq = input.manual_run_id;
        }
        const display = input.pr_verification;
        const claim =
          display &&
          next.completion_intents[display.bead_id]?.followup_wait?.recheck;
        if (display && claim) {
          const active = activeFollowupRecheck(next, display.bead_id, now());
          if (
            !active ||
            followupBlocked(workspace, display.bead_id, claim.duplicate) ||
            input.kind !== 'verify' ||
            input.target ||
            input.verify_stage !== 'pre_merge' ||
            input.repo_id !== claim.repo_id ||
            input.source === 'manual' ||
            display.binding.pr_number !== claim.pr_number ||
            !sameReverifyPair(display.binding, active.authority.reverify) ||
            input.effective_base_sha !== active.authority.reverify_base_sha ||
            input.target_base !== active.authority.target_base ||
            input.script_path !== active.authority.reverify.script_path ||
            input.script_blob_sha !==
              active.authority.reverify.script_blob_sha ||
            (claim.operation_id !== null &&
              (claim.operation_id !== input.operation_id || !existing)) ||
            (existing &&
              (existing.requested_at < active.authority.granted_at ||
                (existing.followup_authority_id !== claim.authority_id &&
                  (existing.followup_authority_id ||
                    existing.state !== 'succeeded' ||
                    existing.pr_verifications?.[display.bead_id]?.pr_url !==
                      display.binding.pr_url ||
                    existing.pr_verifications[display.bead_id].head_sha !==
                      display.binding.head_sha))))
          ) {
            return false;
          }
          claim.operation_id = input.operation_id;
        }
        if (existing) {
          if (
            existing.repo_id !== input.repo_id ||
            existing.kind !== input.kind ||
            existing.effective_base_sha !==
              input.effective_base_sha.toLowerCase() ||
            existing.script_blob_sha !== input.script_blob_sha.toLowerCase()
          ) {
            return false;
          }
          const uncovered = [];
          for (const subject of input.subjects) {
            if (
              typeof subject.bead_id !== 'string' ||
              !isSha(subject.merged_sha)
            ) {
              return false;
            }
            if (
              !existing.subjects.some(
                (item) =>
                  item.bead_id === subject.bead_id &&
                  item.merged_sha === subject.merged_sha.toLowerCase()
              )
            ) {
              uncovered.push({
                bead_id: subject.bead_id,
                merged_sha: subject.merged_sha.toLowerCase()
              });
            }
          }
          if (
            existing.kind === 'verify' &&
            isSha(input.verify_head_sha) &&
            !existing.verify_head_shas.includes(
              input.verify_head_sha.toLowerCase()
            )
          ) {
            existing.verify_head_shas.push(input.verify_head_sha.toLowerCase());
          }
          if (
            display &&
            ['queued', 'running', 'retry_pending'].includes(existing.state)
          ) {
            const prior = Object.hasOwn(
              existing.pr_verifications ?? {},
              display.bead_id
            )
              ? existing.pr_verifications?.[display.bead_id]
              : null;
            if (
              !prior ||
              (display.binding.at > prior.at &&
                (prior.head_sha !== display.binding.head_sha ||
                  prior.pr_url !== display.binding.pr_url))
            ) {
              existing.pr_verifications = {
                ...existing.pr_verifications,
                [display.bead_id]: display.binding
              };
            }
          }
          if (uncovered.length > 0 && heldWithoutBead(existing)) {
            // Somebody waits for its result again.
            existing.subjects = uncovered;
            existing.dismissed = null;
            return true;
          }
          if (existing.state !== 'queued') {
            return true;
          }
          for (const subject of uncovered) {
            existing.subjects.push({
              bead_id: subject.bead_id,
              merged_sha: subject.merged_sha
            });
          }
          return true;
        }
        const subjects = input.subjects.map((subject) => ({
          bead_id: subject.bead_id,
          merged_sha: subject.merged_sha.toLowerCase()
        }));
        if (
          subjects.some(
            (subject) =>
              typeof subject.bead_id !== 'string' || !isSha(subject.merged_sha)
          )
        ) {
          return false;
        }
        const attempt_id = input.attempt_id || `${input.operation_id}:${now()}`;
        next.repo_operations[input.operation_id] = {
          schema: 1,
          repo_id: input.repo_id,
          kind: input.kind,
          subjects,
          ...(input.kind === 'deploy'
            ? { deploy_order: next.revision + 1 }
            : {}),
          ...(input.manual_request
            ? { manual_request: input.manual_request }
            : {}),
          ...manual_wait,
          ...(display
            ? { pr_verifications: { [display.bead_id]: display.binding } }
            : {}),
          ...(claim ? { followup_authority_id: claim.authority_id } : {}),
          effective_base_sha: input.effective_base_sha.toLowerCase(),
          target_base: input.target_base,
          // A target pinned at PRERECORD time (UI-s582 §3.5). A deploy names the
          // commit its declaration came from, so it must launch at that commit
          // even if the record waits behind another operation while the remote
          // moves.
          target_sha: isSha(input.target_sha)
            ? input.target_sha.toLowerCase()
            : null,
          target_tree: isSha(input.target_tree)
            ? input.target_tree.toLowerCase()
            : null,
          ...(input.kind === 'verify' && input.verify_stage
            ? { verify_stage: input.verify_stage }
            : {}),
          ...(input.kind === 'verify' && input.verify_turn_required
            ? { verify_turn_required: true }
            : {}),
          ...(input.kind !== 'job' && input.timeout_mode && input.timeout_ms
            ? { timeout_mode: input.timeout_mode, timeout_ms: input.timeout_ms }
            : {}),
          ...(input.kind === 'verify' &&
          input.verify_wait_timeout_ms !== undefined
            ? { verify_wait_timeout_ms: input.verify_wait_timeout_ms }
            : {}),
          verify_head_sha: isSha(input.verify_head_sha)
            ? input.verify_head_sha.toLowerCase()
            : null,
          verify_head_shas: isSha(input.verify_head_sha)
            ? [input.verify_head_sha.toLowerCase()]
            : [],
          deploy_worktree:
            typeof input.deploy_worktree === 'string'
              ? input.deploy_worktree
              : null,
          script_object_type: input.script_object_type || 'blob',
          script_path:
            typeof input.script_path === 'string' ? input.script_path : null,
          script_mode: input.script_mode,
          script_blob_sha: input.script_blob_sha.toLowerCase(),
          state: 'queued',
          attempt_id,
          ...(input.kind === 'verify'
            ? { verify_wait_attempt_id: attempt_id }
            : {}),
          requested_at: now(),
          started_at: null,
          finished_at: null,
          process_identity: null,
          log_path: null,
          log_digest: null,
          exit_code: null,
          signal: null,
          failure: null,
          retry: null,
          superseded_by: null,
          ...(typeof input.retry_of === 'string' && input.retry_of.length > 0
            ? { retry_of: input.retry_of }
            : {}),
          ...(input.kind === 'verify' && input.resubmit_id
            ? { resubmit_id: input.resubmit_id }
            : {}),
          ...(input.kind === 'verify' && input.target === 'base_only'
            ? { target: /** @type {const} */ ('base_only') }
            : {}),
          source: input.source === 'manual' ? 'manual' : 'automatic',
          manual_run_id:
            input.source === 'manual' && Number.isInteger(input.manual_run_id)
              ? Number(input.manual_run_id)
              : null,
          ...(input.auto_proceed === true
            ? { auto_proceed: /** @type {const} */ (true) }
            : {}),
          ...(input.force_request
            ? { force_request: input.force_request }
            : {}),
          dismissed: null
        };
        return true;
      });
    },

    /**
     * Keep the invocation in place while the supervisor or deployment lacks
     * terminal proof. This never creates a fresh retry or clears its key.
     *
     * @param {string} workspace
     * @param {{operation_id: string, attempt_id: string, hold: NonNullable<RepoOperation['execution_hold']>, reason: string, exit_code?: number|null, signal?: string|null}} input
     */
    holdRepoOperation(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        const operation = next.repo_operations[input.operation_id];
        if (
          !operation ||
          operation.attempt_id !== input.attempt_id ||
          (operation.state !== 'queued' &&
            operation.state !== 'running' &&
            !(
              operation.state === 'retry_pending' &&
              operation.kind === 'deploy' &&
              input.hold === 'deployment_unconfirmed'
            )) ||
          (operation.execution_hold === input.hold &&
            operation.hold_reason === input.reason)
        ) {
          return false;
        }
        operation.execution_hold = input.hold;
        operation.hold_reason = input.reason;
        if (operation.state !== 'retry_pending') {
          operation.exit_code = input.exit_code ?? null;
          operation.signal = input.signal ?? null;
        }
        return true;
      });
    },

    /**
     * Record that a person asked to stop the running invocation `pid` /
     * `started_at`. Only the coordinator holding the launch lock calls this,
     * after checking the supervisor can receive the cancel signal. A repeat
     * for the same invocation keeps the first request time.
     *
     * @param {string} workspace
     * @param {{operation_id: string, attempt_id: string, repo_id: string, pid: number, started_at: number}} input
     * @returns {QueueOpResult}
     */
    requestRepoOperationCancel(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        const operation = next.repo_operations[input.operation_id];
        if (
          !operation ||
          operation.repo_id !== input.repo_id ||
          operation.state !== 'running' ||
          operation.attempt_id !== input.attempt_id ||
          operation.execution_hold ||
          operation.superseded_by ||
          operation.process_identity?.pid !== input.pid ||
          operation.process_identity?.started_at !== input.started_at ||
          operation.cancel_request
        ) {
          return false;
        }
        operation.cancel_request = {
          at: now(),
          pid: input.pid,
          started_at: input.started_at
        };
        return true;
      });
    },

    /**
     * Settle a requested running cancel once its end is confirmed: a verify
     * whose script group is gone, or a deploy a person checked after its
     * `cancelled:` hold. Never grants a retry; the retry record is kept.
     *
     * @param {string} workspace
     * @param {{operation_id: string, attempt_id: string, exit_code: number|null, signal: string|null, hold_reason?: string, log_digest?: string|null, finished_at?: number}} input
     * @returns {QueueOpResult}
     */
    settleRepoOperationCancelled(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        const operation = next.repo_operations[input.operation_id];
        const held_deploy =
          operation?.kind === 'deploy' &&
          operation.execution_hold === 'deployment_unconfirmed' &&
          typeof input.hold_reason === 'string' &&
          input.hold_reason.startsWith('cancelled:') &&
          operation.hold_reason === input.hold_reason;
        // A verify whose group end was unconfirmed waits in the cleanup hold;
        // the later pass that sees the group gone settles it here. A job only
        // carries a cancel request when a forced request ended it.
        const running_verify =
          (operation?.kind === 'verify' || operation?.kind === 'job') &&
          (!operation.execution_hold ||
            (operation.execution_hold === 'cleanup_unconfirmed' &&
              (operation.hold_reason === 'group_exit_unconfirmed' ||
                (input.hold_reason !== undefined &&
                  operation.hold_reason === input.hold_reason))));
        if (
          !operation ||
          operation.attempt_id !== input.attempt_id ||
          operation.state !== 'running' ||
          !operation.cancel_request ||
          operation.superseded_by ||
          !(held_deploy || running_verify)
        ) {
          return false;
        }
        operation.state = 'cancelled';
        operation.cancellation_reason = 'user_request';
        operation.exit_code = Number.isInteger(input.exit_code)
          ? input.exit_code
          : null;
        operation.signal =
          typeof input.signal === 'string' ? input.signal : null;
        operation.log_digest = input.log_digest ?? operation.log_digest;
        operation.finished_at = Number.isFinite(input.finished_at)
          ? Number(input.finished_at)
          : now();
        operation.process_identity = null;
        delete operation.execution_hold;
        delete operation.hold_reason;
        delete operation.deploy_launch_requested_at;
        return true;
      });
    },

    /**
     * Hold a verify whose check never got a seat until a person runs it again
     * ({@link heldForSeat}). Nothing ran, so it settles no verdict and leaves
     * the retry record as it was.
     *
     * @param {string} workspace
     * @param {{operation_id: string, attempt_id: string, log_digest: string|null, finished_at: number}} input
     * @returns {QueueOpResult}
     */
    holdRepoOperationForSeat(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        const operation = next.repo_operations[input.operation_id];
        if (
          operation?.kind !== 'verify' ||
          operation.attempt_id !== input.attempt_id ||
          operation.state !== 'running' ||
          operation.cancel_request ||
          operation.superseded_by
        ) {
          return false;
        }
        operation.state = 'cancelled';
        operation.cancellation_reason = SEAT_WAIT_EXPIRED;
        operation.exit_code = 124;
        operation.signal = null;
        operation.log_digest = input.log_digest ?? operation.log_digest;
        operation.finished_at = input.finished_at;
        operation.process_identity = null;
        delete operation.patched;
        delete operation.execution_hold;
        delete operation.hold_reason;
        return true;
      });
    },

    /**
     * A checked deployment is a terminal failure. Do not enter the automatic
     * retry ladder or replace evidence left by the previous invocation.
     *
     * @param {string} workspace
     * @param {{operation_id: string, attempt_id: string, repo_id: string, target_sha: string, hold_reason: string, failure: NonNullable<RepoOperation['failure']>, log_digest?: string|null, finished_at?: number}} input
     */
    confirmDeploymentFailure(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        const operation = next.repo_operations[input.operation_id];
        if (
          !operation ||
          operation.kind !== 'deploy' ||
          operation.repo_id !== input.repo_id ||
          operation.attempt_id !== input.attempt_id ||
          operation.target_sha !== input.target_sha ||
          operation.execution_hold !== 'deployment_unconfirmed' ||
          operation.hold_reason !== input.hold_reason ||
          operation.superseded_by ||
          !['running', 'queued', 'retry_pending'].includes(operation.state)
        ) {
          return false;
        }
        if (operation.retry?.outcome === 'pending') {
          operation.retry.outcome = 'not_applicable';
          operation.retry.blocked_reason = input.hold_reason;
        }
        operation.state = 'failed';
        operation.failure = { ...input.failure };
        operation.log_digest = input.log_digest ?? operation.log_digest;
        operation.finished_at = input.finished_at ?? now();
        operation.process_identity = null;
        delete operation.execution_hold;
        delete operation.hold_reason;
        return true;
      });
    },

    /**
     * Only the coordinator holding the launch lock can check the runner's
     * handshake. Check it on the exact queue revision being committed.
     *
     * @param {string} workspace
     * @param {{ operation_id: string, repo_id: string, expected_revision: number, canCancel: (operation: RepoOperation, next:Queue) => boolean, reason?:'newer_verify', exclusion?:import('./deploy-exclusion.js').DeployRequest & {action:import('./deploy-exclusion.js').DeployAction} }} input
     */
    cancelRepoOperation(workspace, input) {
      return applyMutation(workspace, input.expected_revision, (next) => {
        const operation = next.repo_operations[input.operation_id];
        if (!operation && !input.exclusion && !input.reason) {
          const request = next.manual_deploy_requests.find(
            (row) =>
              row.operation_id === input.operation_id &&
              row.repo_id === input.repo_id
          );
          return withdrawManualDeploy(request, now());
        }
        if (
          !operation ||
          operation.repo_id !== input.repo_id ||
          (operation.kind !== 'verify' && operation.kind !== 'deploy') ||
          (operation.state !== 'queued' &&
            operation.state !== 'retry_pending') ||
          !input.canCancel(operation, next)
        ) {
          return false;
        }
        operation.state = 'cancelled';
        operation.cancellation_reason = input.reason ?? 'user_request';
        operation.finished_at = now();
        const exclusion = input.exclusion;
        if (exclusion) {
          operation.deploy_exclusion = {
            ...exclusion,
            repo_id: operation.repo_id,
            at: operation.finished_at,
            source: 'explicit_confirmation',
            revision: next.revision + 1
          };
          if (exclusion.action === 'skip-deploy') {
            const landing =
              next.attempts[exclusion.quickfix_attempt_id ?? '']
                ?.quickfix_landing;
            if (
              !landing?.deploy_wait ||
              landing.deploy_wait.operation_id !== input.operation_id
            ) {
              return false;
            }
            operation.deploy_exclusion.hold_reason = operation.hold_reason;
            operation.cancellation_reason = 'deploy_skipped';
            landing.deploy_skip_request_id = exclusion.request_id;
            delete operation.execution_hold;
            delete operation.hold_reason;
          }
        }
        delete operation.verify_wait_timeout_ms;
        delete operation.verify_wait_attempt_id;
        return true;
      });
    },

    /**
     * Only the queue head may start a wait. A saved release also prevents
     * contention or restart from opening another budget on the same request.
     *
     * @param {string} workspace
     * @param {string} id
     * @param {ResourceWait|null} wait
     * @param {number} [at]
     * @param {string} [reason]
     */
    setDeployPressureWait(
      workspace,
      id,
      wait,
      at = now(),
      reason = 'pressure_unavailable'
    ) {
      return applyUnconditional(workspace, (next) => {
        const op = next.repo_operations[id];
        if (
          op &&
          (op.kind !== 'deploy' ||
            !['queued', 'retry_pending'].includes(op.state) ||
            op.execution_hold ||
            op.superseded_by ||
            op.deploy_launch_requested_at !== undefined ||
            op.retry?.consumed_key)
        ) {
          return false;
        }
        const row =
          op ||
          next.manual_deploy_requests.find(
            (request) =>
              request.operation_id === id &&
              !request.execution_id &&
              request.cancelled_at === undefined &&
              !request.failure
          );
        if (!row || row.pressure_wait_ms !== undefined) {
          return false;
        }
        if (wait) {
          const checked = pressureWait(wait);
          if (
            !checked ||
            (row.resource_wait &&
              checked.wait_started_ms !== row.resource_wait.wait_started_ms)
          ) {
            return false;
          }
          row.resource_wait = checked;
        } else if (row.resource_wait) {
          row.pressure_wait_ms = Math.min(
            WAIT_LIMIT_MS,
            Math.max(0, at - row.resource_wait.wait_started_ms)
          );
          row.pressure_reason = reason;
          delete row.resource_wait;
        } else {
          return false;
        }
        return true;
      });
    },

    /**
     * Claim the initial launch before spawn. A crash after this write must use the
     * launch handshake or the existing missing-launch recovery.
     *
     * @param {string} workspace
     * @param {{operation_id: string, attempt_id: string}} input
     */
    claimRepoOperationLaunch(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        const operation = next.repo_operations[input.operation_id];
        if (
          !operation ||
          (operation.kind !== 'verify' && operation.kind !== 'deploy') ||
          operation.state !== 'queued' ||
          operation.attempt_id !== input.attempt_id ||
          operation.retry ||
          operation.deploy_launch_requested_at !== undefined ||
          (operation.kind === 'verify' &&
            operation.verify_wait_timeout_ms === undefined &&
            operation.verify_wait_attempt_id !== input.attempt_id)
        ) {
          return false;
        }
        if (operation.kind === 'deploy') {
          delete operation.resource_wait;
          operation.deploy_launch_requested_at = now();
        } else {
          delete operation.verify_wait_timeout_ms;
          delete operation.verify_wait_attempt_id;
        }
        return true;
      });
    },

    /**
     * Bind a live detached process to the pre-recorded operation.
     *
     * @param {string} workspace
     * @param {{ operation_id: string, attempt_id: string, process_identity: RepoOperation['process_identity'], log_path: string, target_sha?: string, target_tree?: string, deploy_worktree?: string, started_at?: number, observed_cleanup?:string }} input
     * @returns {QueueOpResult}
     */
    startRepoOperation(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        const operation = next.repo_operations[input.operation_id];
        if (
          !operation ||
          operation.attempt_id !== input.attempt_id ||
          (operation.state !== 'queued' && operation.state !== 'running') ||
          (input.observed_cleanup !== undefined &&
            (operation.execution_hold !== 'cleanup_unconfirmed' ||
              operation.hold_reason !== input.observed_cleanup)) ||
          !input.process_identity ||
          typeof input.log_path !== 'string'
        ) {
          return false;
        }
        operation.state = 'running';
        if (input.observed_cleanup !== undefined) {
          delete operation.execution_hold;
          delete operation.hold_reason;
        }
        delete operation.deploy_launch_requested_at;
        delete operation.verify_wait_timeout_ms;
        delete operation.verify_wait_attempt_id;
        operation.started_at = Number.isFinite(input.started_at)
          ? Number(input.started_at)
          : (operation.started_at ?? now());
        operation.process_identity = input.process_identity;
        operation.log_path = input.log_path;
        if (isSha(input.target_sha))
          operation.target_sha = input.target_sha.toLowerCase();
        if (isSha(input.target_tree))
          operation.target_tree = input.target_tree.toLowerCase();
        if (typeof input.deploy_worktree === 'string')
          operation.deploy_worktree = input.deploy_worktree;
        return true;
      });
    },

    /**
     * Preserve the first runner failure as nonterminal retry evidence. Entering
     * `retry_pending` does not consume the one retry; consumption is a separate
     * mutation immediately before the coordinator respawns.
     *
     * @param {string} workspace
     * @param {{ operation_id: string, attempt_id: string, exit_code: number|null, signal: string|null, failure: NonNullable<RepoOperation['failure']>, log_digest?: string|null }} input
     * @returns {QueueOpResult}
     */
    deferRepoOperationRetry(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        const operation = next.repo_operations[input.operation_id];
        if (
          !operation ||
          operation.attempt_id !== input.attempt_id ||
          operation.state !== 'running' ||
          operation.retry !== null ||
          // A person asked this run to stop; a cancel never earns a rerun.
          operation.cancel_request ||
          !input.failure ||
          typeof input.failure.code !== 'string'
        ) {
          return false;
        }
        operation.state = 'retry_pending';
        if (operation.pressure_wait_ms !== undefined) {
          operation.pressure_wait_ms = 0;
          delete operation.pressure_reason;
        }
        delete operation.execution_hold;
        delete operation.hold_reason;
        operation.exit_code = Number.isInteger(input.exit_code)
          ? input.exit_code
          : null;
        operation.signal =
          typeof input.signal === 'string' ? input.signal : null;
        operation.log_digest = input.log_digest ?? operation.log_digest;
        operation.finished_at = null;
        operation.process_identity = null;
        operation.failure = null;
        operation.retry = {
          first_failure: { ...input.failure },
          first_fingerprint: input.failure.fingerprint,
          // When the first attempt failed, so the failure card can say the
          // failure it shows is a reproduction rather than a new one.
          first_failed_at: now(),
          consumed_key: null,
          absorbed: null,
          outcome: 'pending',
          blocked_reason: null
        };
        return true;
      });
    },

    /**
     * Consume one exact retry key and return the same attempt to queued. This is
     * the last durable write before the runner invocation.
     *
     * @param {string} workspace
     * @param {{ operation_id: string, attempt_id: string, consumed_key: [string, string, string] }} input
     * @returns {QueueOpResult}
     */
    consumeRepoOperationRetry(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        const operation = next.repo_operations[input.operation_id];
        const retry = operation?.retry;
        if (
          !operation ||
          operation.attempt_id !== input.attempt_id ||
          operation.state !== 'retry_pending' ||
          operation.execution_hold ||
          !retry ||
          retry.consumed_key !== null ||
          !Array.isArray(input.consumed_key) ||
          input.consumed_key.length !== 3 ||
          input.consumed_key.some((part) => typeof part !== 'string')
        ) {
          return false;
        }
        retry.consumed_key = [...input.consumed_key];
        delete operation.resource_wait;
        retry.outcome = 'consumed';
        operation.state = 'queued';
        operation.process_identity = null;
        operation.finished_at = null;
        return true;
      });
    },

    /**
     * Settle a consumed retry that cannot produce a terminal marker. The first
     * failure is the only complete terminal evidence, and consumption is never
     * rolled back.
     *
     * @param {string} workspace
     * @param {{ operation_id: string, blocked_reason?: string, recovery?: RepoOperationRecovery, conversation_target?: boolean }} input
     * @returns {QueueOpResult}
     */
    settleConsumedRepoOperationRetry(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        const operation = next.repo_operations[input.operation_id];
        const retry = operation?.retry;
        if (
          !operation ||
          !retry ||
          !retry.first_failure ||
          (retry.consumed_key === null &&
            retry.outcome !== 'consumed' &&
            typeof input.blocked_reason !== 'string') ||
          !['queued', 'running', 'retry_pending'].includes(operation.state)
        ) {
          return false;
        }
        operation.state = 'failed';
        delete operation.execution_hold;
        delete operation.hold_reason;
        operation.failure = { ...retry.first_failure };
        // The copy stands in for a retry whose own output was never settled, so
        // it is not confirmed evidence of that retry (UI-ff7r §3.2).
        delete operation.failure.evidence_confirmed;
        operation.finished_at = now();
        operation.process_identity = null;
        if (input.conversation_target === true) {
          operation.failure_notice = {
            target_at: operation.finished_at,
            consumed_at: null
          };
        }
        if (typeof input.blocked_reason === 'string') {
          retry.outcome = 'not_applicable';
          retry.blocked_reason = input.blocked_reason;
        }
        // Without an atomic classification, a restart could mistake the copied
        // first failure for proof that the interrupted retry reproduced it.
        const recovery = normalizeRepoOperationRecovery(input.recovery);
        if (recovery) {
          operation.recovery = recovery;
        }
        return true;
      });
    },

    /**
     * Idempotently settle one terminal attempt. Duplicate markers never alter
     * a previously terminal record. `first_failure` is how the failure that a
     * `consumed` retry repeated first looked, when that is known.
     *
     * @param {string} workspace
     * @param {{ operation_id: string, attempt_id: string, exit_code: number|null, signal: string|null, failure?: RepoOperation['failure'], first_failure?: RepoOperation['failure'], log_digest?: string|null, retry_outcome?: 'not_applicable'|'consumed', retry_blocked_reason?: string|null, target_sha?: string, deploy_worktree?: string, finished_at?: number, conversation_target?: boolean, restart_evidence?: RepoOperation['restart_evidence'], effect_evidence?: RepoOperation['effect_evidence'] }} input
     * @returns {QueueOpResult}
     */
    settleRepoOperation(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        const operation = next.repo_operations[input.operation_id];
        if (
          !operation ||
          operation.attempt_id !== input.attempt_id ||
          operation.state === 'cancelled'
        ) {
          return false;
        }
        if (operation.state === 'succeeded' || operation.state === 'failed')
          return true;
        // A real end answers for whatever a patch had put here.
        delete operation.patched;
        delete operation.deploy_launch_requested_at;
        delete operation.verify_wait_attempt_id;
        operation.exit_code = Number.isInteger(input.exit_code)
          ? input.exit_code
          : null;
        operation.signal =
          typeof input.signal === 'string' ? input.signal : null;
        operation.log_digest = input.log_digest ?? operation.log_digest;
        operation.finished_at = Number.isFinite(input.finished_at)
          ? Number(input.finished_at)
          : now();
        operation.process_identity = null;
        delete operation.execution_hold;
        delete operation.hold_reason;
        // A settle that never went through `startRepoOperation` (the covered
        // shortcut) carries the SHA it proved on disk here; without it the
        // record stays `target_sha: null` and no coverage sweep can read it.
        if (isSha(input.target_sha)) {
          operation.target_sha = input.target_sha.toLowerCase();
        }
        if (
          typeof input.deploy_worktree === 'string' &&
          input.deploy_worktree.length > 0
        ) {
          operation.deploy_worktree = input.deploy_worktree;
        }
        if (operation.exit_code === 0 && !operation.signal && !input.failure) {
          operation.state = 'succeeded';
          operation.failure = null;
          if (input.restart_evidence) {
            operation.restart_evidence = { ...input.restart_evidence };
          }
          if (input.effect_evidence) {
            operation.effect_evidence = { ...input.effect_evidence };
          }
          if (
            operation.retry?.consumed_key &&
            operation.retry.first_failure &&
            operation.retry.first_fingerprint
          ) {
            operation.retry.absorbed = {
              first_failure: { ...operation.retry.first_failure },
              first_fingerprint: operation.retry.first_fingerprint,
              at: now()
            };
            operation.retry.outcome = 'absorbed';
          }
        } else {
          operation.state = 'failed';
          operation.failure = input.failure ?? {
            code: 'runner_failed',
            fingerprint: '',
            detail: '',
            interrupted: false
          };
          // The conversation mark rides the SAME write that makes the record
          // terminal (UI-jbl1 §3.1), so only a new terminal transition can
          // earn the one notification and automatic conversation.
          if (input.conversation_target === true) {
            operation.failure_notice = {
              target_at: operation.finished_at,
              consumed_at: null
            };
          }
          if (input.retry_outcome) {
            const first_failure =
              input.retry_outcome === 'consumed'
                ? input.first_failure
                : operation.failure;
            operation.retry = {
              first_failure: first_failure ? { ...first_failure } : null,
              first_fingerprint: first_failure?.fingerprint || null,
              first_failed_at: null,
              consumed_key: null,
              absorbed: null,
              outcome: input.retry_outcome,
              blocked_reason:
                typeof input.retry_blocked_reason === 'string'
                  ? input.retry_blocked_reason
                  : null
            };
          } else if (operation.retry && input.retry_blocked_reason) {
            // Preserve an already spent attempt and its first failure.
            operation.retry.blocked_reason = input.retry_blocked_reason;
          }
        }
        return true;
      });
    },

    /**
     * Consume a failed manual deploy's conversation mark (UI-jbl1 §3.1): the
     * write that precedes its one notification and automatic conversation.
     * Refused when the record carries no unconsumed mark — a legacy record, a
     * restart's second pass, or a mark already spent.
     *
     * @param {string} workspace
     * @param {{ operation_id: string }} input
     * @returns {QueueOpResult}
     */
    consumeRepoOperationFailureNotice(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        const operation = next.repo_operations[input.operation_id];
        if (
          !operation ||
          operation.state !== 'failed' ||
          !operation.failure_notice ||
          operation.failure_notice.consumed_at !== null
        ) {
          return false;
        }
        operation.failure_notice = {
          ...operation.failure_notice,
          consumed_at: now()
        };
        return true;
      });
    },

    /**
     * Claim the one wait notification of a `[deploy]` condition-wait chain
     * (dotfiles-rnyd9) on its head record, or of a verify held for a seat,
     * before it is sent. Refused when the record is neither or the claim was
     * already made — a re-settlement, a restart's second pass, or a repeat
     * exit 75.
     *
     * @param {string} workspace
     * @param {{ operation_id: string }} input
     * @returns {QueueOpResult}
     */
    claimRepoOperationWaitNotice(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        const operation = next.repo_operations[input.operation_id];
        if (
          !operation ||
          (!heldForSeat(operation) &&
            (operation.state !== 'failed' ||
              operation.failure?.code !== 'condition_wait')) ||
          typeof operation.wait_notice_at === 'number'
        ) {
          return false;
        }
        operation.wait_notice_at = now();
        return true;
      });
    },

    /**
     * Record only recovery classification; a reservation is owned by its CAS.
     *
     * @param {string} workspace
     * @param {{ operation_id: string, recovery: RepoOperationRecovery }} input
     */
    recordRepoOperationRecovery(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        const operation = next.repo_operations[input.operation_id];
        const recovery = normalizeRepoOperationRecovery({
          ...input.recovery,
          handoff: null
        });
        if (!operation || operation.state !== 'failed' || !recovery) {
          return false;
        }
        operation.recovery = {
          ...recovery,
          handoff: operation.recovery?.handoff || null
        };
        return true;
      });
    },

    /**
     * Reserve by absence. Closed ids are exact readbacks supplied by the caller;
     * the store cannot infer external issue status from an old operation.
     *
     * @param {string} workspace
     * @param {{ operation_id: string, key: string, closed_handoff_bead_ids?: string[] }} input
     */
    reserveRepairHandoff(workspace, input) {
      let existing = false;
      const result = applyUnconditional(workspace, (next) => {
        const operation = next.repo_operations[input.operation_id];
        if (
          !operation ||
          operation.state !== 'failed' ||
          !operation.recovery ||
          !operation.recovery.code_defect ||
          operation.recovery.disposition !== 'repair' ||
          !/^[a-f0-9]{64}$/.test(input.key)
        ) {
          return false;
        }
        if (operation.recovery.handoff) {
          existing = true;
          return operation.recovery.handoff.key === input.key;
        }
        if (
          matchingRepairHandoffs(
            next.repo_operations,
            operation,
            input.key
          ).some(
            (handoff) =>
              !handoff.handoff_bead_id ||
              !(input.closed_handoff_bead_ids || []).includes(
                handoff.handoff_bead_id
              )
          )
        ) {
          existing = true;
          return false;
        }
        operation.recovery.handoff = {
          key: input.key,
          state: 'reserved',
          handoff_bead_id: null,
          reserved_at: now(),
          recorded_at: null,
          error: null
        };
        return true;
      });
      return { ok: result.ok, existing };
    },

    /**
     * Adopt an existing ledger handoff atomically, or record a reserved creation.
     *
     * @param {string} workspace
     * @param {{ operation_id: string, key: string, handoff_bead_id: string, state: 'bead_recorded'|'reused' }} input
     */
    recordRepairHandoffBead(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        const operation = next.repo_operations[input.operation_id];
        const recovery = operation?.recovery;
        if (
          !operation ||
          operation.state !== 'failed' ||
          !recovery ||
          recovery.disposition !== 'repair' ||
          !recovery.code_defect ||
          !input.handoff_bead_id ||
          !['bead_recorded', 'reused'].includes(input.state)
        ) {
          return false;
        }
        if (!recovery.handoff && input.state === 'reused') {
          const source = matchingRepairHandoffs(
            next.repo_operations,
            operation,
            input.key
          ).find(
            (handoff) => handoff.handoff_bead_id === input.handoff_bead_id
          );
          if (!source) {
            return false;
          }
          recovery.handoff = {
            key: input.key,
            ...(source.key !== input.key && source.placement
              ? { placement: source.placement }
              : {}),
            state: 'reserved',
            handoff_bead_id: null,
            reserved_at: now(),
            recorded_at: null,
            error: null
          };
        }
        const handoff = recovery.handoff;
        if (
          !handoff ||
          handoff.key !== input.key ||
          (handoff.handoff_bead_id &&
            handoff.handoff_bead_id !== input.handoff_bead_id)
        ) {
          return false;
        }
        handoff.handoff_bead_id = input.handoff_bead_id;
        handoff.state = input.state;
        handoff.recorded_at = handoff.recorded_at ?? now();
        handoff.error = null;
        return true;
      });
    },

    /**
     * Keep a reservation, including any returned id, when a bd step fails.
     *
     * @param {string} workspace
     * @param {{ operation_id: string, key: string, error: string }} input
     */
    recordRepairHandoffError(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        const operation = next.repo_operations[input.operation_id];
        const handoff = operation?.recovery?.handoff;
        if (
          !operation ||
          operation.state !== 'failed' ||
          !handoff ||
          handoff.key !== input.key ||
          typeof input.error !== 'string'
        ) {
          return false;
        }
        handoff.error = input.error;
        return true;
      });
    },

    /**
     * Confirm the observed placement only for the reserved issue identity.
     *
     * @param {string} workspace
     * @param {{ operation_id: string, key: string, placement: RepairHandoffPlacement }} input
     */
    recordRepairHandoffPlacement(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        const operation = next.repo_operations[input.operation_id];
        const handoff = operation?.recovery?.handoff;
        if (
          !operation ||
          operation.state !== 'failed' ||
          !handoff ||
          handoff.key !== input.key ||
          !['bead_recorded', 'reused'].includes(handoff.state)
        ) {
          return false;
        }
        const normalized = normalizeRepoOperationRecovery({
          ...operation.recovery,
          handoff: { ...handoff, placement: input.placement }
        });
        if (!normalized?.handoff?.placement) {
          return false;
        }
        handoff.placement = handoff.placement || normalized.handoff.placement;
        handoff.error = null;
        return true;
      });
    },

    /**
     * Store the one-shot legacy migration result, retire the legacy failure
     * records it converted, and pin each converted row's canonical subject SHA
     * — in ONE atomic write (master spec §11 rule 7), through the same
     * temp-file-and-rename path every other mutation uses.
     *
     * An equal-or-newer stamp is never overwritten: that is what makes a
     * restart adopt the stored result instead of migrating twice.
     *
     * @param {string} workspace
     * @param {{ version: number, at: number, results: Record<string, unknown>, retire?: string[], rows?: { bead_id: string, merge_sha?: string|null, head_ref?: string|null, pr_url?: string|null, cursor?: string|null }[] }} input
     * @returns {QueueOpResult}
     */
    recordRepoOperationMigration(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        const migration = normalizeRepoOperationMigration({
          version: input.version,
          at: input.at,
          results: input.results
        });
        if (!migration) {
          return false;
        }
        if (
          next.repo_operation_migration &&
          next.repo_operation_migration.version >= migration.version
        ) {
          return false;
        }
        next.repo_operation_migration = migration;
        for (const bead_id of input.retire || []) {
          delete next.cleanup_failed[bead_id];
        }
        for (const row of input.rows || []) {
          const entry = next.pr_wait.find(
            (item) => item.bead_id === row.bead_id
          );
          if (!entry) {
            continue;
          }
          if (isSha(row.merge_sha)) {
            entry.merge_sha = String(row.merge_sha).toLowerCase();
          }
          if (typeof row.head_ref === 'string') {
            entry.head_ref = row.head_ref;
          }
          if (typeof row.pr_url === 'string') {
            entry.pr_url = row.pr_url;
          }
          // The only cursor a migration may seed, and only onto a row that
          // never entered the coordinator lane: a row already mid-lane keeps
          // its own progress.
          if (row.cursor === 'base_containment' && !entry.cleanup_cursor) {
            entry.cleanup_cursor = 'base_containment';
          }
        }
        return true;
      });
    },

    /**
     * Mark a FAILED row as acknowledged by a human (UI-q0uy §4.6-2). The row
     * keeps its `failed` state and its whole evidence trail — this only takes it
     * out of the 해결 필요 tally. A row that is queued or running is refused:
     * acknowledging work that is still moving would hide a live failure path.
     *
     * @param {string} workspace
     * @param {{ operation_id: string, by?: string }} input
     * @returns {QueueOpResult}
     */
    dismissRepoOperation(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        const operation = next.repo_operations[input.operation_id];
        if (!operation || operation.state !== 'failed' || operation.dismissed) {
          return false;
        }
        operation.dismissed = {
          at: now(),
          by: typeof input.by === 'string' && input.by ? input.by : 'user'
        };
        return true;
      });
    },

    /**
     * Admission has no asynchronous gap and never takes either execution lock.
     *
     * @param {string} workspace
     * @param {Pick<ManualDeployRequest,'repo_id'|'request_id'|'operation_id'|'placement'|'forced'|'failed_target_sha'>} input
     */
    admitManualDeploy(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        if (
          next.manual_deploy_requests.some(
            (row) =>
              row.repo_id === input.repo_id &&
              row.request_id === input.request_id
          )
        ) {
          return false;
        }
        const request = {
          ...input,
          notices: { sent: [] },
          order: next.revision + 1,
          requested_at: now(),
          execution_id: null
        };
        if (input.placement === 'front') {
          next.manual_deploy_requests.unshift(request);
        } else {
          next.manual_deploy_requests.push(request);
        }
        return true;
      });
    },

    /**
     * @param {string} workspace
     * @param {string} id
     * @param {import('./manual-deploy-notifications.js').NoticeKind} event
     */
    claimManualDeployNotice(workspace, id, event) {
      return applyUnconditional(workspace, (next) => {
        const notices = next.manual_deploy_requests.find(
          (row) => row.operation_id === id
        )?.notices;
        if (
          !notices ||
          notices.sent.includes(event) ||
          notices.sent.includes('result')
        ) {
          return false;
        }
        notices.sent.push(event);
        return true;
      }).ok;
    },

    /**
     * @param {string} workspace
     * @param {string} id
     * @param {import('./discord-progress.js').MessageRef} message
     */
    rememberManualDeployStart(workspace, id, message) {
      return applyUnconditional(workspace, (next) => {
        const notices = next.manual_deploy_requests.find(
          (row) => row.operation_id === id
        )?.notices;
        if (
          !notices?.sent.includes('started') ||
          notices.sent.includes('result') ||
          notices.message
        ) {
          return false;
        }
        notices.message = { channel: message.channel, id: message.id };
        return true;
      }).ok;
    },

    /**
     * @param {string} workspace
     * @param {string} operation_id
     * @param {string} failure
     */
    failManualDeployRequest(workspace, operation_id, failure) {
      return applyUnconditional(workspace, (next) => {
        const row = next.manual_deploy_requests.find(
          (entry) => entry.operation_id === operation_id
        );
        if (
          !row ||
          row.execution_id ||
          row.failure ||
          row.cancelled_at !== undefined
        ) {
          return false;
        }
        row.failure = failure;
        return true;
      });
    },

    /**
     * Close an outstanding delivery without inventing an exit for its script.
     * Preserve the actual exit, retry ledger and subjects of the original row.
     *
     * @param {string} workspace
     * @param {string} operation_id
     * @param {string} successor_id
     * @param {boolean} [forced] - The successor held the deploy lock while the
     * end of this one was unknown, so any hold on it is answered too.
     */
    coverPendingDeploy(workspace, operation_id, successor_id, forced = false) {
      return applyUnconditional(workspace, (next) => {
        const row = next.repo_operations[operation_id];
        const success = next.repo_operations[successor_id];
        if (
          !row ||
          row.kind !== 'deploy' ||
          row.source === 'manual' ||
          row.superseded_by ||
          !['queued', 'retry_pending', 'running'].includes(row.state) ||
          (row.state === 'running' &&
            row.execution_hold !== 'deployment_unconfirmed' &&
            !(forced && row.execution_hold)) ||
          row.deploy_launch_requested_at !== undefined ||
          success?.kind !== 'deploy' ||
          success.repo_id !== row.repo_id ||
          success.target_base !== row.target_base ||
          !provenSuccess(success) ||
          success.covered_by ||
          success.exit_code !== 0 ||
          success.signal ||
          !success.target_sha ||
          success.started_at === null ||
          !success.log_path
        ) {
          return false;
        }
        row.superseded_by = successor_id;
        row.covered_by = successor_id;
        row.state = 'succeeded';
        row.process_identity = null;
        row.finished_at = success.finished_at;
        delete row.execution_hold;
        delete row.hold_reason;
        return true;
      });
    },

    /**
     * Issue the next MANUAL deploy run number (UI-s582 §3.5). The caller holds
     * the repo-operation lock, so the increment and the operation id derived
     * from it cannot interleave with another click.
     *
     * @param {string} workspace
     * @returns {QueueOpResult}
     */
    issueManualDeployRun(workspace) {
      return applyUnconditional(workspace, (next) => {
        next.manual_deploy_seq =
          (Number.isInteger(next.manual_deploy_seq)
            ? next.manual_deploy_seq
            : 0) + 1;
        return true;
      });
    },

    /**
     * @param {string} workspace
     * @param {{ operation_id: string, successor_id: string }} input
     * @returns {QueueOpResult}
     */
    supersedeRepoOperation(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        const operation = next.repo_operations[input.operation_id];
        if (
          !operation ||
          operation.superseded_by ||
          operation.cancellation_reason === 'deploy_skipped'
        ) {
          return false;
        }
        operation.superseded_by = input.successor_id;
        return true;
      });
    },

    /**
     * Claim one post-merge job key for an about-to-run operation (UI-i60a §3).
     * Written BEFORE the spawn, so an interruption between the script's effect
     * and its ledger record reads as "outcome unknown" instead of as a run that
     * never happened.
     *
     * The claim is a compare-and-set on BOTH shapes, because the ledger key is
     * what serializes two executions of the same job file:
     * - without `expect_operation_id` it is a FIRST claim, and only an absent
     *   key may be claimed. A second cleanup row that reached here concurrently
     *   would otherwise overwrite the first row's `operation_id` and run the
     *   same script twice; the loser instead fails closed on its own readback.
     * - with `expect_operation_id` it is the retry reconcile's swap (§3 branch
     *   ③): the new operation replaces the old one in the SAME mutation that
     *   keeps the entry an intent, so no window exists in which the ledger
     *   names an operation nobody is running.
     *
     * An `applied` key is never reopened by either shape. One a forced result
     * closed was not applied by any run: `reopen_for` opens it again for a merge
     * of the Bead that result was not for (worker-force-api §3).
     *
     * `supersede_operation_id` folds §3 branch ③'s audit lineage into this one
     * mutation: the superseded operation and the pointer that replaced it are
     * written together or not at all, so no interruption can leave a lineage
     * naming an operation the ledger never adopted.
     *
     * @param {string} workspace
     * @param {{ key: string, operation_id: string, repo_id: string, expect_operation_id?: string, supersede_operation_id?: string, replaces?: { key: string, operation_id: string }, reopen_for?: { bead_id: string, merged_sha: string } }} input
     * @returns {QueueOpResult}
     */
    recordPostMergeJobIntent(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        if (
          typeof input.key !== 'string' ||
          input.key.length === 0 ||
          typeof input.operation_id !== 'string' ||
          input.operation_id.length === 0 ||
          typeof input.repo_id !== 'string' ||
          input.repo_id.length === 0
        ) {
          return false;
        }
        const existing = next.post_merge_jobs[input.key];
        if (
          existing?.state === 'applied' &&
          !(
            existing.forced &&
            input.reopen_for &&
            forcedForAnotherMerge(
              next.repo_operations[existing.operation_id],
              input.reopen_for.bead_id,
              input.reopen_for.merged_sha
            )
          )
        ) {
          return false;
        }
        if (input.expect_operation_id === undefined) {
          if (existing) {
            return false;
          }
        } else if (existing?.operation_id !== input.expect_operation_id) {
          return false;
        }
        if (input.supersede_operation_id !== undefined) {
          const superseded =
            next.repo_operations[input.supersede_operation_id] || null;
          if (!superseded || superseded.superseded_by) {
            return false;
          }
          superseded.superseded_by = input.operation_id;
        }
        if (input.replaces !== undefined) {
          const predecessor = next.post_merge_jobs[input.replaces.key];
          const predecessor_operation =
            next.repo_operations[input.replaces.operation_id];
          const successor_operation = next.repo_operations[input.operation_id];
          const predecessor_name = input.replaces.key.slice(
            0,
            input.replaces.key.lastIndexOf('@')
          );
          const predecessor_blob = input.replaces.key.slice(
            input.replaces.key.lastIndexOf('@') + 1
          );
          const successor_name = input.key.slice(0, input.key.lastIndexOf('@'));
          const successor_blob = input.key.slice(
            input.key.lastIndexOf('@') + 1
          );
          if (
            !predecessor ||
            predecessor.state !== 'intent' ||
            predecessor.operation_id !== input.replaces.operation_id ||
            predecessor.repo_id !== input.repo_id ||
            predecessor.replaces !== null ||
            !predecessor_operation ||
            !postMergeJobIdentity(
              input.replaces.key,
              predecessor_operation,
              input.repo_id
            ) ||
            (predecessor_operation.superseded_by !== null &&
              predecessor_operation.superseded_by !== input.operation_id) ||
            predecessor_operation.state !== 'failed' ||
            !successor_operation ||
            !postMergeJobIdentity(
              input.key,
              successor_operation,
              input.repo_id
            ) ||
            successor_operation.state !== 'queued' ||
            predecessor_name.length === 0 ||
            predecessor_name !== successor_name ||
            predecessor_blob === successor_blob ||
            predecessor_operation.script_blob_sha !== predecessor_blob ||
            successor_operation.script_blob_sha !== successor_blob ||
            predecessor_operation.script_path !==
              successor_operation.script_path ||
            (predecessor.repair &&
              (predecessor.repair.key !== input.key ||
                predecessor.repair.operation_id !==
                  (input.expect_operation_id ?? input.operation_id))) ||
            (existing?.replaces &&
              (existing.replaces.key !== input.replaces.key ||
                existing.replaces.operation_id !== input.replaces.operation_id))
          ) {
            return false;
          }
          predecessor.repair = {
            key: input.key,
            operation_id: input.operation_id
          };
        } else if (existing?.replaces || existing?.repair) {
          return false;
        }
        next.post_merge_jobs[input.key] = {
          state: 'intent',
          operation_id: input.operation_id,
          repo_id: input.repo_id,
          at: now(),
          replaces: input.replaces ? { ...input.replaces } : null,
          repair: null
        };
        return true;
      });
    },

    /**
     * Settle one post-merge job key as applied. Only the operation the entry
     * currently names may settle it — a later operation that superseded this
     * one must have swapped the pointer first.
     *
     * @param {string} workspace
     * @param {{ key: string, operation_id: string, replaces?: { key: string, operation_id: string } }} input
     * @returns {QueueOpResult}
     */
    applyPostMergeJob(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        const existing = next.post_merge_jobs[input.key];
        if (
          !existing ||
          existing.operation_id !== input.operation_id ||
          // The key is closed for every Bead, so a success a person wrote into
          // the record does not close it.
          next.repo_operations[input.operation_id]?.patched
        ) {
          return false;
        }
        if (existing.state === 'applied') {
          if (input.replaces === undefined) {
            return false;
          }
          const predecessor = next.post_merge_jobs[input.replaces.key];
          const successor_operation = next.repo_operations[input.operation_id];
          return (
            predecessor?.state === 'superseded' &&
            predecessor.repair?.key === input.key &&
            predecessor.repair.operation_id === input.operation_id &&
            existing.replaces?.operation_id === input.replaces.operation_id &&
            predecessor.operation_id === input.replaces.operation_id &&
            exactPostMergeJobSuccess(successor_operation) &&
            postMergeJobIdentity(
              input.key,
              successor_operation,
              existing.repo_id
            )
          );
        }
        if (
          (existing.replaces || existing.repair) &&
          input.replaces === undefined
        ) {
          return false;
        }
        if (input.replaces !== undefined) {
          const predecessor = next.post_merge_jobs[input.replaces.key];
          const successor_operation = next.repo_operations[input.operation_id];
          const predecessor_operation = predecessor
            ? next.repo_operations[predecessor.operation_id]
            : null;
          if (
            existing.state !== 'intent' ||
            !existing.replaces ||
            existing.replaces.key !== input.replaces.key ||
            existing.replaces.operation_id !== input.replaces.operation_id ||
            !predecessor ||
            predecessor.state !== 'intent' ||
            predecessor.repo_id !== existing.repo_id ||
            predecessor.operation_id !== existing.replaces.operation_id ||
            predecessor.operation_id !== input.replaces.operation_id ||
            predecessor.repair?.key !== input.key ||
            predecessor.repair.operation_id !== input.operation_id ||
            !successor_operation ||
            !exactPostMergeJobSuccess(successor_operation) ||
            !postMergeJobIdentity(
              input.key,
              successor_operation,
              existing.repo_id
            ) ||
            !predecessor_operation ||
            !postMergeJobIdentity(
              input.replaces.key,
              predecessor_operation,
              existing.repo_id
            ) ||
            predecessor_operation.script_path !==
              successor_operation.script_path
          ) {
            return false;
          }
          predecessor.state = 'superseded';
          predecessor.at = now();
          predecessor_operation.superseded_by = input.operation_id;
        }
        existing.state = 'applied';
        existing.at = now();
        return true;
      });
    },

    /**
     * Merge one runner's usage-limit policy patch with revision CAS.
     *
     * @param {string} workspace
     * @param {{ expected_revision: number, runner: string, patch: import('../limit-policy-settings.js').ProviderLimitPolicyPatch }} input
     * @returns {QueueOpResult}
     */
    setProviderLimitPolicy(workspace, input) {
      return applyMutation(workspace, input.expected_revision, (next) => {
        if (
          (input.runner !== 'claude' &&
            input.runner !== 'codex' &&
            input.runner !== 'agy') ||
          (input.runner === 'agy' &&
            providerLimitPolicyPatchError(input.patch, 'agy'))
        ) {
          return false;
        }
        const current =
          next.provider_limit_policy?.[input.runner] ??
          defaultProviderLimitPolicy();
        const patch = input.patch || {};
        next.provider_limit_policy = {
          ...emptyProviderLimitPolicy(),
          ...next.provider_limit_policy,
          [input.runner]: normalizeProviderLimitPolicyEntry(
            mergeSwitchPolicyPatch(current, patch),
            input.runner
          )
        };
        if (input.runner !== 'agy') {
          rebindSwitchVerdicts(next, input.runner);
        }
        return true;
      });
    },

    /**
     * Re-bind one runner's standing hold verdicts to the workspace's stored
     * policy without touching that policy — the server start runs this for
     * every registered workspace while the UI-32oq migration leaves the
     * runner in `rebind_pending` (verdicts bound under the retired global
     * override). No write and no revision bump when nothing changes
     * (`ok: false`).
     *
     * @param {string} workspace
     * @param {string} runner
     * @returns {QueueOpResult}
     */
    rebindProviderSwitchVerdicts(workspace, runner) {
      return applyUnconditional(workspace, (next) =>
        rebindSwitchVerdicts(next, runner)
      );
    },

    /**
     * @param {string} workspace
     * @param {{expected_revision:number, bead_ids:string[]}} input
     * @returns {QueueOpResult}
     */
    removeWaiting(workspace, input) {
      /** @type {string[]} */
      const removed = [];
      /** @type {string[]} */
      const skipped = [];
      const result = applyMutation(
        workspace,
        input.expected_revision,
        (next) => {
          const facts = laneHoldFacts(next);
          const active = activeBeadIds(next, facts);
          // These attempts ended, but their latest undismissed wait still owns the seat.
          for (const attempt of facts.latest_implementation.values()) {
            // A prerequisite check without a new commit stays an ordinary waiting row.
            const pre_start =
              attempt.status === 'waiting' &&
              attempt.cause === 'prerequisite_unmet' &&
              (!attempt.head_oid || attempt.head_oid === attempt.base_oid);
            if (
              !pre_start &&
              ['retry_wait', 'waiting', 'parked'].includes(attempt.status) &&
              typeof attempt.dismissed_at !== 'number' &&
              !isWithdrawnAttempt(attempt)
            ) {
              active.add(attempt.bead_id);
            }
          }
          const waiting = new Set(
            [
              ...next.queue,
              ...next.serial_lanes.flatMap((lane) => lane.entries)
            ].map((entry) => entry.bead_id)
          );
          for (const id of new Set(input.bead_ids)) {
            if (!waiting.has(id) || active.has(id)) {
              skipped.push(id);
              continue;
            }
            removePlacement(next, id);
            removed.push(id);
          }
          return removed.length > 0;
        }
      );
      if (result.conflict) {
        return result;
      }
      const remaining =
        result.queue.queue.length +
        result.queue.serial_lanes.reduce(
          (n, lane) => n + lane.entries.length,
          0
        );
      return { ...result, batch: { removed, skipped, remaining } };
    },

    /**
     * Remove a bead from all placement lanes. CAS-guarded.
     *
     * @param {string} workspace
     * @param {{ expected_revision: number, bead_id: string, followup_state?:'held' }} input
     * @returns {QueueOpResult}
     */
    remove(workspace, input) {
      const { expected_revision, bead_id } = input;
      let not_found = false;
      const current = ensureLoaded(workspace);
      const request = current.followup_requests[bead_id];
      // A remove submitted against the pending generation may finish after insertion.
      const revision =
        request &&
        expected_revision >= request.submitted_revision &&
        ((request.state === 'pending' &&
          expected_revision <= current.revision) ||
          (request.recovered_seat &&
            expected_revision <= current.followup_invalid_through[bead_id]))
          ? current.revision
          : expected_revision;
      if (!actionRevisionMatches(workspace, revision, targetKeys(bead_id))) {
        return {
          ok: false,
          conflict: true,
          queue: exportQueue(workspace, current)
        };
      }
      const result = applyPlacement(workspace, revision, (next) => {
        if (hasActiveDiscardOperation(next, bead_id)) {
          return false;
        }
        if (
          next.followup_requests[bead_id]?.state !== 'pending' &&
          ![
            ...next.queue,
            ...next.serial_lanes.flatMap((lane) => lane.entries),
            ...next.pr_wait,
            ...next.done
          ].some((entry) => entry.bead_id === bead_id)
        ) {
          if (cancelBatchTarget(next, bead_id, 'cancelled')) {
            return true;
          }
          not_found = true;
          return false;
        }
        removePlacement(next, bead_id, input.followup_state);
        return true;
      });
      return not_found ? { ...result, reason: 'not_found' } : result;
    },

    /**
     * @param {string} workspace
     * @param {string} bead_id
     * @param {SessionHandoff|null} record
     * @param {number} revision
     */
    saveSessionHandoff(workspace, bead_id, record, revision) {
      return applyMutation(workspace, revision, (next) => {
        const seat = handoffSeat(next, bead_id);
        if (record === null) {
          if (!next.session_handoffs[bead_id]) {
            return false;
          }
          delete next.session_handoffs[bead_id];
          if (seat?.handoff === bead_id) {
            // A live session revoked this click. Its seat cannot turn into
            // an ordinary dispatch against the person's worktree.
            if (!activeBeadIds(next).has(bead_id)) {
              removePlacement(next, bead_id);
            } else {
              delete seat.handoff;
            }
          }
        } else {
          if (
            seat ||
            humanWaitBlocked(workspace, bead_id) ||
            hasActiveDiscardOperation(next, bead_id)
          ) {
            return false;
          }
          next.session_handoffs[bead_id] = clone(record);
        }
        return true;
      });
    },

    /**
     * Persist an attempt record (spec §5.2). CAS-guarded. Keyed by attempt_id.
     *
     * @param {string} workspace
     * @param {{ expected_revision: number, attempt: Partial<Attempt> & { attempt_id: string, bead_id: string }, failure_resume_source?: string, queued_repair?: VerifyRepairReservation, reserve_prerequisites_at?: number }} input
     * @returns {QueueOpResult}
     */
    appendAttempt(workspace, input) {
      const { expected_revision, attempt } = input;
      return applyMutation(workspace, expected_revision, (next) => {
        if (
          !attempt ||
          typeof attempt.attempt_id !== 'string' ||
          typeof attempt.bead_id !== 'string' ||
          launchBlocked(workspace, attempt.bead_id) ||
          (attempt.conflict_resolution &&
            attempt.status === 'running' &&
            conflictConversationOwns(
              workspace,
              next,
              attempt.bead_id,
              attempt.conflict_queue_bead_id,
              attempt.head_oid,
              attempt.pr_url
            ))
        ) {
          return false;
        }
        if (input.failure_resume_source) {
          const reservation =
            next.attempt_failure_resumes[attempt.bead_id]?.reservation;
          if (
            reservation?.failed_attempt_id !== input.failure_resume_source ||
            reservation.child_attempt_id !== attempt.attempt_id ||
            hasFailureResumeLaunchEvidence(next, attempt.attempt_id)
          ) {
            return false;
          }
        }
        if (
          attempt.conflict_resolution &&
          attempt.retry &&
          attempt.resumed_from &&
          attempt.status === 'running'
        ) {
          const prior = next.attempts[attempt.resumed_from];
          if (prior?.status === 'retry_wait') {
            if (
              !conflictRetryValid(next, prior) ||
              prior.retry?.origin_attempt_id !==
                attempt.retry.origin_attempt_id ||
              prior.retry?.attempts !== attempt.retry.attempts
            ) {
              return false;
            }
            prior.status = 'superseded';
          }
        }
        // A provider switch transfers the existing launch. Never mint a
        // second repair or let an old exit release its successor's seat.
        const parent =
          attempt.resumed_from && next.attempts[attempt.resumed_from];
        if (input.queued_repair && attempt.pr_url && parent) {
          const repair = next.verify_repairs[attempt.pr_url];
          if (
            !repair ||
            repair.reservation ||
            !attempt.verify_repair ||
            repair.bead_id !== attempt.bead_id ||
            !attempt.retry ||
            parent.status !== 'superseded' ||
            parent.bead_id !== attempt.bead_id ||
            !next.merge_queue.some(
              (entry) =>
                entry.resolution?.state !== 'invalid' &&
                entry.resolution?.subject_bead_id === attempt.bead_id &&
                !entry.hold &&
                (next.auto_merge || entry.authority?.source === 'manual')
            )
          ) {
            return false;
          }
          repair.last_request = {
            ...input.queued_repair,
            attempt_id: attempt.attempt_id
          };
        } else if (
          parent &&
          parent.verify_repair &&
          attempt.status === 'running'
        ) {
          const repair = attempt.pr_url && next.verify_repairs[attempt.pr_url];
          const binding = repair && (repair.reservation || repair.last_request);
          const seat = next.merge_queue.find(
            (entry) =>
              entry.resolution?.state !== 'invalid' &&
              entry.resolution?.subject_bead_id === attempt.bead_id
          );
          if (
            !repair ||
            repair.bead_id !== attempt.bead_id ||
            !attempt.verify_repair ||
            parent.bead_id !== attempt.bead_id ||
            (!next.auto_merge && seat?.authority?.source !== 'manual') ||
            (!repair.reservation && (!seat || seat.hold)) ||
            isMergeShelved(next, attempt.bead_id) ||
            next.auto_merge_skips[attempt.bead_id] ||
            hasActiveDiscardOperation(next, attempt.bead_id) ||
            !binding ||
            !binding.launched ||
            binding.attempt_id !== parent.attempt_id ||
            parent.status !== 'paused' ||
            !parent.finished_at ||
            parent.withdrawn ||
            hubWindowPending(parent) ||
            Object.values(next.attempts).some(
              (a) => a.resumed_from === parent.attempt_id
            )
          ) {
            return false;
          }
          binding.attempt_id = attempt.attempt_id;
        }
        const placement = next.serial_lanes
          .flatMap((lane) => lane.entries)
          .find((row) => row.bead_id === attempt.bead_id)?.shared_placement_id;
        const child = makeAttempt(
          placement && isImplementationAttempt(attempt)
            ? { ...attempt, shared_placement_id: placement }
            : attempt
        );
        const reserved_at = input.reserve_prerequisites_at;
        if (reserved_at !== undefined && child.prerequisite_requests) {
          // Keep a copy on the originating wait so a rolled-back launch
          // cannot make an uncertain use available again.
          const requests = child.prerequisite_requests.slice();
          for (const [index, request] of requests.entries()) {
            if (request.use || request.prerequisite.decision_ref === null) {
              continue;
            }
            const origin = next.attempts[request.attempt_id];
            const original = origin?.prerequisite_requests?.find(
              (item) => item.identity === request.identity
            );
            if (
              !original ||
              origin.bead_id !== child.bead_id ||
              original.use ||
              original.prerequisite.decision_ref !==
                request.prerequisite.decision_ref
            ) {
              return false;
            }
            const use = { attempt_id: child.attempt_id, reserved_at };
            original.use = use;
            requests[index] = { ...request, use };
          }
          child.prerequisite_requests = requests;
        }
        const record = next.session_handoffs[attempt.bead_id];
        if (record && isImplementationAttempt(attempt)) {
          const seat = handoffSeat(next, attempt.bead_id);
          if (seat?.handoff === attempt.bead_id) {
            if (!attempt.resumed_from) {
              child.session_handoff = record;
            }
            delete seat.handoff;
          }
          delete next.session_handoffs[attempt.bead_id];
        }
        // A restart records a reserved child again under the same id, and its
        // first life may already have claimed the bead.
        const recorded = next.attempts[attempt.attempt_id];
        if (owesClaimRelease(recorded)) {
          child.claim_actor = recorded.claim_actor;
          child.worker_claim = recorded.worker_claim;
        }
        next.attempts[attempt.attempt_id] = child;
        return true;
      });
    },

    /**
     * Roll back a launch reservation that never gained a process or window and
     * owes no Worker claim. Leave the queue row and its preceding attempt
     * intact.
     *
     * @param {string} workspace
     * @param {string} attempt_id
     * @returns {QueueOpResult}
     */
    rollbackUnstartedAttempt(workspace, attempt_id) {
      return applyUnconditional(workspace, (next) => {
        const attempt = next.attempts[attempt_id];
        const review =
          attempt?.kind === 'review_session' && attempt.resumed_from
            ? next.attempts[attempt.resumed_from]
            : null;
        if (
          !attempt ||
          (review
            ? attempt.status !== 'pending'
            : attempt.status !== 'running') ||
          attempt.started_at !== null ||
          attempt.agy_review_launch_requested === true ||
          owesClaimRelease(attempt) ||
          hubWindowPending(attempt) ||
          hasFailureResumeLaunchEvidence(next, attempt_id)
        ) {
          return false;
        }
        if (review) {
          if (
            review.kind !== 'review_session' ||
            review.status !== 'paused' ||
            review.bead_id !== attempt.bead_id ||
            review.authority_id !== attempt.authority_id ||
            !next.auto_resume_pending.some(
              (item) => item.attempt_id === review.attempt_id
            )
          ) {
            return false;
          }
          const entry = next.merge_queue.find(
            (item) => item.bead_id === attempt.bead_id
          );
          if (entry?.review_dispatch?.attempt_id === attempt_id) {
            entry.review_dispatch.attempt_id = review.attempt_id;
          }
        }
        if (attempt.verify_repair && attempt.pr_url && attempt.resumed_from) {
          const repair = next.verify_repairs[attempt.pr_url];
          const binding = repair?.reservation || repair?.last_request;
          if (
            binding?.attempt_id === attempt_id &&
            next.attempts[attempt.resumed_from]?.status === 'paused'
          ) {
            binding.attempt_id = attempt.resumed_from;
          }
        }
        delete next.attempts[attempt_id];
        return true;
      });
    },

    /**
     * Prerecord, adopt, or settle ONE `review_session` attempt (UI-d7fy §5).
     * The three moments share this method because they are the
     * same idempotent write from different points in the same lifecycle, and
     * because {@link appendAttempt} is the wrong tool here: it replaces the
     * record wholesale, so a restart adopting a marker would reset a session
     * that had already finished. A terminal record therefore wins over any
     * patch — the marker is the slower writer, never the authority on a
     * settled attempt.
     *
     * @param {string} workspace
     * @param {{ attempt_id: string, patch: Partial<Attempt> }} input
     * @returns {QueueOpResult}
     */
    upsertReviewSessionAttempt(workspace, input) {
      const { attempt_id, patch } = input;
      /** @type {string|null} */
      let reason = null;
      const result = applyUnconditional(workspace, (next) => {
        if (
          typeof attempt_id !== 'string' ||
          attempt_id.length === 0 ||
          !isRecord(patch)
        ) {
          reason = 'review_session_attempt_invalid';
          return false;
        }
        const current = next.attempts[attempt_id];
        if (current && TERMINAL_ATTEMPT_STATUSES.has(String(current.status))) {
          reason = 'review_session_attempt_terminal';
          return false;
        }
        const merged = { ...(current || {}), ...patch, attempt_id };
        if (
          typeof merged.bead_id !== 'string' ||
          merged.bead_id.length === 0 ||
          merged.kind !== 'review_session'
        ) {
          reason = 'review_session_attempt_invalid';
          return false;
        }
        next.attempts[attempt_id] = makeAttempt(
          /** @type {Partial<Attempt> & { attempt_id: string, bead_id: string }} */ (
            merged
          )
        );
        return true;
      });
      return reason === null ? result : { ...result, reason };
    },

    /** @param {string} workspace
     * @param {{prior_id:string,attempt_id:string,account:string|null,mode:'session'|'fresh',pending:AutoResumePending}} input */
    reserveReviewContinuation(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        const prior = next.attempts[input.prior_id];
        const entry = next.merge_queue.find(
          (item) => item.bead_id === prior?.bead_id
        );
        if (
          prior?.kind !== 'review_session' ||
          prior.status !== 'paused' ||
          (prior.shared_acceptance
            ? !sharedAcceptanceBound(next, prior)
            : !entry?.authority ||
              entry.authority.id !== prior.authority_id ||
              entry.authority.direct) ||
          Object.hasOwn(next.attempts, input.attempt_id) ||
          hasInFlightReviewSession(next, prior.bead_id) ||
          !next.auto_resume_pending.some((pending) =>
            isDeepStrictEqual(pending, input.pending)
          ) ||
          Object.values(next.attempts).some(
            (attempt) => attempt.resumed_from === input.prior_id
          )
        ) {
          return false;
        }
        next.attempts[input.attempt_id] = makeAttempt({
          attempt_id: input.attempt_id,
          bead_id: prior.bead_id,
          kind: 'review_session',
          origin: prior.origin,
          status: 'pending',
          authority_id: prior.authority_id,
          head_sha: prior.head_sha,
          shared_review_key: prior.shared_review_key,
          shared_acceptance: prior.shared_acceptance,
          resumed_from: prior.attempt_id,
          continuation_mode: input.mode,
          repo: prior.repo,
          target_base: prior.target_base,
          runner: prior.runner,
          model: prior.model,
          effort: prior.effort,
          speed: prior.speed,
          requested_model_id: prior.requested_model_id,
          auto_resume_kind: input.pending.kind,
          account_switched_from: input.pending.switched_from,
          claude_account: prior.runner === 'claude' ? input.account : null,
          codex_account: prior.runner === 'codex' ? input.account : null
        });
        if (entry?.review_dispatch?.attempt_id === prior.attempt_id) {
          entry.review_dispatch.attempt_id = input.attempt_id;
        }
        return true;
      });
    },

    /**
     * Atomically prerecord a conflict-resolution attempt and bind its owning
     * merge queue item before the resolver process can outlive the driver.
     *
     * @param {string} workspace
     * @param {{ expected_revision: number, queue_bead_id: string, subject_bead_id: string, wait_ms: number, dispatch_head_sha: string, base_ref: string, head_ref: string, attempt: Partial<Attempt> & { attempt_id: string, bead_id: string } }} input
     * @returns {QueueOpResult}
     */
    appendResolutionAttempt(workspace, input) {
      const {
        expected_revision,
        queue_bead_id,
        subject_bead_id,
        wait_ms,
        attempt
      } = input;
      const identity = resolutionDispatchIdentity(input);
      return applyMutation(workspace, expected_revision, (next) => {
        const entry = next.merge_queue.find(
          (item) => item.bead_id === queue_bead_id
        );
        if (
          launchBlocked(workspace, subject_bead_id) ||
          conflictConversationOwns(
            workspace,
            next,
            subject_bead_id,
            queue_bead_id,
            input.dispatch_head_sha,
            attempt?.pr_url
          ) ||
          !entry ||
          !identity ||
          entry.resolution !== null ||
          !attempt ||
          typeof attempt.attempt_id !== 'string' ||
          attempt.attempt_id.length === 0 ||
          Object.hasOwn(next.attempts, attempt.attempt_id) ||
          attempt.bead_id !== subject_bead_id ||
          attempt.conflict_resolution !== true ||
          typeof attempt.started_at !== 'number' ||
          !Number.isFinite(attempt.started_at) ||
          typeof wait_ms !== 'number' ||
          !Number.isFinite(wait_ms) ||
          wait_ms < 0
        ) {
          return false;
        }
        next.attempts[attempt.attempt_id] = makeAttempt({
          ...attempt,
          conflict_queue_bead_id: queue_bead_id
        });
        entry.resolution = {
          attempt_id: attempt.attempt_id,
          subject_bead_id,
          deadline_at: attempt.started_at + wait_ms,
          state: 'waiting',
          yielded_at: null,
          settled_at: null,
          ...identity
        };
        return true;
      });
    },

    /**
     * Stamp `dismissed_at` on a `failed`/`orphaned` attempt — the human ✕ that
     * declares a failure handled so its banner stops rendering. A USER-initiated
     * edit, so it runs the CAS path like the other client mutations; a stale
     * `expected_revision` rejects with `conflict:true`.
     *
     * Every other rejection is `conflict:false` + a `reason`, which is why the
     * checks live inside the mutate closure rather than in front of it: the
     * decision must read the same clone the write lands on, in ONE persist.
     * Dismissing an already-dismissed attempt is a REJECTION rather than a no-op
     * success — the first dismiss bumped the revision, so a double click is
     * normally caught by the CAS, and reporting success without a revision bump
     * would be the one inconsistent outcome.
     *
     * @param {string} workspace
     * @param {{ attempt_id: string, expected_revision: number }} input
     * @returns {QueueOpResult}
     */
    dismissAttempt(workspace, input) {
      const { attempt_id, expected_revision } = input;
      /** @type {string|null} */
      let reason = null;
      const result = applyMutation(workspace, expected_revision, (next) => {
        if (!Object.hasOwn(next.attempts, attempt_id)) {
          reason = 'attempt_not_found';
          return false;
        }
        const cur = next.attempts[attempt_id];
        if (cur.status !== 'failed' && cur.status !== 'orphaned') {
          reason = 'not_dismissable';
          return false;
        }
        if (typeof cur.dismissed_at === 'number') {
          reason = 'already_dismissed';
          return false;
        }
        next.attempts[attempt_id] = makeAttempt({
          ...cur,
          dismissed_at: now()
        });
        clearFailureResume(next, cur.bead_id, false);
        return true;
      });
      return reason === null ? result : { ...result, reason };
    },

    /**
     * Persist a continuation diagnostic without settling terminal evidence.
     *
     * @param {string} workspace
     * @param {{ attempt_id: string, patch: Partial<Pick<Attempt, 'resume_refused'>> }} input
     * @returns {QueueOpResult}
     */
    recordAttemptDiagnostic(workspace, input) {
      const { attempt_id, patch } = input;
      return applyUnconditional(workspace, (next) => {
        const cur = next.attempts[attempt_id];
        if (!cur) {
          return false;
        }
        next.attempts[attempt_id] = makeAttempt({
          ...cur,
          ...patch,
          attempt_id,
          bead_id: cur.bead_id
        });
        return true;
      });
    },

    /**
     * Merge a patch into an existing attempt record (scheduler-owned, no CAS).
     * Fills runtime fields at dispatch / termination (spec §5.2).
     *
     * @param {string} workspace
     * @param {{ attempt_id: string, patch: Partial<Attempt>, observation_cause?: string|null, failure_resume?: Omit<AttemptFailureResumeReservation, 'failed_attempt_id'> }} input
     * @returns {QueueOpResult}
     */
    updateAttempt(workspace, input) {
      const { attempt_id, patch } = input;
      const current_status =
        ensureLoaded(workspace).attempts[attempt_id]?.status;
      const terminal =
        patch.status === 'paused' ||
        TERMINAL_ATTEMPT_STATUSES.has(patch.status ?? '') ||
        current_status === 'paused' ||
        TERMINAL_ATTEMPT_STATUSES.has(current_status ?? '');
      const prepared = terminal
        ? terminalReceiptPatch(
            workspace,
            attempt_id,
            patch,
            input.observation_cause ?? null
          )
        : { patch, files: [], drain: undefined };
      const result = applyUnconditional(workspace, (next) => {
        const cur = next.attempts[attempt_id];
        if (!cur) {
          return false;
        }
        next.attempts[attempt_id] = makeAttempt(
          /** @type {Partial<Attempt> & { attempt_id: string, bead_id: string }} */ ({
            ...cur,
            ...prepared.patch,
            attempt_id,
            bead_id: prepared.patch.bead_id ?? cur.bead_id
          })
        );
        const record = next.attempt_failure_resumes[cur.bead_id];
        const reservation = record?.reservation;
        if (
          reservation?.child_attempt_id === attempt_id &&
          hasFailureResumeLaunchEvidence(next, attempt_id)
        ) {
          next.attempts[attempt_id].resumed_from =
            reservation.failed_attempt_id;
          record.reservation = null;
        }
        const request = input.failure_resume;
        if (
          request &&
          patch.status === 'failed' &&
          !reservation &&
          !hasActiveDiscardOperation(next, cur.bead_id) &&
          (record?.fingerprints.length ?? 0) < ATTEMPT_FAILURE_RESUME_MAX &&
          !record?.fingerprints.includes(request.fingerprint)
        ) {
          next.attempt_failure_resumes[cur.bead_id] = {
            fingerprints: [
              ...(record?.fingerprints ?? []),
              request.fingerprint
            ],
            reservation: { ...request, failed_attempt_id: attempt_id }
          };
        }
        if (
          cur.verify_repair &&
          (typeof patch.pid === 'number' ||
            (cur.transport === 'hub' &&
              (patch.hub_phase === 'live' || typeof patch.exit === 'number')))
        ) {
          for (const repair of Object.values(next.verify_repairs)) {
            const reserved = repair.reservation;
            if (reserved?.attempt_id === attempt_id && !reserved.launched) {
              reserved.launched = true;
              repair.count += 1;
            }
          }
        }
        if (
          cur.verify_repair &&
          cur.retry &&
          cur.pr_url &&
          (patch.status === 'done' || patch.status === 'stopped') &&
          next.verify_repairs[cur.pr_url]?.last_request?.attempt_id ===
            attempt_id
        ) {
          next.lineages = next.lineages.filter(
            (row) =>
              row.bead_id !== cur.bead_id ||
              row.origin_attempt_id !== cur.retry?.origin_attempt_id
          );
        }
        return true;
      });
      consumeTerminalReceipts(result, prepared.files, prepared.drain);
      return result;
    },

    /**
     * Close one matched reservation, or reset the whole Bead budget for a human resume.
     *
     * @param {string} workspace
     * @param {{ bead_id: string, child_attempt_id?: string }} input
     */
    clearAttemptFailureResume(workspace, { bead_id, child_attempt_id }) {
      return applyUnconditional(workspace, (next) => {
        const reservation = next.attempt_failure_resumes[bead_id]?.reservation;
        if (
          child_attempt_id &&
          reservation?.child_attempt_id !== child_attempt_id
        ) {
          return false;
        }
        return clearFailureResume(
          next,
          bead_id,
          child_attempt_id === undefined
        );
      });
    },

    /**
     * Pause one attempt and bind it to its provider target (UI-3v1h §5.2).
     *
     * A target with an account, and every outage, is server-global: it is
     * created or merged in the global store FIRST, and only then does one
     * queue write pause the attempt, add its membership, and record the
     * switch verdict and receipt. A crash between the two leaves a global
     * target that gates and probes like any other; the attempt is re-held by
     * the restart's own settlement, and the merge makes that re-entry
     * idempotent. A global write failure throws before the queue is touched
     * (§6). An account-unresolved `usage_limit` target stays in this
     * workspace's own `provider_hold` exactly as before (§5.1).
     *
     * An attempt the switch moves to another account gets its
     * `account_switch` receipt INSTEAD of a membership: it no longer waits on
     * the target, which keeps standing for everyone else (§5.4). That is what
     * lets the stale-receipt rule read a live membership as "held again after
     * the receipt" for both receipt kinds.
     *
     * `cross_runner` binds an attempt of another runner — a session whose
     * delegated leaf hit the target's account limit (UI-gggh §3.3). Its
     * membership carries no switch state, inherits none from a sibling, and
     * never takes a switch verdict.
     *
     * @param {string} workspace
     * @param {{ attempt_id: string, patch: Partial<Attempt>, runner: string, target: ProviderTarget, auto_switch?: { candidate_account: string|null }, cross_runner?: boolean, expected_revision?: number }} input
     * @returns {QueueOpResult & { entered?: boolean, generation?: number, target_id?: string, origin?: string }}
     */
    holdProviderAttempt(workspace, input) {
      const snapshot = ensureLoaded(workspace);
      if (
        input.expected_revision !== undefined &&
        input.expected_revision !== snapshot.revision
      ) {
        return {
          ok: false,
          conflict: true,
          queue: exportQueue(workspace, snapshot)
        };
      }
      const target = normalizeProviderTarget(input.target);
      if (
        !target ||
        input.runner.length === 0 ||
        !ensureLoaded(workspace).attempts[input.attempt_id]
      ) {
        return {
          ok: false,
          conflict: false,
          queue: exportQueue(workspace, ensureLoaded(workspace))
        };
      }
      const prepared = terminalReceiptPatch(
        workspace,
        input.attempt_id,
        input.patch
      );
      const global =
        providerTargetScope(target) === 'unresolved'
          ? null
          : provider_holds.enter({
              runner: input.runner,
              origin: keyFor(workspace),
              target
            });
      if (providerTargetScope(target) !== 'unresolved' && !global) {
        return {
          ok: false,
          conflict: false,
          queue: exportQueue(workspace, ensureLoaded(workspace))
        };
      }
      let entered = global ? global.entered : false;
      let generation = global ? global.generation : 0;
      const result = applyUnconditional(workspace, (next) => {
        const current = next.attempts[input.attempt_id];
        if (!current) {
          return false;
        }
        next.attempts[input.attempt_id] = makeAttempt({
          ...current,
          ...prepared.patch,
          attempt_id: current.attempt_id,
          bead_id: current.bead_id
        });
        if (global) {
          if (input.cross_runner === true) {
            next.provider_hold_members[input.attempt_id] = {
              runner: input.runner,
              target_id: global.target_id,
              account: target.account,
              cross_runner: true,
              limit_kind: target.limit_kind ?? 'account',
              auto_switch: null,
              switch_ready_at: null,
              switch_ready_account: null
            };
            return true;
          }
          const siblings = Object.values(next.provider_hold_members).filter(
            (member) =>
              member.target_id === global.target_id &&
              member.cross_runner !== true
          );
          const decision =
            target.kind === 'usage_limit' && input.auto_switch
              ? switchDecision(
                  next,
                  input.runner,
                  input.auto_switch.candidate_account
                )
              : null;
          if (decision === 'switch') {
            delete next.provider_hold_members[input.attempt_id];
            bindMemberSwitch(next, global.target_id, null);
            if (
              !next.auto_resume_pending.some(
                (candidate) => candidate.attempt_id === input.attempt_id
              )
            ) {
              next.auto_resume_pending.push({
                attempt_id: input.attempt_id,
                generation: global.generation,
                account: input.auto_switch?.candidate_account ?? null,
                kind: 'account_switch',
                ...(typeof target.account === 'string'
                  ? { switched_from: target.account }
                  : {})
              });
            }
            return true;
          }
          const lead = siblings[0];
          next.provider_hold_members[input.attempt_id] = {
            runner: input.runner,
            target_id: global.target_id,
            account: target.account,
            auto_switch: lead?.auto_switch ?? null,
            switch_ready_at: lead?.switch_ready_at ?? null,
            switch_ready_account: lead?.switch_ready_account ?? null
          };
          if (decision !== null) {
            bindMemberSwitch(next, global.target_id, decision);
          }
          return true;
        }
        let hold = next.provider_hold[input.runner];
        if (!hold) {
          let last_generation = 0;
          for (const candidate of Object.values(next.provider_hold)) {
            last_generation = Math.max(last_generation, candidate.generation);
          }
          for (const pending of next.auto_resume_pending) {
            last_generation = Math.max(last_generation, pending.generation);
          }
          hold = {
            since: now(),
            generation: last_generation + 1,
            targets: []
          };
          next.provider_hold[input.runner] = hold;
        }
        generation = hold.generation;
        const existing = hold.targets.find(
          (candidate) =>
            candidate.kind === target.kind &&
            candidate.model === target.model &&
            candidate.account === target.account
        );
        /** @type {ProviderTarget} */
        let stored_target;
        if (existing) {
          existing.detail = target.detail;
          existing.last_error = target.last_error;
          existing.resets_at = target.resets_at;
          existing.rearm_count = Math.max(
            existing.rearm_count,
            target.rearm_count
          );
          if (target.limit_kind !== undefined) {
            existing.limit_kind = target.limit_kind;
          }
          if (!existing.attempt_ids.includes(input.attempt_id)) {
            existing.attempt_ids.push(input.attempt_id);
          }
          stored_target = existing;
        } else {
          entered = true;
          stored_target = {
            ...target,
            attempt_ids: [...new Set([...target.attempt_ids, input.attempt_id])]
          };
          hold.targets.push(stored_target);
        }
        if (target.kind === 'usage_limit' && input.auto_switch) {
          const candidate_account = input.auto_switch.candidate_account;
          const decision = switchDecision(
            next,
            input.runner,
            candidate_account
          );
          if (decision !== 'switch') {
            stored_target.auto_switch = decision;
          } else {
            stored_target.auto_switch = null;
            const receipt = {
              attempt_id: input.attempt_id,
              generation: hold.generation,
              account: candidate_account,
              kind: /** @type {const} */ ('account_switch')
            };
            if (
              !next.auto_resume_pending.some(
                (candidate) => candidate.attempt_id === input.attempt_id
              )
            ) {
              next.auto_resume_pending.push(receipt);
            }
          }
        }
        return true;
      });
      consumeTerminalReceipts(result, prepared.files, prepared.drain);
      if (!result.ok) {
        return result;
      }
      return {
        ...result,
        entered,
        generation,
        ...(global
          ? { target_id: global.target_id, origin: global.origin }
          : {})
      };
    },

    /**
     * Change one provider target while preserving its identity binding.
     *
     * A global target is addressed by `target_id` (a probe may have changed
     * its `kind` since the caller read it), or by its merge key within the
     * given generation. Its observation fields live in the global store; the
     * `switch_ready_*` pair is this workspace's policy verdict and lands on its
     * memberships (UI-3v1h §5.1). Anything else is one of the workspace's own
     * account-unresolved targets, patched in place as before.
     *
     * @param {string} workspace
     * @param {{ runner: string, generation: number, kind: 'outage'|'usage_limit', model: string, account: string|null, target_id?: string, patch: Partial<ProviderTarget> }} input
     * @returns {QueueOpResult}
     */
    updateProviderTarget(workspace, input) {
      const located =
        typeof input.target_id === 'string'
          ? provider_holds.find(input.target_id)
          : provider_holds.findBy({
              runner: input.runner,
              kind: input.kind,
              model: input.model,
              account: input.account
            });
      if (
        located &&
        located.runner === input.runner &&
        (typeof input.target_id === 'string' ||
          located.generation === input.generation)
      ) {
        const target_id = located.target.target_id;
        /** @type {Parameters<typeof provider_holds.update>[1]} */
        const observed = {};
        for (const key of /** @type {const} */ ([
          'kind',
          'detail',
          'last_error',
          'resets_at',
          'rearm_count',
          'next_probe_at'
        ])) {
          if (Object.hasOwn(input.patch, key)) {
            /** @type {any} */ (observed)[key] = input.patch[key];
          }
        }
        if (Object.keys(observed).length > 0) {
          provider_holds.update(target_id, observed);
        }
        if (!Object.hasOwn(input.patch, 'switch_ready_at')) {
          return {
            ok: true,
            conflict: false,
            queue: exportQueue(workspace, ensureLoaded(workspace))
          };
        }
        return applyUnconditional(workspace, (next) => {
          const members = Object.values(next.provider_hold_members).filter(
            (member) => member.target_id === target_id
          );
          if (members.length === 0) {
            return false;
          }
          const ready_at = input.patch.switch_ready_at;
          const ready_account = input.patch.switch_ready_account;
          const policy =
            input.runner === 'claude' || input.runner === 'codex'
              ? limitPolicyOf(next, input.runner)
              : null;
          for (const member of members) {
            const valid =
              member.auto_switch === 'none' &&
              policy?.mode === 'switch' &&
              typeof ready_at === 'number' &&
              Number.isFinite(ready_at) &&
              typeof ready_account === 'string' &&
              policy.accounts.includes(ready_account);
            member.switch_ready_at = valid ? ready_at : null;
            member.switch_ready_account = valid ? ready_account : null;
          }
          return true;
        });
      }
      return applyUnconditional(workspace, (next) => {
        const hold = next.provider_hold[input.runner];
        if (!hold || hold.generation !== input.generation) {
          return false;
        }
        const target = hold.targets.find(
          (candidate) =>
            candidate.kind === input.kind &&
            candidate.model === input.model &&
            candidate.account === input.account
        );
        if (!target) {
          return false;
        }
        if (
          input.patch.kind === 'outage' ||
          input.patch.kind === 'usage_limit'
        ) {
          target.kind = input.patch.kind;
        }
        if (typeof input.patch.detail === 'string') {
          target.detail = input.patch.detail;
        }
        if (typeof input.patch.last_error === 'string') {
          target.last_error = input.patch.last_error;
        }
        if (
          input.patch.resets_at === null ||
          (typeof input.patch.resets_at === 'number' &&
            Number.isFinite(input.patch.resets_at))
        ) {
          target.resets_at = input.patch.resets_at;
        }
        if (
          Number.isInteger(input.patch.rearm_count) &&
          Number(input.patch.rearm_count) >= 0
        ) {
          target.rearm_count = Number(input.patch.rearm_count);
        }
        if (
          input.patch.next_probe_at === null ||
          (typeof input.patch.next_probe_at === 'number' &&
            Number.isFinite(input.patch.next_probe_at))
        ) {
          target.next_probe_at = input.patch.next_probe_at;
        }
        if (Object.hasOwn(input.patch, 'switch_ready_at')) {
          const ready_at = input.patch.switch_ready_at;
          const ready_account = input.patch.switch_ready_account;
          const policy =
            input.runner === 'claude' || input.runner === 'codex'
              ? limitPolicyOf(next, input.runner)
              : null;
          const valid =
            target.auto_switch === 'none' &&
            policy?.mode === 'switch' &&
            typeof ready_at === 'number' &&
            Number.isFinite(ready_at) &&
            typeof ready_account === 'string' &&
            policy.accounts.includes(ready_account);
          target.switch_ready_at = valid ? ready_at : null;
          target.switch_ready_account = valid ? ready_account : null;
        }
        return true;
      });
    },

    /**
     * Queue switches for this workspace's still-paused leaves of a none-held
     * global target. The exhausted source stays gated — for every workspace —
     * until its own probe releases it; each switched attempt leaves the target
     * with its receipt (§5.4), the rest keep their membership.
     *
     * @param {string} workspace
     * @param {{ runner: string, generation: number, model: string, account: string, candidate_account: string, target_id?: string }} input
     * @returns {QueueOpResult}
     */
    switchHeldProviderAttempts(workspace, input) {
      const located =
        typeof input.target_id === 'string'
          ? provider_holds.find(input.target_id)
          : provider_holds.findBy({
              runner: input.runner,
              kind: 'usage_limit',
              model: input.model,
              account: input.account
            });
      return applyUnconditional(workspace, (next) => {
        const policy =
          input.runner === 'claude' || input.runner === 'codex'
            ? limitPolicyOf(next, input.runner)
            : null;
        if (
          !located ||
          located.runner !== input.runner ||
          (typeof input.target_id !== 'string' &&
            located.generation !== input.generation) ||
          located.target.kind !== 'usage_limit' ||
          !isProviderUsageLimitDetail(located.target.detail) ||
          located.target.model !== input.model ||
          located.target.account !== input.account ||
          policy?.mode !== 'switch' ||
          !policy.accounts.includes(input.candidate_account) ||
          input.candidate_account === input.account ||
          heldAccountsOf(next).has(input.candidate_account)
        ) {
          return false;
        }
        const target_id = located.target.target_id;
        // A cross-runner member never moves to another account of the target
        // runner (UI-gggh §3.3): its resume account is its own runner's.
        const members = Object.entries(next.provider_hold_members).filter(
          ([, member]) =>
            member.target_id === target_id && member.cross_runner !== true
        );
        if (!members.some(([, member]) => member.auto_switch === 'none')) {
          return false;
        }
        let queued = false;
        for (const [attempt_id, member] of members) {
          if (!heldLimitLeaf(next, attempt_id)) {
            continue;
          }
          next.auto_resume_pending.push({
            attempt_id,
            generation: located.generation,
            account: input.candidate_account,
            kind: 'account_switch',
            switched_from: member.account ?? input.account
          });
          delete next.provider_hold_members[attempt_id];
          queued = true;
        }
        if (queued) {
          bindMemberSwitch(next, target_id, null);
        }
        return queued;
      });
    },

    /**
     * This workspace's wait-follow members (UI-np4t §4.1): the runner's policy
     * waits, the bound global target is an account-scoped `usage_limit`, and
     * the attempt is a held usage-limit leaf. Read-only.
     *
     * @param {string} workspace
     * @returns {Array<{ attempt_id: string, bead_id: string, runner: string, target_id: string, account: string, model: string }>}
     */
    waitFollowMembers(workspace) {
      const q = ensureLoaded(workspace);
      /** @type {Array<{ attempt_id: string, bead_id: string, runner: string, target_id: string, account: string, model: string }>} */
      const members = [];
      for (const [attempt_id, member] of Object.entries(
        q.provider_hold_members
      )) {
        if (!waitMemberOf(q, attempt_id, member)) {
          continue;
        }
        const located = provider_holds.find(member.target_id);
        if (
          !located ||
          located.runner !== member.runner ||
          located.target.kind !== 'usage_limit' ||
          typeof located.target.account !== 'string'
        ) {
          continue;
        }
        members.push({
          attempt_id,
          bead_id: q.attempts[attempt_id].bead_id,
          runner: member.runner,
          target_id: member.target_id,
          account: /** @type {string} */ (member.account),
          model: located.target.model
        });
      }
      return members;
    },

    /**
     * Whether a wait receipt's attempt is still the held usage-limit leaf the
     * consume-time judgment (UI-np4t §4.3) is for: the attempt rule with its
     * own receipt allowed, and no live membership. Any other attempt takes the
     * ordinary receipt path, whose resume refuses it. Read-only.
     *
     * @param {string} workspace
     * @param {string} attempt_id
     * @returns {boolean}
     */
    waitReceiptJudgeable(workspace, attempt_id) {
      const q = ensureLoaded(workspace);
      return (
        heldLimitLeaf(q, attempt_id, true) &&
        !Object.hasOwn(q.provider_hold_members, attempt_id)
      );
    },

    /**
     * Apply one follow pass's verdicts (UI-np4t §4.2 steps 3·4). Each verdict
     * names the membership it was judged on — its target and account — and
     * is re-read here with the runner policy (`wait`) and the attempt rule; a
     * moved verdict also re-reads that its target still stands. A move rebinds
     * the membership onto the resolved account's `usage_limit` target with
     * this workspace's switch verdict; a release removes the membership and
     * pushes the follow receipt in the same write, so the resume right is
     * never on neither.
     *
     * @param {string} workspace
     * @param {{ runner: string, members: Array<{ attempt_id: string, target_id: string, account: string, to_target_id: string|null }> }} input
     * @returns {QueueOpResult & { moved: string[], released: string[] }}
     */
    followHeldProviderAttempts(workspace, input) {
      /** @type {string[]} */
      const moved = [];
      /** @type {string[]} */
      const released = [];
      const result = applyUnconditional(workspace, (next) => {
        if (!waitPolicyOf(next, input.runner)) {
          return false;
        }
        const verdict = /** @type {'disabled'|'unconfigured'|'none'} */ (
          switchDecision(next, input.runner, null)
        );
        for (const decision of input.members) {
          const member = next.provider_hold_members[decision.attempt_id];
          if (
            !member ||
            member.runner !== input.runner ||
            member.target_id !== decision.target_id ||
            member.account !== decision.account ||
            !waitMemberOf(next, decision.attempt_id, member)
          ) {
            continue;
          }
          const source = provider_holds.find(member.target_id);
          if (
            !source ||
            source.runner !== input.runner ||
            source.target.kind !== 'usage_limit' ||
            typeof source.target.account !== 'string'
          ) {
            continue;
          }
          if (decision.to_target_id === null) {
            next.auto_resume_pending.push({
              attempt_id: decision.attempt_id,
              generation: source.generation,
              account: null,
              kind: 'account_switch',
              switched_from: decision.account,
              origin: 'wait_follow',
              held_account: decision.account
            });
            delete next.provider_hold_members[decision.attempt_id];
            released.push(decision.attempt_id);
            continue;
          }
          const to = provider_holds.find(decision.to_target_id);
          if (
            !to ||
            to.runner !== input.runner ||
            to.target.kind !== 'usage_limit' ||
            typeof to.target.account !== 'string' ||
            to.target.account === decision.account
          ) {
            continue;
          }
          next.provider_hold_members[decision.attempt_id] = {
            runner: input.runner,
            target_id: to.target.target_id,
            account: to.target.account,
            auto_switch: verdict,
            switch_ready_at: null,
            switch_ready_account: null
          };
          moved.push(decision.attempt_id);
        }
        return moved.length + released.length > 0;
      });
      return {
        ...result,
        moved: result.ok ? moved : [],
        released: result.ok ? released : []
      };
    },

    /**
     * Consume-time rebind of a wait receipt (UI-np4t §4.3 step 1): the
     * resolved account is held by a `usage_limit` target, so instead of a
     * launch the receipt is deleted and a membership on that target created
     * in one write. The receipt (same attempt and generation, still marked),
     * the target's global presence, and the attempt rule are re-read; on any
     * mismatch nothing is written and the receipt stays, so the resume right
     * survives as either the receipt or the membership.
     *
     * @param {string} workspace
     * @param {{ attempt_id: string, generation: number, target_id: string }} input
     * @returns {QueueOpResult}
     */
    rebindWaitReceipt(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        const index = waitReceiptIndex(next, input);
        const attempt = next.attempts[input.attempt_id];
        const located = provider_holds.find(input.target_id);
        if (
          index < 0 ||
          !attempt ||
          !located ||
          located.runner !== attempt.runner ||
          located.target.kind !== 'usage_limit' ||
          typeof located.target.account !== 'string' ||
          Object.hasOwn(next.provider_hold_members, input.attempt_id) ||
          !heldLimitLeaf(next, input.attempt_id, true)
        ) {
          return false;
        }
        next.auto_resume_pending.splice(index, 1);
        next.provider_hold_members[input.attempt_id] = {
          runner: located.runner,
          target_id: located.target.target_id,
          account: located.target.account,
          auto_switch: /** @type {'disabled'|'unconfigured'|'none'} */ (
            switchDecision(next, located.runner, null)
          ),
          switch_ready_at: null,
          switch_ready_account: null
        };
        return true;
      });
    },

    /**
     * Consume-time no-progress cap of a wait receipt resuming on the account
     * it waited on (UI-np4t §4.3 step 3): at the cap the receipt is deleted
     * and the same `no_progress` permanent refusal a settlement-time cap
     * writes lands in one write. Below the cap — or when the receipt moved —
     * nothing is written.
     *
     * @param {string} workspace
     * @param {{ attempt_id: string, generation: number }} input
     * @returns {QueueOpResult}
     */
    disarmCappedWaitReceipt(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        const index = waitReceiptIndex(next, input);
        const attempt = next.attempts[input.attempt_id];
        if (
          index < 0 ||
          !attempt ||
          !providerAutoResumeCapped(next.attempts, attempt)
        ) {
          return false;
        }
        next.auto_resume_pending.splice(index, 1);
        next.attempts[input.attempt_id] = makeAttempt({
          ...attempt,
          auto_resume_refused: 'no_progress',
          auto_resume_refusal: {
            at: now(),
            count: 1,
            kind: 'permanent',
            next_at: null
          }
        });
        return true;
      });
    },

    /**
     * Read the repo's reactive switch inputs for the target's resumable
     * leaf members. Each limit kind has its own candidate eligibility.
     *
     * @param {string} workspace
     * @param {import('./provider-holds.js').GlobalProviderTarget} target
     * @returns {{ allowed: string[], candidate_order: ProviderLimitPolicy['candidate_order'], held_accounts: Set<string>, groups: CrossCandidateGroup[] }|null}
     */
    crossCandidateInputs(workspace, target) {
      const q = ensureLoaded(workspace);
      const runner = Object.values(q.provider_hold_members).find(
        (member) => member.target_id === target.target_id && member.cross_runner
      )?.runner;
      if (runner !== 'claude' && runner !== 'codex') {
        return null;
      }
      const policy = limitPolicyOf(q, runner);
      if (
        load_failures.has(keyFor(workspace)) ||
        policy.mode !== 'switch' ||
        policy.accounts.length === 0
      ) {
        return null;
      }
      /** @type {Map<string, CrossCandidateGroup>} */
      const groups = new Map();
      for (const attempt_id of Object.keys(q.provider_hold_members)) {
        const limit_kind = crossCandidateLimitKind(q, attempt_id, target);
        if (limit_kind === null) {
          continue;
        }
        const attempt = q.attempts[attempt_id];
        const review = attempt.cause_detail?.claude_review;
        if (runner === 'claude' && review) {
          if (claudeReviewHeld(q, attempt, target, review)) {
            groups.set('review:' + attempt_id, {
              limit_kind,
              attempt_ids: [attempt_id],
              review
            });
          }
          continue;
        }
        let group = groups.get(limit_kind);
        if (!group) {
          group = { limit_kind, attempt_ids: [] };
          groups.set(limit_kind, group);
        }
        group.attempt_ids.push(attempt_id);
      }
      return groups.size > 0
        ? {
            allowed: policy.accounts,
            candidate_order: policy.candidate_order,
            held_accounts: heldAccountsOf(q),
            groups: [...groups.values()]
          }
        : null;
    },

    /**
     * @param {string} workspace
     * @param {ProviderTargetLocation} source
     */
    agyReviewMembers(workspace, source) {
      const q = ensureLoaded(workspace);
      if (load_failures.has(keyFor(workspace))) {
        return [];
      }
      return Object.keys(q.provider_hold_members).filter(
        (attempt_id) =>
          q.provider_hold_members[attempt_id].runner === 'agy' &&
          q.provider_hold_members[attempt_id].target_id ===
            source.target.target_id &&
          (q.attempts[attempt_id]?.runner === 'agy' ||
            q.attempts[attempt_id]?.cause_detail?.agy_review?.state ===
              'held') &&
          (heldLimitLeaf(q, attempt_id) ||
            (q.attempts[attempt_id]?.status === 'running' &&
              q.attempts[attempt_id].leaf_limit_question !== null))
      );
    },

    /**
     * Move only the selected parent from the hold into a durable reservation.
     *
     * @param {string} workspace
     * @param {{ attempt_id: string, source: ProviderTargetLocation, account: string|null, reason?: string, candidate_email?: string }} input
     */
    settleAgyReviewMember(
      workspace,
      { attempt_id, source, account, reason, candidate_email }
    ) {
      return applyUnconditional(workspace, (next) => {
        const attempt = next.attempts[attempt_id];
        const member = next.provider_hold_members[attempt_id];
        const review = attempt?.cause_detail?.agy_review;
        if (
          !attempt ||
          (attempt.runner !== 'agy' && review?.state !== 'held') ||
          member?.runner !== 'agy' ||
          source.runner !== 'agy' ||
          member.target_id !== source.target.target_id ||
          member.account !== source.target.account ||
          (review && review.model !== source.target.model) ||
          (review?.codex_review &&
            (!heldLimitLeaf(next, attempt_id) ||
              latestImplementationSources(next.attempts).get(attempt.bead_id)
                ?.attempt_id !== attempt_id)) ||
          !isDeepStrictEqual(provider_holds.find(member.target_id), source)
        ) {
          return false;
        }
        const question =
          attempt.status === 'running' ? attempt.leaf_limit_question : null;
        if (
          account !== null &&
          ((!question && !heldLimitLeaf(next, attempt_id)) ||
            (account !== member.account &&
              ((candidate_email !== undefined &&
                switchDecision(next, 'agy', candidate_email) !== 'switch') ||
                provider_holds.findBy({
                  runner: 'agy',
                  kind: 'usage_limit',
                  account,
                  model: source.target.model
                }))))
        ) {
          return false;
        }
        if (question) {
          delete next.provider_hold_members[attempt_id];
          next.attempts[attempt_id] = makeAttempt({
            ...attempt,
            leaf_limit_question:
              account && !providerAutoResumeCapped(next.attempts, attempt)
                ? {
                    ...question,
                    ready: {
                      account,
                      generation: source.generation,
                      ...(attempt.agy_isolated
                        ? { runner: /** @type {const} */ ('agy') }
                        : {})
                    }
                  }
                : question
          });
          return true;
        }
        const refused =
          reason ??
          review?.reason ??
          (providerAutoResumeCapped(next.attempts, attempt)
            ? 'no_progress'
            : null);
        const reservation =
          account && !refused && review?.input && review.session_id
            ? { account, launch_id: `agy-impl-review-retry-${randomUUID()}` }
            : null;
        delete next.provider_hold_members[attempt_id];
        const parent_ready =
          account !== null &&
          review?.codex_review !== true &&
          !reason &&
          !reservation &&
          attempt.session_id &&
          !providerAutoResumeCapped(next.attempts, attempt);
        if (parent_ready) {
          next.auto_resume_pending.push({
            attempt_id,
            generation: source.generation,
            account: null,
            kind: 'provider_outage',
            ...(attempt.agy_isolated && account
              ? { agy_account_key: account }
              : {})
          });
        }
        next.attempts[attempt_id] = makeAttempt({
          ...attempt,
          status: reservation || parent_ready ? 'paused' : 'waiting',
          cause:
            reservation || parent_ready
              ? attempt.cause
              : 'session_recovery_wait',
          cause_detail: {
            ...attempt.cause_detail,
            ...(!reservation && !parent_ready
              ? { recovery: { reason: 'provider', disposition: 'wait' } }
              : {}),
            ...(review
              ? {
                  agy_review: {
                    ...review,
                    state: reservation ? 'reserved' : 'unconfirmed',
                    reason: reservation
                      ? null
                      : (refused ?? 'review_input_unavailable'),
                    reservation
                  }
                }
              : {})
          }
        });
        return true;
      });
    },

    /**
     * @param {string} workspace
     * @param {string} attempt_id
     * @param {NonNullable<Attempt['leaf_limit_question']>} question
     * @param {boolean} [recovery_close]
     */
    finishLeafLimitQuestion(
      workspace,
      attempt_id,
      question,
      recovery_close = false
    ) {
      return applyUnconditional(workspace, (next) => {
        const attempt = next.attempts[attempt_id];
        if (
          !attempt ||
          attempt.status !== 'running' ||
          !isDeepStrictEqual(attempt.leaf_limit_question, question)
        ) {
          return false;
        }
        delete next.provider_hold_members[attempt_id];
        if (
          !recovery_close ||
          attempt.hub_phase !== 'closed' ||
          !question.ready
        ) {
          const cause_detail = { ...attempt.cause_detail };
          delete cause_detail.agy_review;
          next.attempts[attempt_id] = makeAttempt({
            ...attempt,
            cause_detail,
            leaf_limit_question: null
          });
          return true;
        }
        const review = attempt.cause_detail?.agy_review;
        const reservation =
          review?.input && review.session_id
            ? {
                account: question.ready.account,
                launch_id: `agy-impl-review-retry-${randomUUID()}`
              }
            : null;
        next.attempts[attempt_id] = makeAttempt({
          ...attempt,
          status: 'paused',
          cause: 'provider_outage:usage_limit',
          finished_at: now(),
          ...(review && reservation
            ? {
                cause_detail: {
                  ...attempt.cause_detail,
                  agy_review: { ...review, state: 'reserved', reservation }
                }
              }
            : {})
        });
        if (!reservation) {
          next.auto_resume_pending.push({
            attempt_id,
            generation: question.ready.generation,
            account: null,
            kind: 'provider_outage',
            ...(question.ready.runner === 'agy'
              ? { agy_account_key: question.ready.account }
              : {})
          });
        }
        return true;
      });
    },

    /**
     * @param {string} workspace
     * @param {string} attempt_id
     * @param {AgyReviewRecovery} expected
     * @param {AgyReviewRecovery} replacement
     */
    updateAgyReviewRecovery(workspace, attempt_id, expected, replacement) {
      return applyUnconditional(workspace, (next) => {
        const attempt = next.attempts[attempt_id];
        if (
          !attempt ||
          !isDeepStrictEqual(attempt.cause_detail?.agy_review, expected) ||
          (replacement.state === 'consuming' &&
            !heldLimitLeaf(next, attempt_id))
        ) {
          return false;
        }
        const unconfirmed = replacement.state === 'unconfirmed';
        next.attempts[attempt_id] = makeAttempt({
          ...attempt,
          ...(unconfirmed
            ? { status: 'waiting', cause: 'session_recovery_wait' }
            : {}),
          cause_detail: {
            ...attempt.cause_detail,
            ...(unconfirmed
              ? { recovery: { reason: 'provider', disposition: 'wait' } }
              : {}),
            agy_review: replacement
          }
        });
        return true;
      });
    },

    /**
     * @param {string} workspace
     * @param {string} prior_id
     * @param {string} child_id
     * @param {AgyReviewRecovery} expected
     */
    markAgyReviewLaunchRequested(workspace, prior_id, child_id, expected) {
      return applyUnconditional(workspace, (next) => {
        const prior = next.attempts[prior_id];
        const child = next.attempts[child_id];
        const review = prior?.cause_detail?.agy_review;
        if (
          prior?.status !== 'paused' ||
          child?.status !== 'running' ||
          child.resumed_from !== prior_id ||
          child.agy_review_launch_requested ||
          review?.state !== 'consuming' ||
          !review.codex_review ||
          !review.reservation ||
          review.reservation.requested ||
          child.agy_review_launch_id !== review.reservation.launch_id ||
          !isDeepStrictEqual(review, expected)
        ) {
          return false;
        }
        review.reservation.requested = true;
        next.attempts[child_id] = makeAttempt({
          ...child,
          agy_review_launch_requested: true
        });
        return true;
      });
    },

    /**
     * @param {string} workspace
     * @param {string} prior_id
     * @param {string} child_id
     * @param {AgyReviewRecovery} expected
     */
    completeCodexAgyReview(workspace, prior_id, child_id, expected) {
      return applyUnconditional(workspace, (next) => {
        const prior = next.attempts[prior_id];
        const child = next.attempts[child_id];
        const review = prior?.cause_detail?.agy_review;
        if (
          prior?.runner !== 'codex' ||
          child?.runner !== 'codex' ||
          child.bead_id !== prior.bead_id ||
          child.resumed_from !== prior_id ||
          child.agy_review_launch_requested !== true ||
          !review?.codex_review ||
          !review.reservation?.requested ||
          child.agy_review_launch_id !== review.reservation.launch_id ||
          !(
            review.state === 'consuming' ||
            (review.state === 'unconfirmed' &&
              review.reason === 'review_retry_outcome_unknown')
          ) ||
          !isDeepStrictEqual(review, expected)
        ) {
          return false;
        }
        next.attempts[prior_id] = makeAttempt({
          ...prior,
          cause_detail: {
            ...prior.cause_detail,
            agy_review: {
              ...review,
              state: 'completed',
              reason: 'review_completed'
            }
          }
        });
        next.attempts[child_id] = makeAttempt({
          ...child,
          agy_review_launch_id: undefined
        });
        return true;
      });
    },

    /**
     * Membership settlement (UI-3v1h §5.4): every membership of this workspace
     * whose global target no longer exists is a released hold. Each one is
     * judged by the rule a per-repository release used — paused,
     * `provider_outage:*`, undismissed, not yet resumed, no discard running —
     * and either disarmed at the no-progress auto-resume cap — listed only in
     * `disarmed_attempt_ids`, its `no_progress` refusal written in the same
     * write (UI-87gn §3.3) — or given a `provider_outage` receipt and listed in
     * `recovered_attempt_ids`. The receipt and the membership's removal are one queue write,
     * so a membership is never gone before its receipt is durable; that is
     * what lets attachment `start()` call this same function and reproduce a
     * release a restart interrupted.
     *
     * A wait-follow member (UI-np4t §4.3) is not judged against the cap here:
     * it gets a `wait_release` receipt with no account, marked with the
     * account it waited on, and its consumption resolves the account and
     * judges the cap. Every other member keeps the rules below.
     *
     * The resume account is the membership's own: an attempt record need not
     * name the held account. `listed` is the account catalog keyed by runner;
     * a membership account the catalog no longer lists resumes on null (normal
     * resolution picks the account, exactly what a release by account absence
     * did), and an unreadable catalog (`null` or absent) keeps the
     * membership's account.
     *
     * The released runner — `runners`, plus the runner of every membership
     * settled here — whose effective hold is now empty also loses this
     * workspace's `provider_gate` admission records, as the per-repository
     * release did for its last target. A workspace with no membership of the
     * released target still loses its records: the global target blocked its
     * rows too.
     *
     * A passing cross candidate settles only the selected members, with the
     * target, policy, candidate, and each membership rechecked in this write.
     *
     * @param {string} workspace
     * @param {{ listed?: Record<string, string[]|null>, runners?: string[], cross_candidate?: { source: ProviderTargetLocation, passed: PassedCrossCandidate[] } }} [options]
     * @returns {QueueOpResult & { pending: AutoResumePending[], disarmed_attempt_ids: string[], recovered_attempt_ids: string[] }}
     */
    settleProviderMembers(workspace, options = {}) {
      const listed = options.listed || {};
      /** @type {Set<string>} */
      const released_runners = new Set(options.runners || []);
      /** @type {AutoResumePending[]} */
      const pending = [];
      /** @type {string[]} */
      const disarmed_attempt_ids = [];
      /** @type {string[]} */
      const recovered_attempt_ids = [];
      const generation = Math.max(1, provider_holds.generation());
      const cross_candidate = options.cross_candidate;
      const result = applyUnconditional(workspace, (next) => {
        /** @type {Map<string, { limit_kind: string, account: string, candidate?: ClaudeReview['candidate'] }>} */
        const passing_members = new Map();
        if (cross_candidate) {
          const { source, passed } = cross_candidate;
          if (
            (source.runner !== 'codex' && source.runner !== 'claude') ||
            source.target.kind !== 'usage_limit' ||
            load_failures.has(keyFor(workspace)) ||
            !isDeepStrictEqual(
              provider_holds.find(source.target.target_id),
              source
            )
          ) {
            return false;
          }
          for (const { account, group, number } of passed) {
            if (switchDecision(next, source.runner, account) === 'switch') {
              for (const attempt_id of group.attempt_ids) {
                /** @type {ClaudeReview['candidate']} */
                let candidate;
                if (group.review) {
                  const attempt = next.attempts[attempt_id];
                  if (
                    source.runner !== 'claude' ||
                    !attempt ||
                    next.provider_hold_members[attempt_id]?.runner !==
                      source.runner ||
                    !claudeReviewHeld(
                      next,
                      attempt,
                      source.target,
                      group.review
                    ) ||
                    !number ||
                    !Number.isSafeInteger(number) ||
                    number < 1 ||
                    group.review.tried.includes(number)
                  ) {
                    continue;
                  }
                  candidate = {
                    account,
                    number,
                    target_id: source.target.target_id,
                    generation: source.generation
                  };
                } else if (
                  next.attempts[attempt_id]?.cause_detail?.claude_review
                ) {
                  continue;
                }
                passing_members.set(attempt_id, {
                  candidate,
                  limit_kind: group.limit_kind,
                  account
                });
              }
            }
          }
        }
        let changed = false;
        const resumed_ids = new Set(
          Object.values(next.attempts)
            .map((attempt) => attempt.resumed_from)
            .filter((id) => typeof id === 'string')
        );
        for (const [attempt_id, member] of Object.entries(
          next.provider_hold_members
        )) {
          if (
            cross_candidate
              ? !passing_members.has(attempt_id) ||
                crossCandidateLimitKind(
                  next,
                  attempt_id,
                  cross_candidate.source.target
                ) !== passing_members.get(attempt_id)?.limit_kind
              : provider_holds.has(member.target_id)
          ) {
            continue;
          }
          delete next.provider_hold_members[attempt_id];
          released_runners.add(member.runner);
          changed = true;
          const attempt = next.attempts[attempt_id];
          const review = attempt?.cause_detail?.agy_review;
          if (attempt?.status === 'running' && attempt.leaf_limit_question) {
            const question = activeLeafLimitQuestion(attempt);
            const account =
              passing_members.get(attempt_id)?.account ?? member.account;
            if (
              (member.runner === 'codex' || member.runner === 'claude') &&
              question &&
              account &&
              !providerAutoResumeCapped(next.attempts, attempt)
            ) {
              next.attempts[attempt_id] = makeAttempt({
                ...attempt,
                leaf_limit_question: {
                  ...question,
                  ready: { account, generation }
                }
              });
            }
            continue;
          }
          if (member.runner === 'agy' && member.cross_runner && review) {
            // A parent a successor, ✕ or a stop already ended only loses its
            // record: a wait written here would stand on the board again.
            if (!heldLimitLeaf(next, attempt_id)) {
              continue;
            }
            next.attempts[attempt_id] = makeAttempt({
              ...attempt,
              status: 'waiting',
              cause: 'session_recovery_wait',
              cause_detail: {
                ...attempt.cause_detail,
                recovery: { reason: 'provider', disposition: 'wait' },
                agy_review: {
                  ...review,
                  state: 'unconfirmed',
                  reason: review.reason ?? 'slot_hold_unavailable',
                  reservation: null
                }
              }
            });
            continue;
          }
          if (
            !attempt ||
            attempt.status !== 'paused' ||
            !attempt.cause?.startsWith('provider_outage:') ||
            typeof attempt.dismissed_at === 'number' ||
            resumed_ids.has(attempt_id) ||
            Object.values(next.discard_operations).some(
              (operation) =>
                operation.attempt_id === attempt_id &&
                discardOperationActive(operation)
            )
          ) {
            continue;
          }
          if (waitMemberOf(next, attempt_id, member)) {
            // A wait-follow member's resume account is the one ordinary
            // resolution picks at consumption, which this settlement cannot
            // know; the cap, which a changed account does not spend, is judged
            // there too (UI-np4t §4.3).
            recovered_attempt_ids.push(attempt_id);
            /** @type {AutoResumePending} */
            const marked = {
              attempt_id,
              generation,
              account: null,
              kind: 'provider_outage',
              origin: 'wait_release',
              held_account: /** @type {string} */ (member.account)
            };
            next.auto_resume_pending.push(marked);
            pending.push(marked);
            continue;
          }
          if (providerAutoResumeCapped(next.attempts, attempt)) {
            // The refusal rides the membership's removal (UI-87gn §3.3), so a
            // capped attempt is never released without its card's reason, and
            // `permanent` keeps the overdue sweep from retrying it.
            next.attempts[attempt_id] = makeAttempt({
              ...attempt,
              auto_resume_refused: 'no_progress',
              auto_resume_refusal: {
                at: now(),
                count: 1,
                kind: 'permanent',
                next_at: null
              }
            });
            disarmed_attempt_ids.push(attempt_id);
            continue;
          }
          recovered_attempt_ids.push(attempt_id);
          const candidate = passing_members.get(attempt_id)?.candidate;
          if (candidate && attempt.cause_detail?.claude_review) {
            next.attempts[attempt_id] = makeAttempt({
              ...attempt,
              cause_detail: {
                ...attempt.cause_detail,
                claude_review: {
                  ...attempt.cause_detail.claude_review,
                  candidate
                }
              }
            });
          }
          const roster = listed[member.runner];
          const account_removed =
            member.cross_runner !== true &&
            member.account !== null &&
            Array.isArray(roster) &&
            !roster.includes(member.account);
          /** @type {AutoResumePending} */
          const receipt = {
            attempt_id,
            generation,
            // A cross-runner member's account belongs to the leaf's runner.
            account:
              member.cross_runner === true || account_removed
                ? null
                : member.account,
            kind: 'provider_outage',
            ...(account_removed ? { account_removed: true } : {})
          };
          if (
            !next.auto_resume_pending.some(
              (candidate) => candidate.attempt_id === attempt_id
            )
          ) {
            next.auto_resume_pending.push(receipt);
          }
          pending.push(receipt);
        }
        if (cross_candidate) {
          return changed;
        }
        const effective = effectiveHoldsOf(next);
        for (const [bead_id, admission] of Object.entries(next.admission)) {
          const runner = admission.gate?.runner;
          if (
            admission.reason === 'provider_gate' &&
            typeof runner === 'string' &&
            released_runners.has(runner) &&
            !effective[runner]
          ) {
            delete next.admission[bead_id];
            changed = true;
          }
        }
        return changed;
      });
      return {
        ...result,
        pending,
        disarmed_attempt_ids,
        recovered_attempt_ids
      };
    },

    /**
     * The largest hold or receipt generation this workspace's queue FILE
     * records, read without caching it (UI-3v1h §5.6): the global counter
     * starts above every generation a migrated queue already handed out, and
     * this read may run before the record migration that must be the queue's
     * first cacher. A queue already in memory is read from memory.
     *
     * @param {string} workspace
     * @returns {number}
     */
    providerGenerationFloor(workspace) {
      const cached = cache.get(keyFor(workspace));
      /** @type {Queue} */
      let q;
      if (cached) {
        q = cached;
      } else {
        try {
          q = normalizeQueue(
            JSON.parse(fs.readFileSync(filePathFor(workspace), 'utf8'))
          );
        } catch {
          return 0;
        }
      }
      let floor = 0;
      for (const hold of Object.values(q.provider_hold)) {
        floor = Math.max(floor, hold.generation);
      }
      for (const entry of q.auto_resume_pending) {
        floor = Math.max(floor, entry.generation);
      }
      return floor;
    },

    /**
     * Move this workspace's account-bound and outage targets into the global
     * store (UI-3v1h §5.6). Per target: global create-or-merge first (origin
     * is this workspace), then ONE queue write that turns its `attempt_ids`
     * into memberships carrying the target's account and switch state and
     * drops the original, then a readback. Account-unresolved targets stay.
     * Running it again finds nothing to move; a run that stopped part-way is
     * finished by the next start, the merge making the re-entry idempotent.
     *
     * An attempt with a pending `account_switch` receipt gets no membership:
     * a switched attempt no longer waits on its source target (§5.4), and a
     * membership would make the stale rule drop the receipt the per-repository
     * rule kept. Such a receipt only gains the source account as its
     * `switched_from` when it lacks one; every other receipt is left untouched.
     *
     * @param {string} workspace
     * @returns {{ ok: boolean, migrated: number }}
     */
    migrateProviderHolds(workspace) {
      const origin = keyFor(workspace);
      const source = ensureLoaded(workspace);
      /** @type {Array<{ runner: string, target: ProviderTarget, entry: NonNullable<ReturnType<typeof provider_holds.enter>> }>} */
      const moves = [];
      for (const [runner, hold] of Object.entries(source.provider_hold)) {
        for (const target of hold.targets) {
          if (providerTargetScope(target) === 'unresolved') {
            continue;
          }
          const entry = provider_holds.enter({
            runner,
            origin,
            since: hold.since,
            target
          });
          if (entry) {
            moves.push({ runner, target, entry });
          }
        }
      }
      if (moves.length === 0) {
        return { ok: true, migrated: 0 };
      }
      const result = applyUnconditional(workspace, (next) => {
        for (const { runner, target, entry } of moves) {
          const hold = next.provider_hold[runner];
          if (!hold) {
            continue;
          }
          hold.targets = hold.targets.filter(
            (candidate) =>
              !(
                candidate.kind === target.kind &&
                candidate.model === target.model &&
                candidate.account === target.account
              )
          );
          if (hold.targets.length === 0) {
            delete next.provider_hold[runner];
          }
          for (const attempt_id of target.attempt_ids) {
            if (!next.attempts[attempt_id]) {
              continue;
            }
            const switch_receipt = next.auto_resume_pending.find(
              (receipt) =>
                receipt.attempt_id === attempt_id &&
                receipt.kind === 'account_switch' &&
                receipt.origin !== 'live_preempt'
            );
            if (switch_receipt) {
              // The source target leaves this queue here, and the attempt
              // record need not name the account it switched away from: the
              // receipt keeps it, or the switch recovery has nothing to name.
              if (
                typeof switch_receipt.switched_from !== 'string' &&
                typeof target.account === 'string'
              ) {
                switch_receipt.switched_from = target.account;
              }
              continue;
            }
            const auto_switch = target.auto_switch ?? null;
            next.provider_hold_members[attempt_id] = {
              runner,
              target_id: entry.target_id,
              account: target.account,
              auto_switch,
              switch_ready_at:
                auto_switch === 'none'
                  ? (target.switch_ready_at ?? null)
                  : null,
              switch_ready_account:
                auto_switch === 'none'
                  ? (target.switch_ready_account ?? null)
                  : null
            };
          }
        }
        return true;
      });
      if (!result.ok) {
        return { ok: false, migrated: 0 };
      }
      try {
        const readback = normalizeQueue(
          JSON.parse(fs.readFileSync(filePathFor(workspace), 'utf8'))
        );
        const left = Object.values(readback.provider_hold).some((hold) =>
          hold.targets.some(
            (target) => providerTargetScope(target) !== 'unresolved'
          )
        );
        if (left) {
          log('provider hold migration readback disagrees for %s', workspace);
          return { ok: false, migrated: moves.length };
        }
      } catch (err) {
        log(
          'provider hold migration readback failed for %s: %s',
          workspace,
          errorDetail(err)
        );
        return { ok: false, migrated: moves.length };
      }
      return { ok: true, migrated: moves.length };
    },

    /**
     * Return an unlaunched review to its original probe in one queue write.
     * Never recreate or edit a global hold after its generation has moved.
     *
     * @param {string} workspace
     * @param {AutoResumePending} pending
     * @param {ClaudeReview} expected
     */
    rebindClaudeReviewReceipt(workspace, pending, expected) {
      return applyUnconditional(workspace, (next) => {
        const { attempt_id } = pending;
        const attempt = next.attempts[attempt_id];
        const { candidate, ...review } = expected;
        const source = candidate && provider_holds.find(candidate.target_id);
        const index = next.auto_resume_pending.findIndex((entry) =>
          isDeepStrictEqual(entry, pending)
        );
        if (
          index < 0 ||
          !candidate ||
          source?.runner !== 'claude' ||
          source.generation !== candidate.generation ||
          source.target.kind !== 'usage_limit' ||
          source.target.model !== review.model ||
          !source.target.account ||
          next.provider_hold_members[attempt_id] ||
          !heldLimitLeaf(next, attempt_id, true) ||
          !isDeepStrictEqual(attempt.cause_detail?.claude_review, expected)
        ) {
          return false;
        }
        next.auto_resume_pending.splice(index, 1);
        next.provider_hold_members[attempt_id] = {
          runner: 'claude',
          target_id: candidate.target_id,
          account: source.target.account,
          cross_runner: true,
          limit_kind: 'account',
          auto_switch: null,
          switch_ready_at: null,
          switch_ready_account: null
        };
        next.attempts[attempt_id] = makeAttempt({
          ...attempt,
          cause_detail: { ...attempt.cause_detail, claude_review: review }
        });
        return true;
      });
    },

    /**
     * Consume one durable resume receipt after its launch was attempted.
     *
     * @param {string} workspace
     * @param {{ attempt_id: string, generation: number }} input
     * @returns {QueueOpResult}
     */
    consumeAutoResumePending(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        const index = next.auto_resume_pending.findIndex(
          (entry) =>
            entry.attempt_id === input.attempt_id &&
            entry.generation === input.generation
        );
        if (index < 0) {
          return false;
        }
        next.auto_resume_pending.splice(index, 1);
        return true;
      });
    },

    /**
     * Drop receipts whose attempt was held again after the receipt (UI-3v1h
     * §5.4): the attempt has a live membership — its target still stands — or
     * sits in one of the workspace's own unresolved targets. A generation that
     * moved is NOT evidence: across workspaces an unrelated hold moves it, and
     * dropping a released target's receipt would leave its attempt with
     * neither a membership nor a refusal for the re-arm sweep to find.
     * `live_preempt` receipts never take part.
     *
     * @param {string} workspace
     * @returns {QueueOpResult & { discarded_attempt_ids?: string[] }}
     */
    discardStaleAutoResumePending(workspace) {
      /** @type {string[]} */
      const discarded_attempt_ids = [];
      const result = applyUnconditional(workspace, (next) => {
        const before = next.auto_resume_pending.length;
        next.auto_resume_pending = next.auto_resume_pending.filter((entry) => {
          if (entry.origin === 'live_preempt') {
            return true;
          }
          const keep = !attemptHeld(next, entry.attempt_id);
          if (!keep) {
            discarded_attempt_ids.push(entry.attempt_id);
          }
          return keep;
        });
        return next.auto_resume_pending.length !== before;
      });
      if (!result.ok && discarded_attempt_ids.length === 0) {
        return { ...result, discarded_attempt_ids: [] };
      }
      return { ...result, discarded_attempt_ids };
    },

    /**
     * Re-arm one refused recovery resume (2026-10-01 stall-reconcile D2) with
     * the receipt a hold release writes. Every durable condition the reconcile
     * sweep selected on is re-read in this mutation: a leaf, undismissed,
     * not-withdrawn `paused` provider-outage attempt whose recovery no
     * standing hold owns (a live hold is the prober's to release — but with
     * server-global holds another account's limit, maybe from another
     * workspace, is not one this attempt waits on, UI-3v1h §5.4), no receipt
     * pending, no discard in flight, and the no-progress auto-resume cap not
     * reached (UI-87gn §3.2).
     *
     * The generation stays above every hold and receipt this workspace knows;
     * a later re-hold makes the attempt a live member again, which is what
     * `discardStaleAutoResumePending` drops this receipt for. A null account
     * lets ordinary resolution pick the account, as an account-less hold
     * release does.
     *
     * @param {string} workspace
     * @param {{ attempt_id: string }} input
     * @returns {QueueOpResult}
     */
    rearmAutoResume(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        const attempt = next.attempts[input.attempt_id];
        if (
          !attempt ||
          attempt.status !== 'paused' ||
          !attempt.cause?.startsWith('provider_outage:') ||
          attempt.withdrawn ||
          typeof attempt.dismissed_at === 'number' ||
          holdOwnsRecovery(next, attempt) ||
          next.auto_resume_pending.some(
            (entry) => entry.attempt_id === attempt.attempt_id
          ) ||
          Object.values(next.attempts).some(
            (candidate) => candidate.resumed_from === attempt.attempt_id
          ) ||
          Object.values(next.discard_operations).some(
            (operation) =>
              operation.attempt_id === attempt.attempt_id &&
              discardOperationActive(operation)
          ) ||
          providerAutoResumeCapped(next.attempts, attempt)
        ) {
          return false;
        }
        let generation = Math.max(1, provider_holds.generation());
        for (const hold of Object.values(next.provider_hold)) {
          generation = Math.max(generation, hold.generation);
        }
        for (const pending of next.auto_resume_pending) {
          generation = Math.max(generation, pending.generation);
        }
        next.auto_resume_pending.push({
          attempt_id: attempt.attempt_id,
          generation,
          account: null,
          kind: 'provider_outage'
        });
        return true;
      });
    },

    /**
     * Clear only runner-wide usage-limit targets after a manual continuation.
     *
     * @param {string} workspace
     * @param {{ runner: string, attempt_id: string }} input
     * @returns {QueueOpResult}
     */
    clearManualProviderResumeTarget(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        const hold = next.provider_hold[input.runner];
        if (!hold) {
          return false;
        }
        const targets = hold.targets.filter(
          (target) =>
            !(
              target.kind === 'usage_limit' &&
              target.account === null &&
              target.attempt_ids.includes(input.attempt_id)
            )
        );
        if (targets.length === hold.targets.length) {
          return false;
        }
        if (targets.length === 0) {
          delete next.provider_hold[input.runner];
        } else {
          hold.targets = targets;
        }
        return true;
      });
    },

    /**
     * Persist a pause request before any signal is attempted.
     *
     * @param {string} workspace
     * @param {{ attempt_id: string, kind: 'pause', intent?: AccountPreemptIntent|WithdrawIntent }} input
     * @returns {QueueOpResult}
     */
    requestAttemptControl(workspace, input) {
      const { attempt_id, kind } = input;
      /** @type {string|null} */
      let reason = null;
      const result = applyUnconditional(workspace, (next) => {
        const cur = next.attempts[attempt_id];
        if (!cur) {
          reason = 'attempt_not_found';
          return false;
        }
        if (kind !== 'pause') {
          reason = 'kind_invalid';
          return false;
        }
        if (cur.status !== 'running') {
          reason = 'not_running';
          return false;
        }
        if (cur.control !== null) {
          reason = 'control_exists';
          return false;
        }
        next.attempts[attempt_id] = makeAttempt({
          ...cur,
          control: {
            kind: 'pause',
            phase: 'requested',
            requested_at: now(),
            last_error: null,
            ...(input.intent ? { intent: input.intent } : {})
          }
        });
        if (input.intent?.reason === 'account_preempt') {
          next.auto_resume_pending.push({
            attempt_id,
            generation: 0,
            account: input.intent.to,
            kind: 'account_switch',
            origin: 'live_preempt',
            switched_from: input.intent.from
          });
        }
        return true;
      });
      return reason === null ? result : { ...result, reason };
    },

    /**
     * Advance one durable attempt-control phase with an expected-phase fence.
     *
     * @param {string} workspace
     * @param {{ attempt_id: string, expected_phase: 'requested'|'signaled'|'terminated'|'done'|'failed', next_phase: 'requested'|'signaled'|'terminated'|'done'|'failed', last_error?: string|null }} input
     * @returns {QueueOpResult}
     */
    advanceAttemptControl(workspace, input) {
      const { attempt_id, expected_phase, next_phase, last_error } = input;
      /** @type {string|null} */
      let reason = null;
      const result = applyUnconditional(workspace, (next) => {
        const cur = next.attempts[attempt_id];
        if (!cur || cur.control === null) {
          reason = cur ? 'control_missing' : 'attempt_not_found';
          return false;
        }
        if (cur.control.phase !== expected_phase) {
          reason = 'phase_mismatch';
          return false;
        }
        const allowed = ATTEMPT_CONTROL_TRANSITIONS[expected_phase];
        if (!allowed || !allowed.has(next_phase)) {
          reason = 'transition_invalid';
          return false;
        }
        next.attempts[attempt_id] = makeAttempt({
          ...cur,
          control: {
            ...cur.control,
            phase: next_phase,
            last_error:
              next_phase === 'failed' && typeof last_error === 'string'
                ? last_error
                : null
          }
        });
        return true;
      });
      return reason === null ? result : { ...result, reason };
    },

    /**
     * Atomically finish a terminated pause and mark the attempt resumable.
     *
     * @param {string} workspace
     * @param {{ attempt_id: string, finished_at: number, patch?: Partial<Attempt> }} input
     * @returns {QueueOpResult}
     */
    completeAttemptControl(workspace, input) {
      const { attempt_id, finished_at, patch } = input;
      /** @type {string|null} */
      let reason = null;
      const result = applyUnconditional(workspace, (next) => {
        const cur = next.attempts[attempt_id];
        if (!cur || cur.control === null) {
          reason = cur ? 'control_missing' : 'attempt_not_found';
          return false;
        }
        if (cur.control.phase !== 'terminated') {
          reason = 'phase_mismatch';
          return false;
        }
        // 부모 정산 체인이 TERM 유예 동안 이미 실패로 확정한 attempt는 덮어쓰지
        // 않는다 (UI-qce9 F3): `base_landing_detected` 같은 안전 위반을 사용자
        // pause 성공으로 지우면 안 된다. control은 그대로 `done`까지 전진한다.
        const settled_failed = cur.status === 'failed';
        const intent = cur.control.intent;
        if (intent?.reason === 'withdraw' && !settled_failed) {
          applyWithdrawal(
            next,
            cur,
            {
              at: finished_at,
              from_status: intent.from_status,
              from_cause: intent.from_cause
            },
            {
              ...(patch || {}),
              finished_at,
              control: { ...cur.control, phase: 'done', last_error: null }
            }
          );
          return true;
        }
        const preempt = intent?.reason === 'account_preempt';
        next.attempts[attempt_id] = makeAttempt({
          ...cur,
          ...(patch || {}),
          status: settled_failed ? cur.status : 'paused',
          cause: settled_failed
            ? cur.cause
            : preempt
              ? `account_preempt:${intent.window}`
              : null,
          ...(preempt && !settled_failed
            ? {
                cause_detail: {
                  kind: 'account_preempt',
                  from: intent.from,
                  to: intent.to,
                  window: intent.window,
                  pct: intent.pct
                }
              }
            : {}),
          finished_at,
          control: { ...cur.control, phase: 'done', last_error: null }
        });
        return true;
      });
      return reason === null ? result : { ...result, reason };
    },

    /**
     * Create the bead's durable discard intent and merge fence in one CAS
     * mutation. A fresh duplicate returns the existing active operation
     * without minting a second id or bumping the revision.
     *
     * @param {string} workspace
     * @param {{ expected_revision: number, operation: { operation_id: string, bead_id: string, attempt_id?: string|null, kind?: 'discard'|'stale_work_backup_fresh', process_identity?: { pid: number, pgid: number, started_at: number }|null, source_snapshot: Record<string, unknown> } }} input
     * @returns {QueueOpResult & { reused?: boolean, operation?: DiscardOperation }}
     */
    createDiscardOperation(workspace, input) {
      const { expected_revision, operation } = input;
      const current = ensureLoaded(workspace);
      if (
        expected_revision !== current.revision &&
        (!operation?.attempt_id ||
          !actionRevisionMatches(
            workspace,
            expected_revision,
            targetKeys(operation.bead_id)
          ))
      ) {
        return {
          ok: false,
          conflict: true,
          queue: exportQueue(workspace, current)
        };
      }
      const existing = Object.values(current.discard_operations).find(
        (item) =>
          item.bead_id === operation?.bead_id && discardOperationActive(item)
      );
      if (existing) {
        return {
          ok: true,
          conflict: false,
          reused: true,
          operation: clone(existing),
          queue: exportQueue(workspace, current)
        };
      }
      const normalized = normalizeDiscardOperation(
        {
          ...operation,
          requested_at: now(),
          mode: 'undecided',
          phase: 'requested',
          backup: null,
          original_pr: null,
          revert_pr: null,
          receipts: {},
          last_error: null
        },
        operation?.operation_id
      );
      if (!normalized) {
        return {
          ok: false,
          conflict: false,
          reason: 'operation_invalid',
          queue: exportQueue(workspace, current)
        };
      }
      const result = applyMutation(workspace, current.revision, (next) => {
        if (Object.hasOwn(next.discard_operations, normalized.operation_id)) {
          return false;
        }
        if (
          Object.values(next.discard_operations).some(
            (item) =>
              item.bead_id === normalized.bead_id &&
              discardOperationActive(item)
          )
        ) {
          return false;
        }
        next.discard_operations[normalized.operation_id] = normalized;
        if (normalized.kind === 'discard') {
          settleFollowup(next, normalized.bead_id, 'cancelled');
        }
        clearFailureResume(next, normalized.bead_id, false);
        next.merge_queue = next.merge_queue.filter(
          (item) => item.bead_id !== normalized.bead_id
        );
        delete next.auto_merge_skips[normalized.bead_id];
        return true;
      });
      return result.ok
        ? { ...result, operation: clone(normalized) }
        : { ...result, reason: 'operation_conflict' };
    },

    /**
     * Advance one discard phase under an expected-phase fence. Immutable
     * source identity fields are deliberately absent from the applied patch.
     *
     * @param {string} workspace
     * @param {{ operation_id: string, expected_phase: string, next_phase: string, patch?: { mode?: 'undecided'|'unmerged'|'merged_revert', backup?: DiscardOperation['backup'], original_pr?: Record<string, unknown>|null, revert_pr?: Record<string, unknown>|null, receipts?: Record<string, unknown>, source_snapshot?: Record<string, unknown> } }} input
     * @returns {QueueOpResult}
     */
    advanceDiscardOperation(workspace, input) {
      const { operation_id, expected_phase, next_phase, patch = {} } = input;
      /** @type {string|null} */
      let reason = null;
      const result = applyUnconditional(workspace, (next) => {
        const current = next.discard_operations[operation_id];
        if (!current) {
          reason = 'operation_not_found';
          return false;
        }
        if (current.phase !== expected_phase) {
          reason = 'phase_mismatch';
          return false;
        }
        if (typeof next_phase !== 'string' || next_phase.length === 0) {
          reason = 'phase_invalid';
          return false;
        }
        if (next_phase === 'done') {
          reason = 'use_complete';
          return false;
        }
        const mode = patch.mode ?? current.mode;
        if (
          mode !== 'undecided' &&
          mode !== 'unmerged' &&
          mode !== 'merged_revert'
        ) {
          reason = 'mode_invalid';
          return false;
        }
        let backup = current.backup;
        if (Object.hasOwn(patch, 'backup')) {
          backup = normalizeDiscardBackup(patch.backup);
          if (patch.backup !== null && backup === null) {
            reason = 'backup_invalid';
            return false;
          }
        }
        next.discard_operations[operation_id] = {
          ...current,
          mode,
          phase: next_phase,
          backup,
          original_pr: Object.hasOwn(patch, 'original_pr')
            ? normalizeJsonRecord(patch.original_pr)
            : current.original_pr,
          revert_pr: Object.hasOwn(patch, 'revert_pr')
            ? normalizeJsonRecord(patch.revert_pr)
            : current.revert_pr,
          receipts: {
            ...current.receipts,
            ...(normalizeJsonRecord(patch.receipts) || {})
          },
          last_error: null
        };
        return true;
      });
      return reason === null ? result : { ...result, reason };
    },

    /**
     * Keep a failed operation active at the phase whose authoritative action
     * must be retried.
     *
     * @param {string} workspace
     * @param {{ operation_id: string, expected_phase: string, reason: string }} input
     * @returns {QueueOpResult}
     */
    failDiscardOperation(workspace, input) {
      const { operation_id, expected_phase, reason: failure } = input;
      /** @type {string|null} */
      let reason = null;
      const result = applyUnconditional(workspace, (next) => {
        const current = next.discard_operations[operation_id];
        if (!current) {
          reason = 'operation_not_found';
          return false;
        }
        if (current.phase !== expected_phase) {
          reason = 'phase_mismatch';
          return false;
        }
        if (typeof failure !== 'string' || failure.length === 0) {
          reason = 'reason_invalid';
          return false;
        }
        current.last_error = failure;
        current.failed_at = now();
        return true;
      });
      return reason === null ? result : { ...result, reason };
    },

    /**
     * Close a discard a person gave up, wherever it stands (worker-force-api
     * §2). What it already destroyed is not brought back; the record says how
     * far it went.
     *
     * @param {string} workspace
     * @param {{ operation_id: string, resume: 'continued'|'gone'|'recycled'|null, done: string[] }} input
     * @returns {QueueOpResult}
     */
    forceAbandonDiscardOperation(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        const current = next.discard_operations[input.operation_id];
        if (!current || !discardOperationActive(current)) {
          return false;
        }
        const at = now();
        next.discard_operations[input.operation_id] = {
          ...current,
          phase: 'abandoned',
          abandoned_at: at,
          abandon_resume: input.resume,
          receipts: {
            ...current.receipts,
            forced_abandon: { at, phase: current.phase, done: input.done }
          }
        };
        return true;
      });
    },

    /**
     * Say that an attempt's process could not be identified, so no run of the
     * Bead starts until a person or a confirmed end lifts it.
     *
     * @param {string} workspace
     * @param {{ bead_id: string, attempt_id: string, reason: string }} input
     * @returns {QueueOpResult}
     */
    markProcessUnconfirmed(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        next.process_unconfirmed[input.bead_id] = {
          attempt_id: input.attempt_id,
          reason: input.reason,
          at: now()
        };
        return true;
      });
    },

    /**
     * Remove all server-owned lane/failure membership and release the durable
     * fence on the same final write.
     *
     * @param {string} workspace
     * @param {{ operation_id: string, expected_phase: string }} input
     * @returns {QueueOpResult}
     */
    completeDiscardOperation(workspace, input) {
      const { operation_id, expected_phase } = input;
      /** @type {string|null} */
      let reason = null;
      const result = applyUnconditional(workspace, (next) => {
        const current = next.discard_operations[operation_id];
        if (!current) {
          reason = 'operation_not_found';
          return false;
        }
        if (current.phase !== expected_phase) {
          reason = 'phase_mismatch';
          return false;
        }
        if (current.kind !== 'stale_work_backup_fresh') {
          removeFromLanes(next, current.bead_id);
          settleFollowup(next, current.bead_id, 'cancelled');
          clearFailureResume(next, current.bead_id, true);
        }
        delete next.admission[current.bead_id];
        delete next.cleanup_failed[current.bead_id];
        if (
          typeof current.attempt_id === 'string' &&
          current.attempt_id.length > 0
        ) {
          const attempt = next.attempts[current.attempt_id];
          if (attempt && typeof attempt.dismissed_at !== 'number') {
            attempt.dismissed_at = now();
          }
        }
        next.discard_operations[operation_id] = {
          ...current,
          phase: 'done',
          last_error: null
        };
        return true;
      });
      return reason === null ? result : { ...result, reason };
    },

    /**
     * @param {string} workspace
     * @returns {Set<string>}
     */
    activeDiscardBeadIds(workspace) {
      return new Set(
        Object.values(ensureLoaded(workspace).discard_operations)
          .filter(discardOperationActive)
          .map((operation) => operation.bead_id)
      );
    },

    /**
     * Close one attempt a person forced to an end (worker-force-api §2, §3).
     * The scheduler has already ended or looked for its process; this writes
     * the `stopped` record and gives back what the attempt held — the waiting
     * seat, the serial lane, the retry ladder and every automatic
     * continuation — in one persist. A finished attempt keeps its status.
     *
     * `unconfirmed` leaves the mark that keeps a new run out of the work
     * folder; a close that proved the process gone lifts it.
     *
     * @param {string} workspace
     * @param {{ attempt_id: string, unconfirmed: string|null, patch?: Partial<Attempt> }} input
     * @returns {QueueOpResult}
     */
    forceCloseAttempt(workspace, input) {
      const { attempt_id, unconfirmed } = input;
      const prepared = terminalReceiptPatch(workspace, attempt_id, {
        ...input.patch,
        status: 'stopped'
      });
      const result = applyUnconditional(workspace, (next) => {
        const cur = next.attempts[attempt_id];
        if (!cur) {
          return false;
        }
        const { bead_id } = cur;
        const finished = [
          'done',
          'stopped',
          'discarded',
          'superseded'
        ].includes(String(cur.status));
        next.attempts[attempt_id] = makeAttempt(
          /** @type {Partial<Attempt> & { attempt_id: string, bead_id: string }} */ ({
            ...cur,
            ...(finished
              ? {}
              : {
                  ...prepared.patch,
                  status: 'stopped',
                  cause: null,
                  finished_at: cur.finished_at ?? now(),
                  auto_resume_refusal: null
                }),
            control: null,
            ...(cur.transport === 'hub' ? { hub_phase: 'closed' } : {}),
            attempt_id,
            bead_id
          })
        );
        if (unconfirmed !== null) {
          next.process_unconfirmed[bead_id] = {
            attempt_id,
            reason: unconfirmed,
            at: now()
          };
        } else if (
          next.process_unconfirmed[bead_id]?.attempt_id === attempt_id
        ) {
          delete next.process_unconfirmed[bead_id];
        }
        delete next.provider_hold_members[attempt_id];
        next.auto_resume_pending = next.auto_resume_pending.filter(
          (entry) => entry.attempt_id !== attempt_id
        );
        for (const repair of Object.values(next.verify_repairs)) {
          if (repair.bead_id === bead_id) {
            repair.reservation = null;
          }
        }
        if (!isImplementationAttempt(next.attempts[attempt_id])) {
          return true;
        }
        next.queue = next.queue.filter((entry) => entry.bead_id !== bead_id);
        for (const lane of next.serial_lanes) {
          lane.entries = lane.entries.filter(
            (entry) => entry.bead_id !== bead_id
          );
        }
        settleFollowup(next, bead_id, 'cancelled');
        clearFailureResume(next, bead_id, true);
        delete next.admission[bead_id];
        next.lineages = next.lineages.filter(
          (lineage) => lineage.bead_id !== bead_id
        );
        if (!next.pr_wait.some((entry) => entry.bead_id === bead_id)) {
          rebindLineageLane(next, bead_id, null);
        }
        return true;
      });
      consumeTerminalReceipts(result, prepared.files, prepared.drain);
      return result;
    },

    /**
     * A person took responsibility for whatever is left in the work folder.
     *
     * @param {string} workspace
     * @param {string} bead_id
     * @returns {QueueOpResult}
     */
    clearProcessUnconfirmed(workspace, bead_id) {
      return applyUnconditional(workspace, (next) => {
        if (!Object.hasOwn(next.process_unconfirmed, bead_id)) {
          return false;
        }
        delete next.process_unconfirmed[bead_id];
        return true;
      });
    },

    /**
     * Drop the holds only this workspace knows — an account it could not
     * resolve, which no probe ever judges (worker-force-api §3) — and give
     * every attempt that waited on one the receipt a recovery would.
     *
     * @param {string} workspace
     * @param {string} runner
     * @returns {QueueOpResult}
     */
    forceReleaseLocalHold(workspace, runner) {
      return applyUnconditional(workspace, (next) => {
        const hold = next.provider_hold[runner];
        if (!hold) {
          return false;
        }
        for (const target of hold.targets) {
          for (const attempt_id of target.attempt_ids) {
            if (
              heldLimitLeaf(next, attempt_id) ||
              (next.attempts[attempt_id]?.status === 'paused' &&
                !next.auto_resume_pending.some(
                  (entry) => entry.attempt_id === attempt_id
                ))
            ) {
              next.auto_resume_pending.push({
                attempt_id,
                generation: hold.generation,
                account: null,
                kind: 'provider_outage'
              });
            }
          }
        }
        delete next.provider_hold[runner];
        for (const [bead_id, record] of Object.entries(next.admission)) {
          if (record.reason === 'provider_gate') {
            delete next.admission[bead_id];
          }
        }
        return true;
      });
    },

    /**
     * Put a Bead at the front of the parallel lane, out of the serial lane
     * that would make it wait (worker-force-api §3 `start`). One that waits
     * nowhere only gives up the lane its lineage holds.
     *
     * @param {string} workspace
     * @param {string} bead_id
     * @returns {QueueOpResult}
     */
    forceSeatParallel(workspace, bead_id) {
      return applyUnconditional(workspace, (next) => {
        for (const lane of [
          { entries: next.queue, parallel: true },
          ...next.serial_lanes
        ]) {
          const index = lane.entries.findIndex(
            (entry) => entry.bead_id === bead_id
          );
          if (index >= 0) {
            const [entry] = lane.entries.splice(index, 1);
            next.queue.unshift(entry);
            break;
          }
        }
        rebindLineageLane(next, bead_id, null);
        return true;
      });
    },

    /**
     * Take one Bead off a repository operation nothing executes right now
     * (worker-force-api §2). Every other Bead keeps its link and the operation
     * its place. With nobody left on it a waiting operation is cancelled, and
     * a failed one is acknowledged so it asks no one for anything. The caller
     * holds the repository's launch lock and has checked the script itself; a
     * record that may be starting one is refused here too, unless the caller
     * found that nothing of it runs (`ended`).
     *
     * `unconfirmed` says nobody knows whether the script is over, which a hold
     * alone says where nobody could look. Such a record loses the Bead and
     * stays, held, in the way of whatever would run beside it.
     *
     * @param {string} workspace
     * @param {{ operation_id: string, bead_id: string, unconfirmed?: boolean, ended?: boolean }} input
     * @returns {QueueOpResult}
     */
    detachRepoOperation(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        const operation = next.repo_operations[input.operation_id];
        const left = operation?.subjects.filter(
          (subject) => subject.bead_id !== input.bead_id
        );
        const unconfirmed = input.unconfirmed ?? !!operation?.execution_hold;
        if (
          !operation ||
          !left ||
          left.length === operation.subjects.length ||
          (!operation.execution_hold &&
            !unconfirmed &&
            !input.ended &&
            (operation.state === 'running' ||
              operation.deploy_launch_requested_at !== undefined))
        ) {
          return false;
        }
        if (left.length > 0) {
          operation.subjects = left;
          return true;
        }
        if (['queued', 'retry_pending', 'running'].includes(operation.state)) {
          if (unconfirmed) {
            // The name of an operation without a Bead, as a manual one has it.
            operation.subjects = [
              {
                bead_id: 'manual',
                merged_sha: operation.subjects[0].merged_sha
              }
            ];
            operation.execution_hold ??= 'cleanup_unconfirmed';
            operation.hold_reason ??= 'supervisor_lost';
            operation.dismissed = { at: now(), by: 'force' };
            return true;
          }
          endRepoOperation(next, input.operation_id, 'cancelled', now());
          operation.cancellation_reason = 'user_request';
          return true;
        }
        if (operation.state === 'failed' && !operation.dismissed) {
          operation.dismissed = { at: now(), by: 'force' };
          return true;
        }
        return false;
      });
    },

    /**
     * Fix the result of a repository operation for the Beads a person named
     * (worker-force-api §3 `pass`·`fail`·`skip`). A pass or a skip is written
     * on those Beads' links only: `state` keeps saying what the script did, so
     * no other Bead can read a success here. Without `bead_ids` the whole
     * operation is settled too, and nothing starts it again by itself. A Bead
     * in `except_bead_ids` gets no mark: it stays on what the script did. The
     * mark of a Bead in `merged_shas` is good for that merge alone; one on a
     * verification before the merge names none.
     *
     * @param {string} workspace
     * @param {{ operation_id: string, forced: Omit<import('./force/records.js').ForcedResult, 'at'|'replaced'|'merged_sha'>, bead_ids?: string[], except_bead_ids?: string[], merged_shas?: Record<string, string> }} input
     * @returns {QueueOpResult}
     */
    forceRepoOperationResult(workspace, input) {
      const { operation_id } = input;
      return applyUnconditional(workspace, (next) => {
        const operation = next.repo_operations[operation_id];
        if (!operation) {
          return false;
        }
        const at = now();
        const { action, request_id } = input.forced;
        const { except_bead_ids = [] } = input;
        // What ran before the merge was forced for no merge.
        const merged_shas =
          operation.verify_stage === 'pre_merge'
            ? {}
            : (input.merged_shas ?? {});
        /** @type {import('./force/records.js').ForcedResult} */
        const forced = {
          ...input.forced,
          at,
          // A request that goes on after a restart finds its own result.
          replaced:
            operation.forced?.request_id === request_id
              ? operation.forced.replaced
              : {
                  state: operation.state,
                  code: operation.failure?.code ?? operation.hold_reason ?? null
                }
        };
        const bead_ids =
          input.bead_ids ??
          operation.subjects
            .map((subject) => subject.bead_id)
            .filter((id) => !except_bead_ids.includes(id));
        for (const bead_id of action === 'skip' ? bead_ids : []) {
          // A settled failure keeps the skip it always had, which the cleanup
          // and the coverage of its other Beads read. The forced mark beside
          // it keeps the shared acceptance from counting on it.
          const pin = cleanupSkip(next, bead_id, operation.repo_id);
          if (pin?.operation_id === operation_id) {
            operation.pr_skips = {
              ...operation.pr_skips,
              [bead_id]: { ...pin, at }
            };
          }
        }
        operation.forced_subjects = {
          ...operation.forced_subjects,
          ...Object.fromEntries(
            bead_ids.map((id) => [
              id,
              merged_shas[id]
                ? { ...forced, merged_sha: merged_shas[id].toLowerCase() }
                : forced
            ])
          )
        };
        if (input.bead_ids) {
          return true;
        }
        operation.forced = forced;
        const ended = !['queued', 'retry_pending', 'running'].includes(
          operation.state
        );
        if (action === 'skip') {
          if (!ended) {
            endRepoOperation(next, operation_id, 'cancelled', at);
            operation.cancellation_reason = 'user_request';
          }
        } else if (action === 'fail' || !ended) {
          const code =
            action === 'fail'
              ? 'forced_fail'
              : operation.hold_reason?.startsWith('timeout')
                ? 'timeout'
                : 'outcome_unconfirmed';
          endRepoOperation(next, operation_id, 'failed', at);
          operation.failure = {
            code,
            fingerprint: '',
            detail: forced.replaced?.code ?? '',
            interrupted: false
          };
          delete operation.cancellation_reason;
        }
        if (operation.state === 'failed') {
          // A Bead left on the failure still has to be asked about it.
          operation.dismissed =
            action === 'fail' || except_bead_ids.length > 0
              ? null
              : { at, by: 'force' };
        }
        if (operation.kind === 'job' && action !== 'fail') {
          for (const entry of Object.values(next.post_merge_jobs)) {
            if (
              entry.operation_id === operation_id &&
              entry.state === 'intent' &&
              !entry.replaces &&
              !entry.repair
            ) {
              entry.state = 'applied';
              entry.at = at;
              entry.forced = action;
            }
          }
        }
        return true;
      });
    },

    /**
     * Record a repository operation a person ended (worker-force-api §2, §3).
     * Its script is known to be over; nothing retries it. `forced_interrupt`
     * says another forced request ended it to go ahead.
     *
     * @param {string} workspace
     * @param {{ operation_id: string, reason: 'user_request'|'forced_interrupt', exit_code?: number|null, signal?: string|null, log_digest?: string|null, finished_at?: number }} input
     * @returns {QueueOpResult}
     */
    forceCancelRepoOperation(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        const operation = next.repo_operations[input.operation_id];
        if (
          !operation ||
          operation.state === 'succeeded' ||
          (operation.state === 'cancelled' &&
            operation.cancellation_reason === input.reason)
        ) {
          return false;
        }
        endRepoOperation(
          next,
          input.operation_id,
          'cancelled',
          input.finished_at ?? now()
        );
        operation.cancellation_reason = input.reason;
        operation.failure = null;
        operation.exit_code = input.exit_code ?? operation.exit_code;
        operation.signal = input.signal ?? operation.signal;
        operation.log_digest = input.log_digest ?? operation.log_digest;
        return true;
      });
    },

    /**
     * Give a post-merge job key back to a run a person asked for by name
     * (worker-force-api §3 job `run`): the one way an applied key runs again.
     *
     * @param {string} workspace
     * @param {{ key: string, operation_id: string, from_operation_id: string }} input
     * @returns {QueueOpResult}
     */
    forcePostMergeJobRun(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        const entry = next.post_merge_jobs[input.key];
        const prior = next.repo_operations[input.from_operation_id];
        if (
          !entry ||
          !prior ||
          entry.operation_id !== input.from_operation_id ||
          entry.state === 'superseded' ||
          entry.replaces ||
          entry.repair
        ) {
          return false;
        }
        prior.superseded_by ??= input.operation_id;
        next.post_merge_jobs[input.key] = {
          state: 'intent',
          operation_id: input.operation_id,
          repo_id: entry.repo_id,
          at: now(),
          replaces: null,
          repair: null
        };
        return true;
      });
    },

    /**
     * Put a new value at one path of the queue because a person asked for it
     * (worker-force-api §3 `patch`). The change and its ledger entry are one
     * write; a value the normalizer would not keep is not written at all.
     *
     * @param {string} workspace
     * @param {{ request_id: string, actor: import('./force/records.js').ForceActor, reason: string, path: string[], value: unknown }} input
     * @returns {{ ok: true }|{ ok: false, reason: string }}
     */
    forcePatchQueue(workspace, input) {
      const { force_patches } = ensureLoaded(workspace);
      if (force_patches.some((row) => row.request_id === input.request_id)) {
        return { ok: true };
      }
      /** @type {ReturnType<typeof applyForcePatch>} */
      let applied = { ok: false, reason: 'patch_not_written' };
      applyUnconditional(workspace, (next) => {
        applied = applyForcePatch(next, normalizeQueue, {
          ...input,
          at: now()
        });
        return applied.ok;
      });
      return applied;
    },

    /**
     * Keep the shared acceptance a forced result could not support
     * (worker-force-api §3), or drop it once real runs did.
     *
     * @param {string} workspace
     * @param {string} bead_id
     * @param {Omit<import('./force/records.js').UnconfirmedAcceptance, 'at'>|null} landing
     * @returns {QueueOpResult}
     */
    setUnconfirmedAcceptance(workspace, bead_id, landing) {
      return applyUnconditional(workspace, (next) => {
        if (landing === null) {
          delete next.unconfirmed_acceptances[bead_id];
        } else {
          next.unconfirmed_acceptances[bead_id] = { ...landing, at: now() };
        }
        return true;
      });
    },

    /**
     * Empty every place the Worker still keeps one Bead in
     * (worker-force-api §3 `clear`), after its attempts, conversations and
     * repository links were ended by their owners. Its closed attempts are
     * acknowledged so they leave `queue.json` for the Bead's own history.
     *
     * @param {string} workspace
     * @param {string} bead_id
     * @returns {QueueOpResult}
     */
    forceClearBead(workspace, bead_id) {
      return applyUnconditional(workspace, (next) => {
        const before = clone(next);
        removePlacement(next, bead_id);
        removeVerifyRepairs(next, bead_id);
        for (const field of /** @type {const} */ ([
          'fix_waits',
          'completion_intents',
          'direct_merges',
          'conversation_refusals',
          'resolve_placements',
          'review_waivers',
          'spec_authoring_launches',
          'followup_spec_authoring_launches',
          'direct_placement_notices'
        ])) {
          if (next[field]) {
            delete next[field][bead_id];
          }
        }
        next.lineages = next.lineages.filter(
          (lineage) => lineage.bead_id !== bead_id
        );
        for (const attempt of Object.values(next.attempts)) {
          if (attempt.bead_id !== bead_id) {
            continue;
          }
          if (attempt.status === 'stopped') {
            attempt.dismissed_at ??= now();
          }
          delete next.provider_hold_members[attempt.attempt_id];
          next.auto_resume_pending = next.auto_resume_pending.filter(
            (entry) => entry.attempt_id !== attempt.attempt_id
          );
        }
        return !isDeepStrictEqual(before, next);
      });
    },

    /**
     * Discard an attempt: write its terminal patch AND drop the bead from every
     * lane + its admission badge in ONE persist (worker-phase1 §2.2).
     *
     * Splitting this into `updateAttempt` + `remove` would leave a window where
     * a CAS conflict or a restart between the two writes yields "attempt
     * stopped but bead still queued", which breaks the discard guarantee (the
     * next tick would re-dispatch the bead the user just discarded).
     * Scheduler-owned (no CAS), like the other lifecycle transitions.
     *
     * @param {string} workspace
     * @param {{ attempt_id: string, bead_id: string, patch: Partial<Attempt>, preserve_waiting?: boolean }} input
     * @returns {QueueOpResult}
     */
    discardAttempt(workspace, input) {
      const { attempt_id, bead_id, patch } = input;
      const prepared = terminalReceiptPatch(workspace, attempt_id, patch);
      const result = applyUnconditional(workspace, (next) => {
        const cur = next.attempts[attempt_id];
        if (!cur || typeof bead_id !== 'string' || bead_id.length === 0) {
          return false;
        }
        next.attempts[attempt_id] = makeAttempt(
          /** @type {Partial<Attempt> & { attempt_id: string, bead_id: string }} */ ({
            ...cur,
            ...prepared.patch,
            attempt_id,
            bead_id: cur.bead_id
          })
        );
        // Automatic retirement re-reads bd after disposal before releasing the seat.
        if (!input.preserve_waiting) {
          removeFromLanes(next, bead_id);
          settleFollowup(next, bead_id, 'cancelled');
          clearFailureResume(next, bead_id, true);
          delete next.admission[bead_id];
        }
        return true;
      });
      consumeTerminalReceipts(result, prepared.files, prepared.drain);
      return result;
    },

    /**
     * Withdraw an attempt with ✕ (2026-10-01 stall-reconcile D7) in ONE
     * persist: `paused` + the `withdrawn` stamp, the bead out of the lanes, and
     * its retry lineage and auto-resume receipts gone ({@link applyWithdrawal}).
     * Scheduler-owned (no CAS). `from_status` is the status the caller judged
     * eligible; a record that moved since is refused rather than overwritten.
     * A running attempt reaches here only through the process-local fallback —
     * the durable path settles it in {@link completeAttemptControl}.
     *
     * @param {string} workspace
     * @param {{ attempt_id: string, from_status: string, at: number, patch?: Partial<Attempt> }} input
     * @returns {QueueOpResult}
     */
    withdrawAttempt(workspace, input) {
      const prepared = terminalReceiptPatch(
        workspace,
        input.attempt_id,
        input.patch || {}
      );
      /** @type {string|null} */
      let reason = null;
      const result = applyUnconditional(workspace, (next) => {
        const cur = next.attempts[input.attempt_id];
        if (!cur) {
          reason = 'attempt_not_found';
          return false;
        }
        if (cur.status !== input.from_status) {
          reason = 'status_changed';
          return false;
        }
        if (
          Object.values(next.attempts).some(
            (candidate) => candidate.resumed_from === cur.attempt_id
          )
        ) {
          reason = 'already_resumed';
          return false;
        }
        if (
          Object.values(next.discard_operations).some(
            (operation) =>
              discardOperationActive(operation) &&
              (operation.attempt_id === cur.attempt_id ||
                operation.bead_id === cur.bead_id)
          )
        ) {
          reason = 'discard_in_progress';
          return false;
        }
        applyWithdrawal(
          next,
          cur,
          { at: input.at, from_status: cur.status, from_cause: cur.cause },
          prepared.patch
        );
        return true;
      });
      consumeTerminalReceipts(result, prepared.files, prepared.drain);
      return reason === null ? result : { ...result, reason };
    },

    /**
     * Settle a verified stopped owner while preserving its attempt and PR history.
     *
     * @param {string} workspace
     * @param {string} bead_id
     * @param {string|null} attempt_id
     */
    withdrawHumanWait(workspace, bead_id, attempt_id) {
      return applyUnconditional(workspace, (next) => {
        const current = attempt_id === null ? null : next.attempts[attempt_id];
        if (
          (attempt_id !== null && (!current || current.bead_id !== bead_id)) ||
          next.pr_wait.some((row) => row.bead_id === bead_id) ||
          next.merge_queue.some((row) => row.bead_id === bead_id) ||
          next.done.some((row) => row.bead_id === bead_id) ||
          hasActiveDiscardOperation(next, bead_id) ||
          Object.values(next.attempts).some(
            (row) =>
              row.bead_id === bead_id &&
              row.attempt_id !== attempt_id &&
              row.status === 'running'
          )
        ) {
          return false;
        }
        if (current && !current.withdrawn) {
          applyWithdrawal(next, current, {
            at: now(),
            from_status: current.status || 'running',
            from_cause: current.cause
          });
          next.attempts[current.attempt_id].worker_claim = 'released';
        } else if (attempt_id === null) {
          removeFromLanes(next, bead_id);
          settleFollowup(next, bead_id, 'cancelled');
          clearFailureResume(next, bead_id, true);
          delete next.admission[bead_id];
          next.lineages = next.lineages.filter(
            (lineage) => lineage.bead_id !== bead_id
          );
        }
        next.auto_resume_pending = next.auto_resume_pending.filter(
          (row) => next.attempts[row.attempt_id]?.bead_id !== bead_id
        );
        return true;
      });
    },

    /**
     * Move a bead into the PR-wait lane: write the attempt's terminal patch AND
     * place the bead in `pr_wait` in ONE persist (worker-phase2 §4).
     *
     * Same rationale as {@link discardAttempt}: splitting this into
     * `updateAttempt` + a lane move leaves a window where a restart between the
     * two writes yields "attempt done but bead still queued", and the next tick
     * would re-dispatch a bead whose PR is already open. Scheduler-owned (no
     * CAS), like the other lifecycle transitions.
     *
     * @param {string} workspace
     * @param {{ bead_id: string, attempt_id: string, patch: Partial<Attempt> }} input
     * @returns {QueueOpResult}
     */
    moveToPrWait(workspace, input) {
      const { bead_id, attempt_id, patch } = input;
      const prepared = terminalReceiptPatch(workspace, attempt_id, patch);
      const result = applyUnconditional(workspace, (next) => {
        const cur = next.attempts[attempt_id];
        if (!cur || typeof bead_id !== 'string' || bead_id.length === 0) {
          return false;
        }
        next.attempts[attempt_id] = makeAttempt(
          /** @type {Partial<Attempt> & { attempt_id: string, bead_id: string }} */ ({
            ...cur,
            ...prepared.patch,
            attempt_id,
            bead_id: cur.bead_id
          })
        );
        // A bead RE-entering `pr_wait` keeps its place in the merge queue and
        // its consumed rounds (UI-5v7d §2): this transition is exactly what a
        // finished conflict-resolution attempt performs, and the driver is
        // sitting on that item waiting to re-merge it. Letting the lane-dedupe
        // drop the entry here would read to the driver as "the item is gone"
        // and silently cancel the automatic re-merge the whole feature exists
        // for. Every OTHER lane exit still drops it — see `removeFromLanes`.
        const queued_at = next.merge_queue.findIndex(
          (e) => e.bead_id === bead_id
        );
        const queued = queued_at >= 0 ? next.merge_queue[queued_at] : null;
        // A shelf survives the re-entry (UI-sd12 §3.1): the session that
        // re-delivers the bead is not the person who shelved it. The invariant
        // keeps a shelved bead out of `merge_queue`, so the restore below never
        // brings a shelved item back.
        const shelf = next.merge_shelved[bead_id] || null;
        const released = next.merge_released?.[bead_id];
        const returns = next.merge_returns?.[bead_id];
        removeFromLanes(next, bead_id, true);
        const dropped = next.dropped_prs[bead_id];
        const { verify_result, started_at } = next.attempts[attempt_id];
        const delivered = /** @type {{ pr_url?: unknown }|null} */ (
          verify_result
        )?.pr_url;
        if (
          dropped &&
          typeof delivered === 'string' &&
          droppedPrMatches(dropped, delivered) &&
          (started_at ?? 0) <= dropped.at
        ) {
          // A person took this very PR's row down while the run was still
          // going. Its result is recorded and the row stays down.
          return true;
        }
        delete next.dropped_prs[bead_id];
        if (shelf) {
          next.merge_shelved[bead_id] = shelf;
        }
        if (released && next.merge_released) {
          next.merge_released[bead_id] = released;
        }
        if (returns && next.merge_returns) {
          next.merge_returns[bead_id] = returns;
        }
        if (queued) {
          // Its ORIGINAL position, not the head: a waiting item whose own
          // session finished must not overtake the queue.
          next.merge_queue.splice(queued_at, 0, queued);
        }
        const entry = makeQueueEntry(bead_id, now());
        const serial_lane_id = next.attempts[attempt_id].serial_lane_id;
        if (serialLaneIndex(serial_lane_id) !== null) {
          entry.serial_lane_id = serial_lane_id;
        }
        next.pr_wait.push(entry);
        return true;
      });
      consumeTerminalReceipts(result, prepared.files, prepared.drain);
      return result;
    },

    /**
     * Reconcile an externally delivered OPEN PR into the durable PR-wait lane.
     * Membership, terminality, and discard ownership are judged and mutated in
     * one store write so no intermediate lane-free state can be observed.
     *
     * @param {string} workspace
     * @param {{ bead_id: string, pr_url: string, head_ref: string }} input
     * @returns {QueueOpResult}
     */
    reconcileExternalPrWait(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        const { bead_id, pr_url, head_ref } = input;
        if (
          typeof bead_id !== 'string' ||
          bead_id.length === 0 ||
          typeof pr_url !== 'string' ||
          pr_url.length === 0 ||
          typeof head_ref !== 'string' ||
          head_ref.length === 0 ||
          hasActiveDiscardOperation(next, bead_id) ||
          next.pr_wait.some((entry) => entry.bead_id === bead_id) ||
          next.done.some((entry) => entry.bead_id === bead_id)
        ) {
          return false;
        }
        const in_parallel = next.queue.some(
          (entry) => entry.bead_id === bead_id
        );
        const serial_lane = next.serial_lanes.find((lane) =>
          lane.entries.some((entry) => entry.bead_id === bead_id)
        );
        if (!in_parallel && !serial_lane) {
          return false;
        }
        const attempts = Object.values(next.attempts).filter(
          (attempt) => attempt.bead_id === bead_id
        );
        if (
          !attempts.every((attempt) =>
            TERMINAL_ATTEMPT_STATUSES.has(String(attempt.status))
          )
        ) {
          return false;
        }
        removeFromLanes(next, bead_id, true);
        const entry = makeQueueEntry(bead_id, now());
        entry.pr_url = pr_url;
        entry.head_ref = head_ref;
        if (serial_lane) {
          entry.serial_lane_id = serial_lane.id;
        }
        retireDeliveredRetries(next, attempts);
        next.pr_wait.push(entry);
        return true;
      });
    },

    /**
     * Move a bead into the Done lane (removing it from every other lane).
     * Scheduler-owned (no CAS). Wired by Phase 5's post-merge cleanup as its
     * LAST step: a bead reaches `done` only after the whole pr-finish order ran
     * through (worker-phase2 §6).
     *
     * Any `cleanup_failed` record is dropped in the SAME mutation — a bead that
     * completed cleanup cannot simultaneously be one awaiting a human fix, and
     * splitting that into a second write would leave the banner up after a
     * successful retry.
     *
     * `attempt_id` + `patch` are OPTIONAL, and carrying them makes this the
     * `moveToPrWait` twin for the already-finished verdict (UI-b8n8 §접근 B): a
     * verify that observed a MERGED PR on a bead bd already holds as `closed`
     * terminates its attempt and lands the bead in `done` in ONE persist, so a
     * crash between the two cannot leave a done attempt on a queued bead.
     * Omitted, the mutation is exactly the lane move the cleanup path performs.
     *
     * @param {string} workspace
     * @param {{ bead_id: string, attempt_id?: string, patch?: Partial<Attempt> }} input
     * @returns {QueueOpResult}
     */
    moveToDone(workspace, input) {
      const { bead_id, attempt_id, patch } = input;
      const prepared =
        typeof attempt_id === 'string' && attempt_id.length > 0
          ? terminalReceiptPatch(workspace, attempt_id, patch || {})
          : { patch: patch || {}, files: [], drain: undefined };
      /** @param {Queue} next */
      const move = (next) => {
        if (typeof bead_id !== 'string' || bead_id.length === 0) {
          return false;
        }
        const source_entry = [
          ...next.queue,
          ...next.pr_wait,
          ...next.done
        ].find((entry) => entry.bead_id === bead_id);
        if (typeof attempt_id === 'string' && attempt_id.length > 0) {
          const cur = next.attempts[attempt_id];
          // An unknown attempt refuses the WHOLE mutation, exactly as
          // `moveToPrWait` does: the caller asked for one transition, and a lane
          // move without its attempt record is not that transition.
          if (!cur) {
            return false;
          }
          next.attempts[attempt_id] = makeAttempt(
            /** @type {Partial<Attempt> & { attempt_id: string, bead_id: string }} */ ({
              ...cur,
              ...prepared.patch,
              attempt_id,
              bead_id: cur.bead_id
            })
          );
          const landing = next.attempts[attempt_id].quickfix_landing;
          if (
            landing?.deploy_skip_request_id &&
            landing.deploy_wait &&
            next.attempts[attempt_id].status === 'done'
          ) {
            const operation =
              next.repo_operations[landing.deploy_wait.operation_id];
            if (
              operation?.deploy_exclusion?.request_id ===
                landing.deploy_skip_request_id &&
              operation.deploy_exclusion.quickfix_attempt_id === attempt_id
            ) {
              operation.deploy_cleanup_finished_at = now();
            }
          }
        }
        removeFromLanes(next, bead_id);
        removeVerifyRepairs(next, bead_id);
        dropMergeSends(next, bead_id);
        // The lane move alone does not free the lane: occupancy lives on the
        // attempt record, so a lineage that landed with a `failed` leaf would
        // hold its serial lane forever (UI-4jcn).
        releaseLandedLineageLanes(next, new Set([bead_id]));
        clearFailureResume(next, bead_id, true);
        delete next.cleanup_failed[bead_id];
        const done_entry = source_entry
          ? normalizeEntry({ ...source_entry, added_at: now() })
          : makeQueueEntry(bead_id, now());
        if (!done_entry) {
          return false;
        }
        done_entry.request_origin =
          next.request_origins[bead_id] ?? done_entry.request_origin ?? null;
        next.done.push(done_entry);
        completeIntentForDone(next, bead_id);
        forgetForceClosing(next, bead_id);
        return true;
      };
      const result = applyUnconditional(workspace, move, {
        bead_id,
        attempt_id
      });
      consumeTerminalReceipts(result, prepared.files, prepared.drain);
      return result;
    },

    /**
     * End a row whose merge and base containment were just read again
     * (worker-force-api §3 `settle`). What stood in the way was cleared by the
     * caller, step by step, before this write.
     *
     * Only the Worker records end here: no verification, deployment, or shared
     * spec result is written, and the worktree and branch stay untouched.
     *
     * @param {string} workspace
     * @param {{ bead_id: string, merge_sha: string }} input
     * @returns {QueueOpResult}
     */
    forceSettlePrWait(workspace, input) {
      const { bead_id, merge_sha } = input;
      return applyUnconditional(
        workspace,
        (next) =>
          isSha(merge_sha) &&
          landPrWaitRow(next, bead_id, merge_sha.toLowerCase(), now()),
        { bead_id, settled: true }
      );
    },

    /**
     * Correct the merge commit a merged row recorded, or recorded none of, with
     * the one GitHub names (worker-force-api §2). Where its cleanup stands does
     * not change.
     *
     * The Bead's completion record and its link to each deployment of
     * `deploy_ids` follow from the old commit to the new one, or a restart
     * right after this would find no deployment for the row and start another.
     * The caller has checked that these deployments hold the new commit. No
     * other Bead's link moves, and no verification's: that ran on its own
     * commit.
     *
     * @param {string} workspace
     * @param {{ bead_id: string, merge_sha: string, deploy_ids?: string[] }} input
     * @returns {QueueOpResult}
     */
    forceMergeCommit(workspace, input) {
      const { bead_id, deploy_ids = [] } = input;
      return applyUnconditional(workspace, (next) => {
        const row = next.pr_wait.find((e) => e.bead_id === bead_id);
        if (!row || !isSha(input.merge_sha)) {
          return false;
        }
        const from = row.merge_sha?.toLowerCase();
        const merged_sha = input.merge_sha.toLowerCase();
        row.merge_sha = merged_sha;
        if (!from) {
          return true;
        }
        for (const operation_id of deploy_ids) {
          const operation = next.repo_operations[operation_id];
          if (operation?.kind !== 'deploy') {
            continue;
          }
          const linked = operation.subjects.some(
            (subject) =>
              subject.bead_id === bead_id && subject.merged_sha === merged_sha
          );
          operation.subjects = operation.subjects.flatMap((subject) =>
            subject.bead_id !== bead_id || subject.merged_sha !== from
              ? [subject]
              : linked
                ? []
                : [{ bead_id, merged_sha }]
          );
        }
        const intent = next.completion_intents[bead_id];
        if (intent?.subject.merged_sha === from) {
          intent.subject.merged_sha = merged_sha;
        }
        return true;
      });
    },

    /**
     * Take a PR row down without finishing its Bead, and remember which PR it
     * was (worker-force-api §3 `remove`): the PR scan reads the same Bead
     * again and would draw the row back. The record goes when the Bead is
     * placed again or names another PR.
     *
     * @param {string} workspace
     * @param {{ bead_id: string, request_id: string, pr_url: string|null, pr_number: number|null }} input
     * @returns {QueueOpResult}
     */
    forceDropPrWait(workspace, input) {
      const { bead_id, request_id, pr_url, pr_number } = input;
      return applyUnconditional(workspace, (next) => {
        next.pr_wait = next.pr_wait.filter((e) => e.bead_id !== bead_id);
        next.merge_queue = next.merge_queue.filter(
          (e) => e.bead_id !== bead_id
        );
        for (const field of /** @type {const} */ ([
          'auto_merge_skips',
          'merge_shelved',
          'cleanup_failed',
          'completion_intents',
          'review_waivers',
          'fix_waits'
        ])) {
          delete next[field][bead_id];
        }
        delete next.merge_released?.[bead_id];
        delete next.merge_returns?.[bead_id];
        removeVerifyRepairs(next, bead_id);
        releaseLandedLineageLanes(next, new Set([bead_id]));
        if (pr_url !== null || pr_number !== null) {
          next.dropped_prs[bead_id] = {
            pr_url,
            pr_number,
            request_id,
            at: now()
          };
        }
        return true;
      });
    },

    /**
     * Whether a person took this PR's row down and it must stay down. A Bead
     * that names another PR has a new one, and the record ends there.
     *
     * @param {string} workspace
     * @param {{ bead_id: string, pr_url: string }} seen
     * @returns {boolean}
     */
    prStaysDropped(workspace, seen) {
      const record = ensureLoaded(workspace).dropped_prs[seen.bead_id];
      if (!record) {
        return false;
      }
      if (droppedPrMatches(record, seen.pr_url)) {
        return true;
      }
      applyUnconditional(workspace, (next) => {
        delete next.dropped_prs[seen.bead_id];
        return true;
      });
      return false;
    },

    /**
     * Pass the review condition for one commit of one PR (worker-force-api §3
     * review hold `release`), and give the row back to the merge queue: the
     * hold and the exclusion a review reason wrote go with it.
     *
     * @param {string} workspace
     * @param {{ bead_id: string, pr_number: number, head_sha: string, request_id: string }} input
     * @returns {QueueOpResult}
     */
    grantReviewWaiver(workspace, input) {
      const { bead_id, pr_number, head_sha, request_id } = input;
      return applyUnconditional(workspace, (next) => {
        next.review_waivers[bead_id] = {
          pr_number,
          head_sha: head_sha.toLowerCase(),
          request_id,
          at: now()
        };
        const entry = next.merge_queue.find((e) => e.bead_id === bead_id);
        if (entry?.hold && isWaivableReviewHold(entry.hold.reason)) {
          delete entry.hold;
        }
        if (isWaivableReviewHold(next.auto_merge_skips[bead_id]?.reason)) {
          delete next.auto_merge_skips[bead_id];
        }
        return true;
      });
    },

    /**
     * End a review waiver when its PR shows another commit: the person passed
     * the one they saw, and a branch moved back later is not that decision.
     *
     * @param {string} workspace
     * @param {string} bead_id
     * @param {string|null|undefined} head_sha - The head just observed.
     */
    expireReviewWaiver(workspace, bead_id, head_sha) {
      const waiver = ensureLoaded(workspace).review_waivers[bead_id];
      if (
        !waiver ||
        !isSha(head_sha) ||
        waiver.head_sha === head_sha.toLowerCase()
      ) {
        return;
      }
      applyUnconditional(workspace, (next) => {
        delete next.review_waivers[bead_id];
        return true;
      });
    },

    /**
     * Persist the active post-merge coordinator cursor. Only the canonical
     * monotonic sequence is accepted; retries may repeat the current step.
     *
     * @param {string} workspace
     * @param {{ bead_id: string, cursor: string, merge_sha?: string, head_ref?: string|null, pr_url?: string|null, cleanup_target_sha?:string, cleanup_head_sha?:string }} input
     * @returns {QueueOpResult}
     */
    setCleanupCursor(workspace, input) {
      const cursors = [
        'base_containment',
        'repo_operations',
        'post_merge_jobs',
        'branch_cleanup',
        'parent_close'
      ];
      return applyUnconditional(workspace, (next) => {
        const entry = next.pr_wait.find(
          (item) => item.bead_id === input.bead_id
        );
        const next_index = cursors.indexOf(input.cursor);
        if (!entry || next_index < 0) {
          return false;
        }
        const current_index = entry.cleanup_cursor
          ? cursors.indexOf(entry.cleanup_cursor)
          : -1;
        if (current_index === -1 && next_index !== 0) {
          return false;
        }
        if (current_index >= 0 && next_index > current_index + 1) {
          return false;
        }
        if (current_index >= 0 && next_index < current_index) {
          return false;
        }
        entry.cleanup_cursor = input.cursor;
        if (input.cleanup_target_sha && isSha(input.cleanup_target_sha)) {
          entry.cleanup_target_sha = input.cleanup_target_sha.toLowerCase();
        }
        if (input.cleanup_head_sha && isSha(input.cleanup_head_sha)) {
          entry.cleanup_head_sha = input.cleanup_head_sha.toLowerCase();
        }
        if (isSha(input.merge_sha)) {
          entry.merge_sha = input.merge_sha.toLowerCase();
          releaseMergedResolve(next, input.bead_id, now());
        }
        if (typeof input.head_ref === 'string') {
          entry.head_ref = input.head_ref;
        }
        if (typeof input.pr_url === 'string') {
          entry.pr_url = input.pr_url;
        }
        return true;
      });
    },

    /**
     * Prune bounded Done history and its completed saga membership together.
     * A contradictory active/paused/terminal intent keeps its row and record;
     * age alone may never erase evidence or reopen a repair budget.
     *
     * @param {string} workspace
     * @param {{ before: number }} input
     * @returns {QueueOpResult}
     */
    pruneDoneBefore(workspace, input) {
      const { before } = input;
      return applyUnconditional(workspace, (next) => {
        if (typeof before !== 'number' || !Number.isFinite(before)) {
          return false;
        }
        const removed = next.done.filter((entry) => {
          const intent = next.completion_intents[entry.bead_id];
          return (
            entry.added_at < before && (!intent || intent.phase === 'completed')
          );
        });
        if (removed.length === 0) {
          return false;
        }
        const removed_ids = new Set(removed.map((entry) => entry.bead_id));
        next.done = next.done.filter(
          (entry) => !removed_ids.has(entry.bead_id)
        );
        for (const bead_id of removed_ids) {
          delete next.authoring_placements[bead_id];
          if (next.completion_intents[bead_id]?.phase === 'completed') {
            delete next.completion_intents[bead_id];
          }
        }
        return true;
      });
    },

    /**
     * Promote a directly merged external PR into the durable observation lane.
     *
     * @param {string} workspace
     * @param {{ bead_id: string, merge_sha: string, head_ref?: string|null, pr_url?: string|null, link_completion?: boolean }} input
     * @returns {QueueOpResult}
     */
    promoteMergedExternal(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        if (typeof input?.bead_id !== 'string' || !isSha(input.merge_sha)) {
          return false;
        }
        const intent = next.completion_intents[input.bead_id];
        if (input.link_completion) {
          if (!intent?.session_pr || intent.subject.pr_url !== input.pr_url) {
            return false;
          }
          intent.subject.merged_sha = input.merge_sha.toLowerCase();
        }
        const existing = next.pr_wait.find(
          (row) => row.bead_id === input.bead_id
        );
        if (existing) {
          if (
            !input.link_completion ||
            !existing.external ||
            existing.pr_url !== input.pr_url
          ) {
            return false;
          }
          existing.merge_sha = input.merge_sha.toLowerCase();
          existing.head_ref = input.head_ref || null;
          releaseMergedResolve(next, input.bead_id, now());
          return true;
        }
        const entry = makeQueueEntry(input.bead_id, now());
        entry.merge_sha = input.merge_sha.toLowerCase();
        releaseMergedResolve(next, input.bead_id, now());
        entry.head_ref = input.head_ref || null;
        entry.pr_url = input.pr_url || null;
        entry.external = true;
        next.pr_wait.push(entry);
        return true;
      });
    },

    /**
     * REMOVE a bead from `pr_wait` in ONE persist — the lane half of [폐기]
     * (`2026-07-27-worker-discard-button.md` §1). It lands in no lane at all:
     * the bead is `open` again and the candidate lane is synthesized as
     * ready − queue∪pr_wait∪done, so it reappears there on its own. Re-running
     * it is a deliberate drag back into `queue`, which re-passes admission.
     *
     * The single mutation is the reason the spec calls the transition
     * order-sensitive: the poller classifies PR state only for beads that are IN
     * `pr_wait`, so the discard's own `gh pr close` must stop being visible to it
     * in one step rather than across a window where the bead is half-moved.
     *
     * Any stale admission / cleanup_failed record for the bead is dropped:
     * nothing recorded about the discarded attempt still applies. Scheduler-owned
     * (no CAS).
     *
     * @param {string} workspace
     * @param {{ bead_id: string }} input
     * @returns {QueueOpResult}
     */
    removeFromPrWait(workspace, input) {
      const { bead_id } = input;
      return applyUnconditional(workspace, (next) => {
        if (typeof bead_id !== 'string' || bead_id.length === 0) {
          return false;
        }
        if (!next.pr_wait.some((e) => e.bead_id === bead_id)) {
          return false;
        }
        removeFromLanes(next, bead_id);
        settleFollowup(next, bead_id, 'cancelled');
        removeVerifyRepairs(next, bead_id);
        delete next.admission[bead_id];
        delete next.cleanup_failed[bead_id];
        return true;
      });
    },

    /**
     * Record that a post-merge cleanup stopped at `step` (worker-phase2 §6).
     * DURABLE + terminal: nothing clears this on a timer and nothing retries —
     * the bead stays where it is, bd stays `resolved`, and the banner returns
     * the situation to a human. Scheduler-owned (no CAS).
     *
     * `bd_restore` carries what happened to the bead's status when the stop came
     * at or after the parent close; omit it for the earlier steps, which never
     * touched bd.
     *
     * `detail` carries the step's own diagnostic text when it has one (git
     * stderr, a command's message); omit it otherwise.
     *
     * `output_tail` carries the failing command's own trailing output when the
     * step ran one (UI-qult §1); omit it otherwise.
     *
     * `summary` is the ONE line that says why the cleanup stopped (2026-08-28
     * worker-record-timeline spec §6): the caller extracts it once, from the
     * step's own output when it ran a command and from the failure token
     * otherwise. Omit it when the call site has nothing to say — a summary is
     * never synthesized from an unknown token.
     *
     * `log_path` carries the absolute path to that command's full preserved
     * output (UI-0x54); omit it when the run left no complete log file.
     *
     * @param {string} workspace
     * @param {{ bead_id: string, step: string, reason: string, bd_restore?: string|null, detail?: string|null, summary?: string|null, output_tail?: string|null, log_path?: string|null, failure_code?: string, retryable?: boolean, retry_count?: number, next_retry_at?: number, fetch_failure?: 'timeout'|'nonzero', elapsed_ms?: number, verify_operation_id?:string, deploy_operation_id?: string }} input
     * @returns {QueueOpResult}
     */
    recordCleanupFailure(workspace, input) {
      const {
        bead_id,
        step,
        reason,
        bd_restore,
        detail,
        summary,
        output_tail,
        log_path,
        failure_code,
        retryable,
        retry_count,
        next_retry_at,
        fetch_failure,
        elapsed_ms,
        deploy_operation_id
      } = input;
      return applyUnconditional(workspace, (next) => {
        if (
          typeof bead_id !== 'string' ||
          bead_id.length === 0 ||
          typeof reason !== 'string' ||
          reason.length === 0 ||
          (failure_code !== undefined &&
            (typeof failure_code !== 'string' || failure_code.length === 0)) ||
          (fetch_failure !== undefined &&
            fetch_failure !== 'timeout' &&
            fetch_failure !== 'nonzero') ||
          (elapsed_ms !== undefined &&
            (!Number.isFinite(elapsed_ms) || Number(elapsed_ms) < 0)) ||
          (retry_count !== undefined &&
            (!Number.isInteger(retry_count) || Number(retry_count) < 0))
        ) {
          return false;
        }
        // `cleanup_failed` describes a `pr_wait` member (or an external row,
        // which has no durable lane at all — the same bypass `enqueueMember`
        // keeps). A bead sitting in `queue`, a serial lane, or `done` has no
        // post-merge cleanup to have failed: the write is refused so a second
        // concurrent cleanup path cannot leave an orphan behind a bead that
        // already finished (UI-a9ky).
        if (inNonPrWaitLane(next, bead_id)) {
          return false;
        }
        const diagnosis = next.cleanup_failed[bead_id]?.diagnosis;
        next.cleanup_failed[bead_id] = {
          step: typeof step === 'string' ? step : '',
          reason,
          bd_restore: typeof bd_restore === 'string' ? bd_restore : null,
          at: now(),
          detail:
            typeof detail === 'string' && detail.length > 0 ? detail : null
        };
        if (typeof summary === 'string' && summary.length > 0) {
          next.cleanup_failed[bead_id].summary = summary;
        }
        if (typeof output_tail === 'string' && output_tail.length > 0) {
          next.cleanup_failed[bead_id].output_tail = output_tail;
        }
        if (typeof log_path === 'string' && log_path.length > 0) {
          next.cleanup_failed[bead_id].log_path = log_path;
        }
        if (typeof failure_code === 'string') {
          next.cleanup_failed[bead_id].failure_code = failure_code;
        }
        if (typeof retryable === 'boolean') {
          next.cleanup_failed[bead_id].retryable = retryable;
        }
        if (Number.isInteger(retry_count) && Number(retry_count) >= 0) {
          next.cleanup_failed[bead_id].retry_count = Number(retry_count);
        }
        if (
          typeof next_retry_at === 'number' &&
          Number.isFinite(next_retry_at)
        ) {
          next.cleanup_failed[bead_id].next_retry_at = next_retry_at;
        }
        if (fetch_failure === 'timeout' || fetch_failure === 'nonzero') {
          next.cleanup_failed[bead_id].fetch_failure = fetch_failure;
        }
        if (Number.isFinite(elapsed_ms) && Number(elapsed_ms) >= 0) {
          next.cleanup_failed[bead_id].elapsed_ms = Number(elapsed_ms);
        }
        if (
          typeof input.verify_operation_id === 'string' &&
          input.verify_operation_id
        ) {
          next.cleanup_failed[bead_id].verify_operation_id =
            input.verify_operation_id;
        }
        // The failed deploy run this stop waited on (UI-8ufc): a coverage
        // resume adopts only that run's covering success.
        if (
          typeof deploy_operation_id === 'string' &&
          deploy_operation_id.length > 0
        ) {
          next.cleanup_failed[bead_id].deploy_operation_id =
            deploy_operation_id;
        }
        if (diagnosis) {
          next.cleanup_failed[bead_id].diagnosis = diagnosis;
        }
        noteIntentCleanupFailure(next, bead_id, next.cleanup_failed[bead_id]);
        return true;
      });
    },

    /**
     * Record a cleanup stop of an external PR the lane does not hold: only its
     * completion intent can carry it, because `cleanup_failed` describes a
     * lane row. No-op without an open intent.
     *
     * @param {string} workspace
     * @param {{ bead_id: string, step: string, reason: string, detail?: string|null }} input
     * @returns {QueueOpResult}
     */
    recordCompletionCleanupFailure(workspace, input) {
      const { bead_id, step, reason, detail } = input;
      return applyUnconditional(workspace, (next) =>
        noteIntentCleanupFailure(next, bead_id, {
          step,
          reason,
          detail,
          at: now()
        })
      );
    },

    /**
     * Queue a person's forced merge of one PR at one commit
     * (worker-force-api §3 `merge`). Every hold this store keeps for the row —
     * the shelf, a yielded or running resolution turn, a verification repair,
     * a saga about something else — is taken away instead of refused. Only a
     * merge call already sent to GitHub is left alone: nobody knows yet
     * whether it landed.
     *
     * `seen_revision` is the queue a clicking person looked at. A cancel, a
     * shelf or another row since then took the click back, and this write does
     * not give the authority again (ADR UI-xa8m-2). Without a history that
     * reaches back so far — after a restart — a new click is asked for.
     *
     * @param {string} workspace
     * @param {DirectMergePin & { external?: boolean, seen_revision?: number }} input
     * @returns {QueueOpResult & { authority_id?: string }}
     */
    forceDirectMerge(workspace, input) {
      const { bead_id, pr_number, pr_url, head_sha, target_base } = input;
      const { seen_revision } = input;
      const direct = { bead_id, pr_number, pr_url, head_sha, target_base };
      /** @type {string|null} */
      let reason = null;
      /** @type {string|undefined} */
      let authority_id;
      const result = applyUnconditional(workspace, (next) => {
        if (!isDirectMergePin(direct)) {
          reason = 'target_changed';
          return false;
        }
        if (!enqueueMember(next, bead_id, input.external === true)) {
          reason = 'not_in_pr_wait';
          return false;
        }
        // A request cut off by a restart finds the merge it already queued or
        // sent, and goes on with that one.
        const call = next.direct_merges?.[bead_id];
        const queued = next.merge_queue.find(
          (entry) => entry.bead_id === bead_id
        )?.authority;
        // A command sent on no shared turn has nobody else to release it, so
        // once its answer is overdue a person's click stands in for it. The
        // same PR at the same commit cannot merge twice (UI-yvny §4).
        const send = next.merge_sends?.[pr_url];
        const replaces =
          !!send &&
          send.turn_id === null &&
          send.head_sha === head_sha &&
          now() >= send.deadline_at;
        if (send && !replaces && call?.state !== 'calling') {
          reason = 'merge_call_unconfirmed';
          return false;
        }
        if (call?.state === 'calling' && !replaces) {
          if (
            call.pr_url === pr_url &&
            call.head_sha === head_sha &&
            call.target_base === target_base
          ) {
            authority_id = call.request_id;
          } else {
            reason = 'merge_call_unconfirmed';
          }
          return false;
        }
        if (
          !replaces &&
          queued?.id &&
          isDeepStrictEqual(queued.direct, direct)
        ) {
          authority_id = queued.id;
          return false;
        }
        if (
          seen_revision !== undefined &&
          !actionRevisionMatches(
            workspace,
            seen_revision,
            mergeRevocationKeys(bead_id)
          )
        ) {
          reason = 'selection_changed';
          return false;
        }
        delete next.merge_sends?.[pr_url];
        delete next.merge_shelved[bead_id];
        removeVerifyRepairs(next, bead_id);
        next.merge_queue = next.merge_queue.filter(
          (entry) => entry.bead_id !== bead_id
        );
        const intent = next.completion_intents[bead_id];
        if (
          intent &&
          (intent.subject.bead_id !== bead_id ||
            intent.target_base !== target_base ||
            intent.subject.pr_url !== pr_url ||
            intent.subject.merged_sha ||
            intent.phase === 'completed')
        ) {
          delete next.completion_intents[bead_id];
        } else if (intent) {
          intent.active_op = null;
        }
        authority_id = randomUUID();
        grantDirectMerge(next, direct, authority_id, now());
        return true;
      });
      return {
        ...result,
        ...(reason === null ? {} : { reason }),
        ...(authority_id === undefined ? {} : { authority_id })
      };
    },

    /**
     * @param {string} workspace
     * @param {string} bead_id
     * @param {string} request_id
     */
    forgetDirectRejection(workspace, bead_id, request_id) {
      return applyUnconditional(workspace, (next) => {
        const record = next.direct_merges?.[bead_id];
        if (
          !next.direct_merges ||
          record?.request_id !== request_id ||
          !['base_behind', 'conflict', 'refused'].includes(record.state)
        ) {
          return false;
        }
        delete next.direct_merges[bead_id];
        return true;
      });
    },

    /**
     * Save the call before contacting GitHub. Only its original owner can settle it.
     *
     * @param {string} workspace
     * @param {MergeAuthority} authority
     * @param {DirectMergeRecord['state']} state
     * @param {string|null} [merge_sha]
     * @param {string} [reason] - Why a `refused` merge did not happen.
     */
    recordDirectMerge(workspace, authority, state, merge_sha = null, reason) {
      return applyUnconditional(workspace, (next) =>
        applyDirectMerge(next, authority, state, merge_sha, reason)
      );
    },

    /**
     * Save one merge command before it is sent (UI-yvny §4), a forced merge's
     * `calling` in the same write. A caller whose write did not stick sends
     * nothing. A PR whose last command has no known outcome takes no other.
     *
     * @param {string} workspace
     * @param {MergeSend} send
     * @param {MergeAuthority|null} [authority] - The forced merge it is for.
     * @returns {QueueOpResult}
     */
    recordMergeSend(workspace, send, authority = null) {
      return applyUnconditional(workspace, (next) => {
        const record = normalizeMergeSend(send);
        if (
          !record ||
          next.merge_sends?.[record.pr_url] ||
          (authority && !applyDirectMerge(next, authority, 'calling', null))
        ) {
          return false;
        }
        next.merge_sends ??= {};
        next.merge_sends[record.pr_url] = record;
        return true;
      });
    },

    /**
     * Add what became known about an open send. Nothing changes the send
     * itself, its deadline least of all.
     *
     * @param {string} workspace
     * @param {{ pr_url: string, request_id: string, process?: MergeSend['process'], exit?: MergeSend['exit'], wait?: MergeSendWait }} input
     * @returns {QueueOpResult}
     */
    noteMergeSend(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        const send = next.merge_sends?.[input.pr_url];
        if (!send || send.request_id !== input.request_id) {
          return false;
        }
        const noted = normalizeMergeSend({
          ...send,
          ...(input.process ? { process: input.process } : {}),
          ...(input.exit ? { exit: input.exit } : {}),
          ...(input.wait ? { wait: input.wait } : {})
        });
        if (!noted || isDeepStrictEqual(noted, send)) {
          return false;
        }
        Object.assign(send, noted);
        return true;
      });
    },

    /**
     * Drop a send whose outcome GitHub named: it refused the merge for a known
     * reason, or the PR is merged.
     *
     * @param {string} workspace
     * @param {{ pr_url: string }} input
     * @returns {QueueOpResult}
     */
    closeMergeSend(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        if (!next.merge_sends?.[input.pr_url]) {
          return false;
        }
        delete next.merge_sends[input.pr_url];
        return true;
      });
    },

    /**
     * End the request of a merge confirmed not landed (UI-yvny §4), in the one
     * write that also closes its send and fails a forced merge's `calling`: a
     * restart in between must not find a request without its send, which would
     * be sent again.
     *
     * The commit is not enrolled again. A completion root stops for a person
     * and an item without one leaves its commit-bound exclusion; only a new
     * [머지] takes either. A PR that moved to another commit meanwhile loses
     * nothing but the send, because the end belongs to the commit.
     *
     * `comment_at` stays null: the completion driver owes the announcement and
     * finds that here, whoever confirmed the merge.
     *
     * @param {string} workspace
     * @param {{ pr_url: string, request_id: string, head_sha: string|null, reason: string }} input
     * - `head_sha` is the commit the PR is at now, and null for a closed PR: its
     * bead may already wait on the next one, so only the request ends.
     * @returns {QueueOpResult}
     */
    settleUnlandedMerge(workspace, input) {
      const { pr_url, request_id, reason } = input;
      return applyUnconditional(workspace, (next) => {
        const send = next.merge_sends?.[pr_url];
        if (!next.merge_sends || send?.request_id !== request_id) {
          return false;
        }
        delete next.merge_sends[pr_url];
        const { bead_id, head_sha } = send;
        const call = next.direct_merges?.[bead_id];
        if (call?.state === 'calling' && call.request_id === request_id) {
          call.state = 'refused';
          call.reason = reason;
        }
        const intent = next.completion_intents[bead_id];
        const moved = input.head_sha !== head_sha;
        const row = next.merge_queue.find((entry) => entry.bead_id === bead_id);
        const forced = !!row?.authority?.direct;
        if (!moved || (forced && row?.authority?.id === request_id)) {
          next.merge_queue = next.merge_queue.filter((entry) => entry !== row);
        }
        if (moved) {
          if (forced && intent?.phase === 'merging') {
            intent.phase = 'paused';
            intent.active_op = null;
          }
          return true;
        }
        const at = now();
        const ended = `retry_exhausted:${reason}`;
        if (!intent) {
          next.auto_merge_skips[bead_id] = { head_sha, reason: ended, at };
        } else if (
          intent.phase !== 'completed' &&
          (intent.subject.pr_url === null || intent.subject.pr_url === pr_url)
        ) {
          intent.phase = 'needs_human';
          intent.active_op = null;
          intent.auto_resolution = null;
          intent.paused_resolution = null;
          delete intent.merge_retry;
          intent.terminal_reason = {
            reason: ended,
            stage: 'merge_subject',
            failure_key: null,
            evidence: null,
            log_path: null,
            op_id: null,
            comment_at: null,
            at
          };
        }
        return true;
      });
    },

    /**
     * Count one merge refused before its command was sent against the root's
     * deadline for its commit, and let the items behind take the turn
     * (UI-yvny §4). The first refusal starts the deadline; a later one keeps it
     * whatever its reason.
     *
     * @param {string} workspace
     * @param {{ root_bead_id: string, reason: string, next_at: number }} input
     * @returns {QueueOpResult & { exhausted: boolean }}
     */
    noteMergeRefusal(workspace, input) {
      const { root_bead_id, reason, next_at } = input;
      const at = now();
      let exhausted = false;
      const result = applyUnconditional(workspace, (next) => {
        const intent = next.completion_intents[root_bead_id];
        const head_sha = intent?.subject.head_sha;
        if (
          !intent ||
          !head_sha ||
          intent.phase === 'needs_human' ||
          intent.phase === 'completed'
        ) {
          return false;
        }
        const prior =
          intent.merge_retry?.head_sha === head_sha ? intent.merge_retry : null;
        intent.merge_retry = {
          head_sha,
          reason,
          spent_ms: prior?.spent_ms ?? 0,
          since: prior?.since ?? at,
          next_at
        };
        exhausted = exhaustedMergeRetry(intent, head_sha, at) !== null;
        moveBehindRunnable(next, root_bead_id);
        return true;
      });
      return { ...result, exhausted };
    },

    /**
     * Let the items behind a root take the merge turn while the outcome of its
     * sent merge is still open.
     *
     * @param {string} workspace
     * @param {string} bead_id
     * @returns {QueueOpResult}
     */
    yieldMergeTurn(workspace, bead_id) {
      return applyUnconditional(workspace, (next) =>
        moveBehindRunnable(next, bead_id)
      );
    },

    /**
     * An observed MERGED PR settles the `calling` record for the same pinned
     * PR and base, whichever path saw the merge first; the call pinned the head.
     *
     * @param {string} workspace
     * @param {{bead_id:string,pr_url:string,target_base:string,merge_sha:string}} observed
     */
    settleObservedDirectMerge(workspace, observed) {
      return applyUnconditional(workspace, (next) => {
        const record = next.direct_merges?.[observed.bead_id];
        if (
          !record ||
          record.state !== 'calling' ||
          !isSha(observed.merge_sha) ||
          record.pr_url !== observed.pr_url ||
          record.target_base !== observed.target_base
        ) {
          return false;
        }
        record.state = 'merged';
        record.merge_sha = observed.merge_sha.toLowerCase();
        delete next.merge_sends?.[record.pr_url];
        return true;
      });
    },

    /**
     * Clear a bead's cleanup-failure record (scheduler-owned, no CAS). No-op
     * (no revision bump) when absent.
     *
     * @param {string} workspace
     * @param {string} bead_id
     * @returns {QueueOpResult}
     */
    clearCleanupFailure(workspace, bead_id) {
      return applyUnconditional(workspace, (next) => {
        if (!Object.hasOwn(next.cleanup_failed, bead_id)) {
          return false;
        }
        delete next.cleanup_failed[bead_id];
        return true;
      });
    },

    /**
     * Claim the `정리 중단` announcement of ONE cleanup stop (UI-gske §3.5)
     * before it is sent. The record's own `at` is the failure identity, so a
     * claim for a record that was replaced since — or one already claimed — is
     * refused and the caller sends nothing.
     *
     * @param {string} workspace
     * @param {{ bead_id: string, at: number }} input
     * @returns {QueueOpResult}
     */
    markCleanupInterruptionNotified(workspace, input) {
      const { bead_id, at } = input;
      return applyUnconditional(workspace, (next) => {
        const record = next.cleanup_failed[bead_id];
        if (
          !record ||
          record.at !== at ||
          typeof record.interruption_notified_at === 'number'
        ) {
          return false;
        }
        record.interruption_notified_at = now();
        return true;
      });
    },

    /**
     * Store general or quick_fix orchestration defaults as VALUES under the queue CAS
     * (spec §C.5). This replaces both the preset reference and the per-key
     * `exec_defaults` map: the worker launcher is the only consumer of these
     * keys, so the workspace holds the value itself rather than pointing at a
     * shared preset.
     *
     * A `null` (or empty) value clears that key. The whole call is rejected —
     * with no partial write — when any named key is not an orchestration key or
     * carries a value the current catalog rejects.
     *
     * Each profile's applied-preset record is an INDEPENDENT optional field:
     * a call that names one leaves the other exactly as it stands, and a call
     * that names both writes both under this one revision.
     *
     * @param {string} workspace
     * @param {{ expected_revision: number, values: Record<string, string|null>, applied_exec_preset?: AppliedExecPreset|null, applied_quick_fix_preset?: AppliedExecPreset|null }} input
     * @returns {QueueOpResult}
     */
    setOrchestrationDefaults(workspace, input) {
      const { expected_revision, values } = input;
      /** @type {Set<string>} */
      const fields = new Set();
      const result = applyMutation(workspace, expected_revision, (next) => {
        if (!isRecord(values)) {
          return false;
        }
        const enums = execSettingEnums();
        const stored = /** @type {Record<string, unknown>} */ (
          /** @type {unknown} */ (next)
        );
        /** @type {Record<string, string|null>} */
        const normalized = {};
        for (const [key, value] of Object.entries(values)) {
          if (
            !ORCHESTRATION_KEYS.includes(key) &&
            !QUICK_FIX_ORCHESTRATION_KEYS.includes(key)
          ) {
            return false;
          }
          if (value === null || value === '') {
            normalized[key] = null;
            continue;
          }
          const enum_key = QUICK_FIX_ORCHESTRATION_KEYS.includes(key)
            ? key.slice('quick_fix_'.length)
            : key;
          // Restating the stored value is accepted even when the catalog no
          // longer lists it: a read keeps an unlisted Codex pinned model
          // verbatim (UI-gpac §3.3), and a bulk form sends back what it read.
          if (
            typeof value !== 'string' ||
            (!enums[enum_key].includes(value) && stored[key] !== value)
          ) {
            return false;
          }
          normalized[key] = value;
        }
        if (Object.keys(normalized).length === 0) {
          return false;
        }
        for (const profile of ['general', 'quick_fix']) {
          const prefix = profile === 'quick_fix' ? 'quick_fix_' : '';
          const keys = ['runtime', 'model', 'effort'].map(
            (axis) => prefix + 'orchestration_' + axis
          );
          if (!keys.some((key) => Object.hasOwn(normalized, key))) {
            continue;
          }
          const [runtime, model, effort] = keys.map((key) =>
            Object.hasOwn(normalized, key) ? normalized[key] : stored[key]
          );
          if (
            runtime &&
            runtime !== 'auto' &&
            model &&
            model !== 'auto' &&
            modelRunner(runtimeCatalog(), model) !== runtime
          ) {
            return false;
          }
          if (runtime || model === 'auto' || effort === 'auto') {
            const previous = next.assignment_profiles?.[profile];
            const last =
              stored[prefix + 'orchestration_model'] ||
              stored.orchestration_model;
            const strength =
              stored[prefix + 'orchestration_effort'] ||
              stored.orchestration_effort;
            const defaults =
              last && last !== 'auto' && modelRunner(runtimeCatalog(), last)
                ? {
                    runtime: modelRunner(runtimeCatalog(), last),
                    model: last,
                    ...(strength && strength !== 'auto'
                      ? { effort: strength }
                      : {})
                  }
                : previous?.defaults;
            next.assignment_profiles = {
              ...next.assignment_profiles,
              [profile]: {
                defaults,
                prior_policy: previous?.prior_policy || next.difficulty_policy
              }
            };
          }
        }
        for (const [key, value] of Object.entries(normalized)) {
          stored[key] = value;
          fields.add(
            QUICK_FIX_ORCHESTRATION_KEYS.includes(key)
              ? APPLIED_PRESET_FIELDS.quick_fix
              : APPLIED_PRESET_FIELDS.general
          );
        }
        if (
          !validateExecSpeeds({
            ...stored,
            orchestration_model:
              stored.orchestration_model ?? ORCHESTRATION_MODEL_FALLBACK
          }).ok ||
          !validateExecSpeeds({
            orchestration_model:
              stored.quick_fix_orchestration_model ??
              stored.orchestration_model ??
              ORCHESTRATION_MODEL_FALLBACK,
            // Under its own model the quick_fix lane checks only its own speed:
            // dispatch drops an inherited general speed that model does not
            // support (UI-kjb1r).
            orchestration_speed:
              stored.quick_fix_orchestration_speed ??
              (stored.quick_fix_orchestration_model
                ? undefined
                : stored.orchestration_speed)
          }).ok
        ) {
          return false;
        }
        for (const field of Object.values(APPLIED_PRESET_FIELDS)) {
          if (Object.hasOwn(input, field)) {
            fields.add(field);
            stored[field] = normalizeAppliedExecPreset(
              /** @type {Record<string, unknown>} */ (input)[field]
            );
          }
        }
        return true;
      });
      return recordProfileWrite(workspace, result, fields);
    },

    /**
     * Consume a revision before every non-atomic profile write, even with null
     * provenance. `applies_to` names the profile record — or records, as an
     * array — this clear targets; an absent value means `general` alone.
     *
     * @param {string} workspace
     * @param {{ expected_revision: number, applies_to?: unknown }} input
     * @returns {QueueOpResult}
     */
    clearAppliedExecPreset(workspace, input) {
      const fields = appliedPresetFieldsFor(input?.applies_to);
      const result = applyMutation(
        workspace,
        input.expected_revision,
        (next) => {
          const target = /** @type {Record<string, unknown>} */ (
            /** @type {unknown} */ (next)
          );
          for (const field of fields) {
            target[field] = null;
          }
          return true;
        },
        false,
        true
      );
      return recordProfileWrite(workspace, result, fields);
    },

    /**
     * Record the workspace's session-defaults migration completion marker
     * (spec §F). Written only after every destination read back, and read on
     * the next start to skip the whole procedure.
     *
     * @param {string} workspace
     * @param {{ expected_revision: number }} input
     * @returns {QueueOpResult}
     */
    markSessionDefaultsMigrated(workspace, input) {
      return applyMutation(workspace, input.expected_revision, (next) => {
        next.session_defaults_migration = {
          version: SESSION_DEFAULTS_MIGRATION_VERSION,
          at: Date.now()
        };
        return true;
      });
    },

    /**
     * @param {string} workspace
     * @param {number} revision
     * @param {Record<string,string>} policy
     */
    setDifficultyPolicy(workspace, revision, policy) {
      return applyMutation(workspace, revision, (next) => {
        next.difficulty_policy = { ...policy };
        return true;
      });
    },

    /**
     * Delete the retired `default_exec_preset_id` / `exec_defaults` fields.
     * Migration-only: it runs AFTER the completion marker, which is what makes
     * a part-way migration safe to re-run.
     *
     * @param {string} workspace
     * @param {{ expected_revision: number }} input
     * @returns {QueueOpResult}
     */
    clearLegacyExecFields(workspace, input) {
      return applyMutation(workspace, input.expected_revision, (next) => {
        const legacy_queue = /** @type {Record<string, unknown>} */ (
          /** @type {unknown} */ (next)
        );
        const had =
          Object.hasOwn(legacy_queue, 'default_exec_preset_id') ||
          Object.hasOwn(legacy_queue, 'exec_defaults');
        delete legacy_queue.default_exec_preset_id;
        delete legacy_queue.exec_defaults;
        return had;
      });
    },

    /**
     * Record why a bead was refused or skipped (scheduler-owned, no CAS). A
     * DIFFERENT reason overwrites the prior record; the SAME reason is an
     * atomic no-op (`ok:false`, no revision bump). The guard lives here rather
     * than in the caller because `tick()` is not serialized — concurrent passes
     * reading the same stale "nothing recorded" snapshot would each write and
     * fan out, and a permanently not-ready bead would bump the revision on
     * every tick. `ok` therefore reports whether the record was APPLIED, which
     * is what the scheduler gates its fanout on.
     *
     * `stale:true` records the non-blocking admitted-with-a-stale-receipt
     * observation instead of a refusal (UI-dlim §3.4); it participates in the
     * same-record no-op guard, so a stale flag flipping is a real change.
     *
     * @param {string} workspace
     * @param {{ bead_id: string, reason: string, at?:number,deadline_at?:number, stale?: boolean, stale_work?: unknown, blockers?: unknown, gate?: unknown, window?: unknown }} input
     * @returns {QueueOpResult}
     */
    recordAdmission(workspace, input) {
      const { bead_id, reason } = input;
      const cpu_wait =
        reason === 'cpu_wait' &&
        typeof input.at === 'number' &&
        typeof input.deadline_at === 'number' &&
        Number.isSafeInteger(input.at) &&
        Number.isSafeInteger(input.deadline_at) &&
        input.deadline_at > input.at
          ? { at: input.at, deadline_at: input.deadline_at }
          : null;
      const stale = input.stale === true;
      const stale_work = normalizeStaleWork(input.stale_work);
      const blockers = normalizeAdmissionBlockers(input.blockers);
      const gate = normalizeAdmissionGate(input.gate);
      const window =
        reason === 'prior_window_active'
          ? normalizePriorWindow(input.window)
          : null;
      return applyUnconditional(workspace, (next) => {
        if (
          typeof bead_id !== 'string' ||
          bead_id.length === 0 ||
          typeof reason !== 'string' ||
          reason.length === 0
        ) {
          return false;
        }
        const prior = next.admission[bead_id];
        if (
          prior &&
          prior.reason === reason &&
          prior.deadline_at === cpu_wait?.deadline_at &&
          (!cpu_wait || prior.at === cpu_wait.at) &&
          (prior.stale === true) === stale &&
          JSON.stringify(prior.stale_work ?? null) ===
            JSON.stringify(stale_work) &&
          JSON.stringify(prior.blockers ?? null) === JSON.stringify(blockers) &&
          JSON.stringify(prior.gate ?? null) === JSON.stringify(gate) &&
          JSON.stringify(prior.window ?? null) === JSON.stringify(window)
        ) {
          return false;
        }
        next.admission[bead_id] = {
          reason,
          ...(cpu_wait || { at: now() }),
          ...(stale ? { stale: true } : {}),
          ...(stale_work === null ? {} : { stale_work }),
          ...(blockers === null ? {} : { blockers }),
          ...(gate === null ? {} : { gate }),
          ...(window === null ? {} : { window })
        };
        return true;
      });
    },

    /**
     * Drop a bead from the lanes AND its skip badge in ONE persist
     * (scheduler-owned, no CAS) — the terminal-status dequeue: a bead closed
     * outside the worker can never dispatch, so re-badging it every tick is the
     * only thing repeating it would achieve.
     *
     * Reports `ok:false` WITHOUT a revision bump when there was nothing to drop,
     * for the same reason {@link recordAdmission} no-ops an unchanged reason: a
     * repeating tick must not bump the revision forever.
     *
     * @param {string} workspace
     * @param {{ bead_id: string }} input
     * @returns {QueueOpResult}
     */
    dropFromQueue(workspace, input) {
      const { bead_id } = input;
      return applyUnconditional(workspace, (next) => {
        if (typeof bead_id !== 'string' || bead_id.length === 0) {
          return false;
        }
        const in_lane =
          next.queue.some((e) => e.bead_id === bead_id) ||
          next.serial_lanes.some((lane) =>
            lane.entries.some((e) => e.bead_id === bead_id)
          ) ||
          next.pr_wait.some((e) => e.bead_id === bead_id) ||
          next.done.some((e) => e.bead_id === bead_id);
        if (
          !in_lane &&
          !Object.hasOwn(next.admission, bead_id) &&
          next.followup_requests[bead_id]?.state !== 'pending'
        ) {
          return false;
        }
        removeFromLanes(next, bead_id);
        settleFollowup(next, bead_id, 'cancelled');
        clearFailureResume(next, bead_id, true);
        delete next.admission[bead_id];
        return true;
      });
    },

    /**
     * Clear a bead's admission record (scheduler-owned, no CAS). No-op (no
     * revision bump) when absent.
     *
     * @param {string} workspace
     * @param {string} bead_id
     * @returns {QueueOpResult}
     */
    clearAdmission(workspace, bead_id) {
      return applyUnconditional(workspace, (next) => {
        if (!Object.hasOwn(next.admission, bead_id)) {
          return false;
        }
        delete next.admission[bead_id];
        return true;
      });
    },

    /**
     * Drop every transient admission badge of the workspace (2026-10-01
     * stall-reconcile D4) once a bd read there succeeded: what the badge
     * reported is no longer what the environment says, and the next
     * evaluation records it again if it still holds. No-op (no revision bump)
     * when none is recorded.
     *
     * @param {string} workspace
     * @returns {QueueOpResult}
     */
    clearTransientAdmissions(workspace) {
      return applyUnconditional(workspace, (next) => {
        let changed = false;
        for (const [bead_id, admission] of Object.entries(next.admission)) {
          if (TRANSIENT_ADMISSION_REASONS.includes(admission.reason)) {
            delete next.admission[bead_id];
            changed = true;
          }
        }
        return changed;
      });
    },

    /**
     * Force the auto_advance flag (scheduler-owned, no CAS) — used to turn
     * execution OFF on a session failure or a reconcile failure. The failed
     * decision tile makes that halt actionable (worker-phase2 §2).
     *
     * @param {string} workspace
     * @param {boolean} on
     * @returns {QueueOpResult}
     */
    setAutoAdvance(workspace, on) {
      return applyUnconditional(workspace, (next) => {
        next.auto_advance = !!on;
        return true;
      });
    },

    /**
     * Halt automatic dispatch and bind responsibility to one attempt in the
     * same durable mutation.
     *
     * @param {string} workspace
     * @param {{ attempt_id: string }} input
     * @returns {QueueOpResult}
     */
    haltAutoAdvanceForAttempt(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        if (next.auto_advance !== true) {
          return false;
        }
        const attempt = next.attempts[input.attempt_id];
        next.auto_advance = false;
        if (attempt) {
          next.attempts[input.attempt_id] = makeAttempt({
            ...attempt,
            halted_auto_advance: true
          });
        }
        return true;
      });
    },

    /**
     * Apply one event to the durable retry lineages and return its effects.
     *
     * @param {string} workspace
     * @param {{ event: import('./queue-hold.js').RetryEvent, now?: number }} input
     * @returns {{ ok: boolean, effects: import('./queue-hold.js').RetryEffect[], lineages: import('./queue-hold.js').RetryLineage[] }}
     */
    applyRetryEvent(workspace, input) {
      const at = typeof input.now === 'number' ? input.now : now();
      /** @type {import('./queue-hold.js').RetryResult|null} */
      let outcome = null;
      const result = applyUnconditional(workspace, (next) => {
        outcome = applyRetryState(next, input.event, at);
        return true;
      });
      const settled =
        /** @type {import('./queue-hold.js').RetryResult|null} */ (outcome);
      return {
        ok: result.ok === true,
        effects: settled ? settled.effects : [],
        lineages: settled ? settled.state.lineages : []
      };
    },

    /**
     * Stamp a `parked` attempt as resumed (spec §3.1). The write is what makes
     * the present→absent `awaiting_user` transition fire ONCE: an attempt that
     * already carries the stamp is refused, so a repeated bd-change signal
     * cannot dispatch the same bead twice.
     *
     * @param {string} workspace
     * @param {{ attempt_id: string, at?: number }} input
     * @returns {QueueOpResult}
     */
    markParkedResumed(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        const attempt = next.attempts[input.attempt_id];
        if (
          !attempt ||
          attempt.status !== 'parked' ||
          typeof attempt.parked_resumed_at === 'number'
        ) {
          return false;
        }
        next.attempts[input.attempt_id] = makeAttempt({
          ...attempt,
          parked_resumed_at: typeof input.at === 'number' ? input.at : now()
        });
        return true;
      });
    },

    /**
     * Close out a bead's earlier `retry_wait` records when its ladder moves on
     * (spec §6): only the attempt the retry actually runs on stays waiting, and
     * every earlier rung becomes `superseded` so the bead shows ONE live tile.
     *
     * @param {string} workspace
     * @param {{ bead_id: string, except_attempt_id?: string|null }} input
     * @returns {QueueOpResult}
     */
    supersedeRetryAttempts(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        let changed = false;
        for (const [attempt_id, attempt] of Object.entries(next.attempts)) {
          if (
            attempt.bead_id !== input.bead_id ||
            attempt.status !== 'retry_wait' ||
            attempt_id === input.except_attempt_id
          ) {
            continue;
          }
          next.attempts[attempt_id] = makeAttempt({
            ...attempt,
            status: 'superseded'
          });
          changed = true;
        }
        return changed;
      });
    },

    /**
     * Give a `retry_wait` attempt back the lineage it lost (2026-10-01
     * stall-reconcile D3): the bead's latest implementation attempt waiting
     * on a rung must have a ladder, or nothing will ever wake it. Rebuilt from
     * the attempt's own `retry` stamp and due at `at`. A rung whose `next_at`
     * was cleared is one the ladder deliberately stopped (a closed bead), so
     * it is not revived.
     *
     * @param {string} workspace
     * @param {{ attempt_id: string, at: number }} input
     * @returns {QueueOpResult}
     */
    restoreRetryLineage(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        const attempt = next.attempts[input.attempt_id];
        const shared_retry =
          attempt?.status === 'failed' &&
          recoveredSharedRefusal(attempt.cause_detail?.retry_refused) &&
          !attempt.dismissed_at &&
          !attempt.control &&
          !attempt.retry?.exhausted &&
          !humanWaitBlocked(workspace, attempt.bead_id) &&
          !next.done.some((item) => item.bead_id === attempt.bead_id) &&
          !next.pr_wait.some((item) => item.bead_id === attempt.bead_id);
        if (
          !attempt ||
          (attempt.status !== 'retry_wait' && !shared_retry) ||
          attempt.withdrawn ||
          !attempt.retry ||
          (attempt.conflict_resolution &&
            !conflictRetryValid(next, attempt, true)) ||
          typeof attempt.retry.next_at !== 'number' ||
          next.lineages.some((lineage) => lineage.bead_id === attempt.bead_id)
        ) {
          return false;
        }
        /** @type {Attempt|null} */
        let latest = null;
        for (const candidate of Object.values(next.attempts)) {
          if (
            candidate.bead_id === attempt.bead_id &&
            candidate.kind === 'implementation'
          ) {
            latest = candidate;
          }
        }
        if (latest !== attempt) {
          return false;
        }
        const retry = attempt.retry;
        if (shared_retry) {
          attempt.status = 'retry_wait';
          if (attempt.cause_detail) {
            delete attempt.cause_detail.retry_refused;
          }
        }
        next.lineages.push({
          bead_id: attempt.bead_id,
          origin_attempt_id: retry.origin_attempt_id ?? attempt.attempt_id,
          cause: retry.cause,
          attempts: retry.attempts,
          ...(retry.base_moved_count
            ? { base_moved_count: retry.base_moved_count }
            : {}),
          next_at: attempt.conflict_resolution ? retry.next_at : input.at
        });
        return true;
      });
    },

    /**
     * Dismiss repair failures whose target became moot and restore automatic
     * dispatch, when eligible, in the same durable write.
     *
     * @param {string} workspace
     * @param {{ attempt_ids: string[] }} input
     * @returns {QueueOpResult}
     */
    settleMootRepairFailures(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        let dismissed_any = false;
        let dismissed_halting = false;
        for (const attempt_id of new Set(input.attempt_ids)) {
          const attempt = next.attempts[attempt_id];
          if (
            !attempt ||
            attempt.status !== 'failed' ||
            typeof attempt.dismissed_at === 'number'
          ) {
            continue;
          }
          next.attempts[attempt_id] = makeAttempt({
            ...attempt,
            dismissed_at: now()
          });
          dismissed_any = true;
          dismissed_halting ||= attempt.halted_auto_advance === true;
        }
        if (!dismissed_any) {
          return false;
        }

        if (
          dismissed_halting &&
          next.auto_advance === false &&
          !hasUnhandledAutoAdvanceFailure(next)
        ) {
          next.auto_advance = true;
        }
        return true;
      });
    },

    /**
     * Queue one or more `pr_wait` beads for the sequential merge driver
     * (UI-5v7d §1). CAS-guarded: both the single [머지] click and the lane's
     * [일괄 머지] land here, and both start from a snapshot the user saw.
     *
     * Add-all is ONE call with many entries rather than a call per bead,
     * because each write bumps the revision — a per-bead loop would make every
     * bead after the first fail its own CAS.
     *
     * Membership: a bead must be in the durable `pr_wait` lane, OR the caller
     * must declare it an EXTERNAL pr_wait row (`external: true`). External rows
     * are synthesized on the wire from bd (UI-7agi §2) and never live in
     * `queue.json`, so the store cannot see them; the ws layer that owns that
     * overlay is what vouches for them here.
     *
     * Duplicate queuing is a NO-OP for that bead, not a rejection: a whole
     * add-all whose rows are already queued still reports `ok` when it queued
     * at least one, and rejects only when it queued nothing at all.
     *
     * @param {string} workspace
     * @param {{ expected_revision: number, entries: Array<{ bead_id: string, external?: boolean }> }} input
     * @returns {QueueOpResult}
     */
    enqueueMerge(workspace, input) {
      const { expected_revision, entries } = input;
      return applyMutation(workspace, expected_revision, (next) => {
        if (!Array.isArray(entries) || entries.length === 0) {
          return false;
        }
        let added = 0;
        let cleared = 0;
        for (const entry of entries) {
          const bead_id = entry && entry.bead_id;
          if (typeof bead_id !== 'string' || bead_id.length === 0) {
            continue;
          }
          if (
            isMergeShelved(next, bead_id) ||
            !enqueueMember(next, bead_id, entry.external === true)
          ) {
            continue;
          }
          // A human clicking [머지] on an auto-excluded row IS the retry the
          // exclusion must not block (UI-yk55 §3.2): the record is dropped even
          // when the row turns out to be queued already, so the driver's entry
          // filter cannot drop the item the click just asked for.
          if (next.auto_merge_skips[bead_id]) {
            delete next.auto_merge_skips[bead_id];
            cleared += 1;
          }
          if (next.merge_queue.some((e) => e.bead_id === bead_id)) {
            continue;
          }
          insertRunnableMergeEntry(next, {
            bead_id,
            resolution_rounds: 0,
            rebase_rounds: 0,
            resolution: null
          });
          added += 1;
        }
        return added > 0 || cleared > 0;
      });
    },

    /**
     * Queue a manual [머지] click as a durable per-item continuation authority
     * (UI-58w8 §1). Unlike {@link enqueueMerge}, the caller must have read the
     * authoritative PR head and target base FIRST: a row whose identity could
     * not be read makes no queue effect at all, because an authority granted on
     * a guess is exactly the stale-evidence merge the journal exists to block.
     *
     * Authority lifecycle per row:
     * - new entry → fresh `authority` (source `manual`), empty review journal
     * - duplicate click on a current manual authority → reuse, no new id and
     *   no budget reset
     * - re-click after a FAILED `review_session`, an automatic enrolment, or a
     *   legacy authority-less entry → the current slot is atomically replaced
     *   with a NEW authority bound to the freshly observed head/base; every
     *   late result of the old attempt then fails its `authority_id` CAS and is
     *   a no-op.
     *
     * `via` is provenance, not a new authority kind (UI-jaua §5.4): a lane's
     * armed member registers through this same mutation with the same
     * `manual` source, so every consumer of {@link MergeAuthority.source} —
     * and `manualContinuation()` above all — behaves identically whether the
     * authority came from a click or from `▶ 진행`.
     *
     * `review_session` is the `[리뷰 후 머지]` click (UI-d7fy §5.2). It rides
     * the SAME CAS mutation as the authority it belongs to, because the two
     * facts are one decision: an authority granted without its attempt would
     * leave a held row nobody is reviewing, and an attempt registered without
     * its authority would review a head the queue never promised to merge. A
     * failed write therefore dispatches nothing at all — the caller launches
     * only after `review_session_registered` comes back true.
     *
     * An in-flight `review_session` on ANY clicked bead makes the whole call a
     * complete no-op, judged BEFORE the mutation (2026-08-28
     * auto-review-dispatch spec §3.3). Judging it after the authority write —
     * as this op used to — let a click that arrived just after an automatic
     * dispatch replace the authority the running attempt is bound to, leaving
     * an `active` claim and an attempt that can never settle. The UI's button
     * lock is a convenience above this; the server no-op is the canonical rule.
     *
     * @param {string} workspace
     * @param {{ expected_revision: number, entries: Array<{ bead_id: string, head_sha?: string|null, target_base?: string|null, external?: boolean, via?: 'lane', clicked_at?: number }>, review_session?: { attempt_id: string, session_source?: string|null }|null }} input
     * @returns {QueueOpResult & { review_session_registered?: boolean }}
     */
    enqueueMergeManual(workspace, input) {
      const { expected_revision, entries } = input;
      const loaded = ensureLoaded(workspace);
      const requested = Array.isArray(entries) ? entries : [];
      /** @type {Set<string>} */
      const requested_ids = new Set(
        requested
          .map((entry) => (entry ? entry.bead_id : null))
          .filter(
            /** @returns {bead_id is string} */
            (bead_id) => typeof bead_id === 'string' && bead_id.length > 0
          )
      );
      /** @type {Set<string>} */
      const guarded = new Set(
        [...requested_ids].filter(
          (bead_id) =>
            hasInFlightReviewSession(loaded, bead_id) ||
            Object.values(loaded.verify_repairs).some(
              (repair) => repair.bead_id === bead_id && repair.reservation
            )
        )
      );
      // The guard is per BEAD, so a lane enrolment carrying one guarded bead
      // still enrols the rest; only when every requested bead is guarded — the
      // single-entry click the spec describes — is the whole call the `ok:true`
      // no-op, which is the shape `review-session.js` reads to mean "the click
      // was accepted and dispatched nothing".
      if (guarded.size > 0 && guarded.size === requested_ids.size) {
        return {
          ok: true,
          conflict: false,
          queue: exportQueue(workspace, loaded),
          review_session_registered: false,
          reason: 'review_session_in_flight'
        };
      }
      const open_entries =
        guarded.size === 0
          ? requested
          : requested.filter(
              (entry) =>
                !(
                  typeof entry?.bead_id === 'string' &&
                  guarded.has(entry.bead_id)
                )
            );
      /**
       * Whether this Bead's most recent `[리뷰 후 머지]` session FAILED — the
       * one case in which an existing MANUAL authority is not reusable
       * (UI-d7fy §5.4). A failed completion leaves the authority bound to the
       * head that was CLICKED, so reusing it would send the next review at a
       * head that may since have moved: the stale binding §5.4's rebind exists
       * to prevent. A Bead with no review session at all is unaffected, which
       * keeps the plain `[머지]` re-click reusing its authority exactly as
       * before.
       *
       * An unsettled session is the most recent by definition and is not a
       * failure, so it reuses; among settled ones the latest timestamp wins.
       *
       * @param {Queue} next
       * @param {string} bead_id
       * @returns {boolean}
       */
      function lastReviewSessionFailed(next, bead_id) {
        /** @type {string|null} */
        let latest_status = null;
        let latest_at = -1;
        for (const attempt of Object.values(next.attempts)) {
          if (
            attempt.kind !== 'review_session' ||
            attempt.bead_id !== bead_id
          ) {
            continue;
          }
          if (!TERMINAL_ATTEMPT_STATUSES.has(String(attempt.status))) {
            return false;
          }
          const at = Math.max(
            typeof attempt.finished_at === 'number' ? attempt.finished_at : 0,
            typeof attempt.started_at === 'number' ? attempt.started_at : 0
          );
          if (at >= latest_at) {
            latest_at = at;
            latest_status = String(attempt.status);
          }
        }
        return latest_status === 'failed';
      }
      const review_session =
        isRecord(input.review_session) &&
        typeof input.review_session.attempt_id === 'string' &&
        input.review_session.attempt_id.length > 0
          ? input.review_session
          : null;
      /** @type {string|null} */
      let reason = null;
      let review_session_registered = false;
      /** @type {Map<string, { authority_id: string, head_sha: string }>} */
      const granted = new Map();
      /**
       * Register the click's `review_session` attempt inside the SAME mutation.
       *
       * Refuses — without failing the authority write — when the Bead already
       * has an unsettled review session (§5.2 per-Bead in-flight guard: the
       * second click reuses the authority and dispatches nothing), when the
       * attempt id is already taken, or when this click granted no authority to
       * bind to.
       *
       * @param {Queue} next
       * @param {{ attempt_id: string, session_source?: string|null }} click
       * @param {Map<string, { authority_id: string, head_sha: string }>} authorities
       * @returns {boolean}
       */
      function registerReviewSessionAttempt(next, click, authorities) {
        if (authorities.size !== 1) {
          reason = 'review_session_authority_ambiguous';
          return false;
        }
        const [bead_id, authority] = [...authorities.entries()][0];
        if (Object.hasOwn(next.attempts, click.attempt_id)) {
          reason = 'review_session_attempt_exists';
          return false;
        }
        for (const attempt of Object.values(next.attempts)) {
          if (
            attempt.kind === 'review_session' &&
            attempt.bead_id === bead_id &&
            !TERMINAL_ATTEMPT_STATUSES.has(String(attempt.status))
          ) {
            reason = 'review_session_in_flight';
            return false;
          }
        }
        next.attempts[click.attempt_id] = makeAttempt({
          attempt_id: click.attempt_id,
          bead_id,
          kind: 'review_session',
          origin: 'click',
          status: 'pending',
          authority_id: authority.authority_id,
          head_sha: authority.head_sha,
          // How the click resolved §5.2's session selection, recorded on the
          // EXISTING continuation field rather than a new one: `session` is the
          // resumed `claude:` entry, `fresh` the substitute. `session_id` stays
          // null until the launched runner announces its own.
          continuation_mode:
            click.session_source === 'resume' ? 'session' : 'fresh'
        });
        // The click spends this head's ONE review lineage exactly as an
        // automatic dispatch does (2026-08-28 auto-review-dispatch spec §3.3):
        // "once per head" belongs to the lineage, not to the trigger, so the
        // queue must not follow a click session that just failed at head X
        // with a machine dispatch at the same X.
        const entry = next.merge_queue.find((item) => item.bead_id === bead_id);
        if (entry) {
          entry.review_dispatch = {
            head_sha: authority.head_sha,
            attempt_id: click.attempt_id,
            state: 'active',
            at: now()
          };
        }
        review_session_registered = true;
        return true;
      }
      const result = applyMutation(workspace, expected_revision, (next) => {
        if (open_entries.length === 0) {
          return false;
        }
        let changed = 0;
        for (const entry of open_entries) {
          const bead_id = entry && entry.bead_id;
          if (typeof bead_id !== 'string' || bead_id.length === 0) {
            continue;
          }
          // A shelved row takes no authority and no place in line (UI-sd12
          // §3.3); the reply says why so a stale tab's click is not silent.
          if (isMergeShelved(next, bead_id)) {
            reason = 'shelved';
            continue;
          }
          const head_sha =
            typeof entry.head_sha === 'string' && SHA40_RE.test(entry.head_sha)
              ? entry.head_sha.toLowerCase()
              : null;
          const target_base =
            typeof entry.target_base === 'string' &&
            entry.target_base.length > 0
              ? entry.target_base
              : null;
          if (!head_sha || !target_base) {
            continue;
          }
          if (
            next.merge_queue.some(
              (item) => item.bead_id === bead_id && item.authority?.direct
            )
          ) {
            reason = 'direct_merge_pending';
            continue;
          }
          const via = entry.via === 'lane' ? entry.via : null;
          const clicked_at =
            typeof entry.clicked_at === 'number' &&
            Number.isFinite(entry.clicked_at)
              ? entry.clicked_at
              : null;
          if (!enqueueMember(next, bead_id, entry.external === true)) {
            const lane_occupied =
              next.queue.some((item) => item.bead_id === bead_id) ||
              next.serial_lanes.some((lane) =>
                lane.entries.some((item) => item.bead_id === bead_id)
              ) ||
              next.done.some((item) => item.bead_id === bead_id);
            if (lane_occupied) {
              reason = 'lane_occupied';
            }
            continue;
          }
          const intent = next.completion_intents[bead_id];
          if (intent?.followup_wait?.recheck) {
            delete intent.followup_wait;
          }
          if (
            intent?.phase === 'paused' &&
            next.direct_merges?.[bead_id]?.head_sha === head_sha
          ) {
            intent.phase = 'gating';
          }
          if (
            intent?.phase === 'needs_human' &&
            intent.terminal_reason !== null
          ) {
            intent.resumed_terminal = {
              ...intent.terminal_reason,
              resumed_at: now()
            };
            intent.phase =
              intent.subject.merged_sha === null ? 'gating' : 'cleaning';
            intent.terminal_reason = null;
            changed += 1;
          } else if (
            intent &&
            COMPLETION_AUTO_RESOLUTION_PHASES.has(intent.phase)
          ) {
            // Manual authority outranks automation (UI-hk74 §4): the click ends
            // the wait wherever it stands and hands the saga back to the gate.
            // A red-base wait's record goes with it; its spent (PR, head) pair
            // stays, so the gate's verdict for that head holds (UI-ty6k §4.2).
            if (intent.phase === 'waiting_followup') {
              delete intent.followup_wait;
            }
            intent.auto_resolution = null;
            intent.paused_resolution = null;
            intent.phase =
              intent.subject.merged_sha === null ? 'gating' : 'cleaning';
            changed += 1;
          }
          if (next.auto_merge_skips[bead_id]) {
            delete next.auto_merge_skips[bead_id];
            changed += 1;
          }
          const existing = next.merge_queue.find((e) => e.bead_id === bead_id);
          if (existing) {
            // Only a duplicate click on the SAME MANUAL authority reuses it,
            // and only while this Bead's last review session did not FAIL. An
            // automatic enrolment is not the user's click — the click promotes
            // it to a fresh manual authority, exactly like a legacy slot
            // (UI-58w8 §1) — and a failed review session leaves the authority
            // pinned to the clicked head, so the re-click mints a fresh one
            // bound to the head just observed (UI-d7fy §5.4).
            if (
              existing.authority &&
              existing.authority.source === 'manual' &&
              !lastReviewSessionFailed(next, bead_id)
            ) {
              // A re-click that ended an automatic resolution wait above is a new
              // request on the same authority: a verify that failed since the
              // first click is one the person has now seen, so the click time
              // moves and it runs once more (UI-6i6ws). A duplicate click that
              // changes nothing else stays the no-op it was, unless a verify of
              // this head waits for exactly this click: without it a row that no
              // completion intent drives could not submit the check again.
              const held = Object.values(next.repo_operations).some(
                (operation) =>
                  heldForSeat(operation) &&
                  !operation.superseded_by &&
                  operation.verify_stage === 'pre_merge' &&
                  operation.verify_head_sha === head_sha.toLowerCase() &&
                  operation.subjects.some(
                    (subject) => subject.bead_id === bead_id
                  )
              );
              if (clicked_at !== null && (changed > 0 || held)) {
                existing.authority.clicked_at = clicked_at;
                changed += 1;
              }
              granted.set(bead_id, {
                authority_id: existing.authority.id,
                head_sha
              });
              continue;
            }
            existing.authority = {
              id: randomUUID(),
              source: 'manual',
              granted_at: now(),
              requested_head_sha: head_sha,
              target_base,
              ...(via === null ? {} : { via }),
              ...(clicked_at === null ? {} : { clicked_at })
            };
            granted.set(bead_id, {
              authority_id: existing.authority.id,
              head_sha
            });
            // A fresh authority is a fresh judgment: whatever the gate was
            // holding the old one on is re-decided from this head (UI-d7fy
            // §3.3), and a stale reason must not outlive the authority it was
            // taken against. A GitHub hold (UI-aui8 §3.3) is not a verdict on
            // the authority: only the queue's next decided turn ends it.
            if (!isGithubHold(existing.hold)) {
              delete existing.hold;
            }
            changed += 1;
            continue;
          }
          const authority_id = randomUUID();
          insertRunnableMergeEntry(next, {
            bead_id,
            resolution_rounds: 0,
            rebase_rounds: 0,
            resolution: null,
            authority: {
              id: authority_id,
              source: 'manual',
              granted_at: now(),
              requested_head_sha: head_sha,
              target_base,
              ...(via === null ? {} : { via }),
              ...(clicked_at === null ? {} : { clicked_at })
            }
          });
          granted.set(bead_id, { authority_id, head_sha });
          changed += 1;
        }
        // A shelved `[리뷰 후 머지]` click granted nothing to bind to; skipping
        // the registration keeps `shelved` as the reply's reason.
        if (review_session !== null && reason !== 'shelved') {
          changed += registerReviewSessionAttempt(next, review_session, granted)
            ? 1
            : 0;
        }
        return changed > 0;
      });
      if (!result.ok) {
        review_session_registered = false;
      }
      const decorated =
        reason === null || result.ok ? result : { ...result, reason };
      return review_session === null
        ? decorated
        : { ...decorated, review_session_registered };
    },

    /**
     * The `[리뷰 후 머지]` session's completion verdict (UI-d7fy §5.4), as ONE
     * write.
     *
     * The BINDING is checked first and fails the whole write: an attempt that
     * was cancelled (§5.6) or an authority that was reissued under it means
     * this session no longer speaks for anything, and a late result must write
     * nothing at all — not even its own failure.
     *
     * `current` rebinds the authority to the FINAL observed head, carrying over
     * everything the manual click grants at that head (the `receipt_unbacked`
     * waiver above all): a REVISE fix push moves the head, and an authority
     * left on the click head would lose the waiver and hold the row forever.
     * Anything else terminalizes the attempt and refreshes the hold so the
     * button comes back with the reason beside it.
     *
     * `from: 'launch'` is the ONE case that may write over an already-terminal
     * attempt: a spawn abort records its own cause deep inside the launcher, and
     * without the relabel the click's canonical `launch_failed` state — the one
     * the row's button and reason text are defined against — would never be
     * reached. The authority binding above still guards it, so a cancelled
     * attempt (whose entry is gone) stays untouchable.
     *
     * The `review_dispatch` claim moves in this same write (2026-08-28
     * auto-review-dispatch spec §5): `current` deletes it (the lineage closed
     * on a receipt at the final head), and a `failed` settlement of the claim's
     * OWN attempt exhausts it at the head {@link exhaustedClaimHeadSha} picks.
     * A settlement of any other attempt leaves the claim alone.
     *
     * @param {string} workspace
     * @param {{ attempt_id: string, outcome: 'current'|'failed', final_head_sha?: string|null, head_moved_by_session?: boolean|null, cause?: string|null, hold_reason?: string|null, from?: 'launch'|'completion', at?: number }} input
     * @returns {QueueOpResult & { reason?: string }}
     */
    settleReviewSession(workspace, input) {
      /** @type {string|null} */
      let reason = null;
      const result = applyUnconditional(workspace, (next) => {
        const attempt = next.attempts[input.attempt_id];
        const relabelable =
          input.from === 'launch' &&
          input.outcome === 'failed' &&
          attempt?.status === 'failed' &&
          attempt.cause !== 'cancelled';
        if (
          !attempt ||
          attempt.kind !== 'review_session' ||
          (!relabelable &&
            TERMINAL_ATTEMPT_STATUSES.has(String(attempt.status)))
        ) {
          reason = 'binding_gone';
          return false;
        }
        const entry = next.merge_queue.find(
          (item) => item.bead_id === attempt.bead_id
        );
        if (
          (entry?.authority?.direct &&
            entry.authority.id !== attempt.authority_id) ||
          sharedAcceptanceBound(next, attempt)
        ) {
          attempt.control = null;
          attempt.finished_at = now();
          attempt.status = input.outcome === 'current' ? 'done' : 'failed';
          attempt.cause = input.cause || null;
          return true;
        }
        if (
          !entry ||
          !entry.authority ||
          entry.authority.id !== attempt.authority_id
        ) {
          reason = 'binding_gone';
          return false;
        }
        const at =
          typeof input.at === 'number' && Number.isFinite(input.at)
            ? input.at
            : now();
        attempt.control = null;
        attempt.finished_at = at;
        if (attempt.shared_review_key) {
          // Only a fresh gate read can clear the hold or change the requested head.
          attempt.status = input.outcome === 'current' ? 'done' : 'failed';
          attempt.cause = input.cause || null;
          return true;
        }
        // A GitHub hold (UI-aui8 §3.3) is the merge queue's own record of a
        // GitHub failure, not a review verdict: a review session settling
        // never clears or rewrites it.
        const github_hold = isGithubHold(entry.hold);
        if (input.outcome === 'current') {
          attempt.status = 'done';
          attempt.cause = null;
          if (isSha(input.final_head_sha)) {
            entry.authority.requested_head_sha = String(
              input.final_head_sha
            ).toLowerCase();
          }
          if (!github_hold) {
            delete entry.hold;
          }
          delete entry.review_dispatch;
          return true;
        }
        attempt.status = 'failed';
        attempt.cause =
          typeof input.cause === 'string' && input.cause.length > 0
            ? input.cause
            : 'receipt_not_current';
        if (!github_hold) {
          const prior = entry.hold ?? null;
          // A caller with no verdict of its own (a session that died before it
          // could be judged) leaves the hold exactly as the gate last stated
          // it; only a fresh judgment replaces the reason.
          const hold_reason =
            typeof input.hold_reason === 'string' &&
            input.hold_reason.length > 0
              ? input.hold_reason
              : (prior?.reason ?? 'review_receipt_missing');
          const head_sha = isSha(input.final_head_sha)
            ? String(input.final_head_sha).toLowerCase()
            : (entry.authority.requested_head_sha ?? '');
          entry.hold = {
            reason: hold_reason,
            head_sha,
            since: prior && prior.reason === hold_reason ? prior.since : at
          };
        }
        const claim = entry.review_dispatch ?? null;
        if (claim && claim.attempt_id === input.attempt_id) {
          entry.review_dispatch = {
            head_sha: exhaustedClaimHeadSha(claim.head_sha, input),
            attempt_id: claim.attempt_id,
            state: 'exhausted',
            at
          };
        }
        return true;
      });
      return reason === null ? result : { ...result, reason };
    },

    /**
     * Correct a claim the records disagree about (2026-08-28
     * auto-review-dispatch spec §4 4번): `active` on a head with no
     * `review_session` attempt left to end it — what a restart recovery that
     * never landed leaves behind. The claim moves to `exhausted` KEEPING its
     * head, so the row reads as "this head spent its lineage" and the button
     * stays its only exit. Anything else is left alone and writes nothing.
     *
     * @param {string} workspace
     * @param {{ bead_id: string, head_sha: string }} input
     * @returns {QueueOpResult}
     */
    expireReviewDispatchClaim(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        const entry = next.merge_queue.find(
          (item) => item.bead_id === input.bead_id
        );
        const claim = entry?.review_dispatch ?? null;
        if (
          !entry ||
          !claim ||
          claim.state !== 'active' ||
          claim.head_sha !== input.head_sha
        ) {
          return false;
        }
        entry.review_dispatch = { ...claim, state: 'exhausted', at: now() };
        return true;
      });
    },

    /**
     * Register ONE automatic review lineage on a held row and claim its head,
     * in a single write (2026-08-28 auto-review-dispatch spec §4.1).
     *
     * The op never grants authority and never changes its source: the automatic
     * dispatch rides the authority the row ALREADY has, and only a click mints
     * a manual one. `expected` is the fact the §4 judgment was taken on, and
     * all four members are re-checked HERE because the judgment reads bead
     * metadata (a `bd` call) between deciding and writing: a click or a
     * re-observation in that window would otherwise bind an old head to a new
     * authority. A rejected claim writes nothing at all, and the next `kick()`
     * simply judges the row again.
     *
     * @param {string} workspace
     * @param {{ bead_id: string, attempt_id: string, session_source?: string|null, shared_review_key?:string, expected: { authority_id: string, authority_source: 'manual'|'automatic', hold_reason: string, head_sha: string } }} input
     * @returns {QueueOpResult & { reason?: string }}
     */
    claimAutoReviewDispatch(workspace, input) {
      /** @type {string|null} */
      let reason = null;
      const result = applyUnconditional(workspace, (next) => {
        const bead_id = input.bead_id;
        const attempt_id = input.attempt_id;
        const expected = isRecord(input.expected) ? input.expected : null;
        const head_sha =
          expected && isSha(expected.head_sha)
            ? String(expected.head_sha).toLowerCase()
            : null;
        if (
          typeof bead_id !== 'string' ||
          bead_id.length === 0 ||
          typeof attempt_id !== 'string' ||
          attempt_id.length === 0 ||
          !expected ||
          head_sha === null
        ) {
          reason = 'claim_input_invalid';
          return false;
        }
        const entry = next.merge_queue.find((item) => item.bead_id === bead_id);
        if (!entry) {
          reason = 'claim_input_stale';
          return false;
        }
        if (!entry.authority || entry.authority.direct) {
          reason = 'authority_missing';
          return false;
        }
        const intent = next.completion_intents[bead_id];
        if (
          intent &&
          (!completionReviewWaitReason(intent) ||
            (entry.authority.source === 'automatic' &&
              next.auto_merge !== true))
        ) {
          reason = 'claim_input_stale';
          return false;
        }
        if (
          entry.authority.id !== expected.authority_id ||
          entry.authority.source !== expected.authority_source ||
          (entry.hold?.reason ?? null) !== expected.hold_reason ||
          (entry.hold?.head_sha ?? null) !== head_sha
        ) {
          reason = 'claim_input_stale';
          return false;
        }
        if (Object.hasOwn(next.attempts, attempt_id)) {
          reason = 'review_session_attempt_exists';
          return false;
        }
        if (hasInFlightReviewSession(next, bead_id)) {
          reason = 'review_session_in_flight';
          return false;
        }
        if (expected.hold_reason === 'shared_spec_changed') {
          if (
            !input.shared_review_key ||
            !/^[a-f0-9]{64}$/u.test(input.shared_review_key) ||
            humanWaitBlocked(workspace, bead_id) ||
            Object.values(next.attempts).some(
              (attempt) =>
                attempt.bead_id === bead_id &&
                (attempt.status === 'running' ||
                  (attempt.authority_id === expected.authority_id &&
                    attempt.head_sha === head_sha &&
                    attempt.shared_review_key === input.shared_review_key &&
                    !attempt.cause?.startsWith('launch_failed:provider_gate')))
            )
          ) {
            reason = 'review_dispatch_claimed';
            return false;
          }
          next.attempts[attempt_id] = makeAttempt({
            attempt_id,
            bead_id,
            kind: 'review_session',
            origin: 'auto',
            status: 'pending',
            authority_id: entry.authority.id,
            head_sha,
            shared_review_key: input.shared_review_key,
            continuation_mode:
              input.session_source === 'resume' ? 'session' : 'fresh'
          });
          return true;
        }
        const claim = entry.review_dispatch ?? null;
        // A claim already covers this head when it names it, and a
        // `head_sha: null` claim covers EVERY head (§5.2 fail-closed): the
        // button is the only exit from both.
        if (claim && (claim.head_sha === null || claim.head_sha === head_sha)) {
          reason = 'review_dispatch_claimed';
          return false;
        }
        const at = now();
        next.attempts[attempt_id] = makeAttempt({
          attempt_id,
          bead_id,
          kind: 'review_session',
          origin: 'auto',
          status: 'pending',
          authority_id: entry.authority.id,
          head_sha,
          continuation_mode:
            input.session_source === 'resume' ? 'session' : 'fresh'
        });
        entry.review_dispatch = {
          head_sha,
          attempt_id,
          state: 'active',
          at
        };
        return true;
      });
      return reason === null ? result : { ...result, reason };
    },

    /**
     * Record or refresh one merge-gate hold, or release it (UI-d7fy §3.3).
     *
     * A hold is not a failure and not a dequeue: the item keeps its slot and
     * its authority, and every `kick()` re-runs the gate on it. `since` belongs
     * to the REASON, not to the item — a refresh reporting the same reason
     * keeps the moment that reason started, so the card can say how long this
     * particular hold has stood.
     *
     * `auto_review_wait` is OMITTED by every caller that has no verdict on it
     * (the gate's own hold write above all), and an omitted value PRESERVES
     * what is stored; only an explicitly passed value that DIFFERS is written
     * (2026-08-28 auto-review-dispatch spec §3.1). That is load-bearing, not
     * tidiness: the fence re-judges the same held row on every `kick()`, and a
     * write on every repeat would bump the revision, emit `queue-changed`, and
     * drive the drain that re-judges it — forever.
     *
     * A GitHub hold (UI-aui8 §3.3, §3.6) also carries its last `failure_class`
     * and `wait_point`, both taken exactly as passed, and the `notified_at`
     * marker (§3.8). `notified_at` follows the `auto_review_wait` rule — an
     * omitted value preserves the stored one — but only while the reason is
     * unchanged: a new reason is a new hold, and a new hold has not notified.
     * The lost `base_update` (§3.2) follows the same rule as `notified_at`,
     * and `null` clears it.
     * `since` may be passed for a hold whose start predates this write (the
     * post-merge confirm wait, §3.5); a refresh of the same reason still keeps
     * the stored `since`.
     *
     * @param {string} workspace
     * @param {{ bead_id: string, hold: { reason: string, head_sha: string|null, auto_review_wait?: 'slot'|null, failure_class?: string|null, wait_point?: string|null, notified_at?: number|null, since?: number|null, base_update?: LostBaseUpdate|null }|null, at: number }} input
     * @returns {QueueOpResult}
     */
    setMergeHold(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        const entry = next.merge_queue.find(
          (item) => item.bead_id === input.bead_id
        );
        if (!entry) {
          return false;
        }
        const prior = entry.hold ?? null;
        if (input.hold === null) {
          if (!prior) {
            return false;
          }
          delete entry.hold;
          return true;
        }
        const reason = input.hold.reason;
        const head_sha =
          typeof input.hold.head_sha === 'string'
            ? input.hold.head_sha.toLowerCase()
            : '';
        if (typeof reason !== 'string' || reason.length === 0) {
          return false;
        }
        const same_reason = !!prior && prior.reason === reason;
        const prior_wait = prior?.auto_review_wait ?? null;
        const auto_review_wait =
          input.hold.auto_review_wait === undefined
            ? prior_wait
            : input.hold.auto_review_wait === 'slot'
              ? 'slot'
              : null;
        const failure_class = GITHUB_FAILURE_CLASSES.has(
          String(input.hold.failure_class)
        )
          ? String(input.hold.failure_class)
          : null;
        const wait_point = GITHUB_WAIT_POINTS.has(String(input.hold.wait_point))
          ? String(input.hold.wait_point)
          : null;
        const prior_notified = same_reason
          ? (prior?.notified_at ?? null)
          : null;
        const notified_at =
          input.hold.notified_at === undefined
            ? prior_notified
            : typeof input.hold.notified_at === 'number' &&
                Number.isFinite(input.hold.notified_at)
              ? input.hold.notified_at
              : null;
        const prior_update = same_reason ? (prior?.base_update ?? null) : null;
        const base_update =
          input.hold.base_update === undefined
            ? prior_update
            : normalizeLostBaseUpdate(input.hold.base_update);
        if (
          prior &&
          same_reason &&
          prior.head_sha === head_sha &&
          prior_wait === auto_review_wait &&
          (prior.failure_class ?? null) === failure_class &&
          (prior.wait_point ?? null) === wait_point &&
          (prior.notified_at ?? null) === notified_at &&
          JSON.stringify(prior_update) === JSON.stringify(base_update)
        ) {
          return false;
        }
        const at =
          typeof input.at === 'number' && Number.isFinite(input.at)
            ? input.at
            : now();
        const fresh_since =
          typeof input.hold.since === 'number' &&
          Number.isFinite(input.hold.since)
            ? input.hold.since
            : at;
        entry.hold = {
          reason,
          head_sha,
          since: prior && same_reason ? prior.since : fresh_since,
          ...(auto_review_wait === null ? {} : { auto_review_wait }),
          ...(failure_class === null ? {} : { failure_class }),
          ...(wait_point === null ? {} : { wait_point }),
          ...(notified_at === null ? {} : { notified_at }),
          ...(base_update === null ? {} : { base_update })
        };
        return true;
      });
    },

    /**
     * Persist a cross-runner decision before the background driver releases its
     * queue turn. The token is rebound to this write's resulting revision.
     *
     * @param {string} workspace
     * @param {{ bead_id: string, subject_bead_id: string, mismatch: Record<string, unknown> }} input
     * @returns {QueueOpResult}
     */
    requireMergeContinuation(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        const entry = next.merge_queue.find(
          (item) => item.bead_id === input.bead_id
        );
        if (
          !entry ||
          typeof input.subject_bead_id !== 'string' ||
          input.subject_bead_id.length === 0 ||
          !isRecord(input.mismatch) ||
          input.mismatch.continuation_required !== true ||
          !isRecord(input.mismatch.decision_token)
        ) {
          return false;
        }
        const mismatch = clone(input.mismatch);
        const decision_token = /** @type {Record<string, unknown>} */ (
          mismatch.decision_token
        );
        decision_token.observed_queue_revision = next.revision + 1;
        entry.continuation_action = {
          subject_bead_id: input.subject_bead_id,
          mismatch,
          continuation: null,
          decision_token: null
        };
        return true;
      });
    },

    /**
     * CAS-bind the user's decision to the exact durable mismatch descriptor.
     *
     * @param {string} workspace
     * @param {{ expected_revision: number, bead_id: string, continuation: 'prior_session'|'fresh_current', decision_token: Record<string, unknown> }} input
     * @returns {QueueOpResult}
     */
    decideMergeContinuation(workspace, input) {
      return applyMutation(workspace, input.expected_revision, (next) => {
        const entry = next.merge_queue.find(
          (item) => item.bead_id === input.bead_id
        );
        const action = entry?.continuation_action;
        if (
          !entry ||
          !action ||
          (input.continuation !== 'prior_session' &&
            input.continuation !== 'fresh_current') ||
          !sameDecisionToken(
            input.decision_token,
            action.mismatch.decision_token
          )
        ) {
          return false;
        }
        const decision_token = clone(input.decision_token);
        decision_token.observed_queue_revision = next.revision + 1;
        action.continuation = input.continuation;
        action.decision_token = decision_token;
        return true;
      });
    },

    /**
     * Clear only the decision consumed by a successful resolver dispatch.
     *
     * @param {string} workspace
     * @param {{ bead_id: string, subject_bead_id: string }} input
     * @returns {QueueOpResult}
     */
    clearMergeContinuation(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        const entry = next.merge_queue.find(
          (item) => item.bead_id === input.bead_id
        );
        if (
          !entry?.continuation_action ||
          entry.continuation_action.subject_bead_id !== input.subject_bead_id
        ) {
          return false;
        }
        entry.continuation_action = null;
        return true;
      });
    },

    /**
     * Atomically create one root completion intent and place that public root
     * identity in the sequential merge queue. The subject is the root PR and
     * stays the root PR (UI-8w4t §2).
     *
     * @param {string} workspace
     * @param {{ expected_revision?: number|null, root_bead_id: string, source_attempt_id: string, target_base: string, subject: CompletionSubject, external?: boolean }} input
     * @returns {QueueOpResult}
     */
    enqueueCompletionIntent(workspace, input) {
      const {
        expected_revision,
        root_bead_id,
        source_attempt_id,
        target_base,
        subject,
        external
      } = input;
      /**
       * @param {Queue} next
       */
      const mutate = (next) => {
        if (
          typeof root_bead_id !== 'string' ||
          root_bead_id.length === 0 ||
          typeof target_base !== 'string' ||
          target_base.length === 0 ||
          Object.hasOwn(next.completion_intents, root_bead_id)
        ) {
          return false;
        }
        const normalized = normalizeCompletionIntent(root_bead_id, {
          target_base,
          phase: 'gating',
          subject,
          active_op: null,
          terminal_reason: null
        });
        if (normalized.phase === 'needs_human') {
          return false;
        }
        const source = completionSourceForAnchor(
          next,
          root_bead_id,
          source_attempt_id,
          target_base,
          normalized.subject
        );
        if (
          !source ||
          isMergeShelved(next, root_bead_id) ||
          !enqueueMember(next, root_bead_id, external === true)
        ) {
          return false;
        }
        source.completion_root_id = root_bead_id;
        source.completion_op_id = null;
        if (source.worker_decision) {
          normalized.worker_decision = source.worker_decision;
        }
        next.completion_intents[root_bead_id] = normalized;
        if (!next.merge_queue.some((entry) => entry.bead_id === root_bead_id)) {
          insertRunnableMergeEntry(next, {
            bead_id: root_bead_id,
            resolution_rounds: 0,
            rebase_rounds: 0,
            resolution: null
          });
        }
        return true;
      };
      return typeof expected_revision === 'number'
        ? applyMutation(workspace, expected_revision, mutate)
        : applyUnconditional(workspace, mutate);
    },

    /**
     * The repair-lane sagas this process's cold load withheld (UI-8w4t §2),
     * each naming the sessions its retirement still has to stop. Read-only:
     * nothing is written and no field is dropped until {@link retireRepairLane}
     * says the stop already happened.
     *
     * @param {string} workspace
     * @returns {RepairLaneRetirement[]}
     */
    pendingRepairLaneRetirements(workspace) {
      ensureLoaded(workspace);
      return clone(repair_lane_retirements.get(keyFor(workspace)) || []);
    },

    /**
     * The retired-lane attempts this process's cold load found still `running`
     * (UI-d7fy §3.8). Their records are ALREADY terminal in the loaded
     * snapshot — normalization owns that half — so this list answers one
     * question only: which processes does the caller still owe a stop? The
     * identifying fields (`pid`, `process_identity`) survive the migration, so
     * reading this after the terminalization loses nothing.
     *
     * @param {string} workspace
     * @returns {RetiredKindAttempt[]}
     */
    pendingRetiredKindAttempts(workspace) {
      ensureLoaded(workspace);
      return clone(retired_kind_attempts.get(keyFor(workspace)) || []);
    },

    /**
     * Persist the §3.8 migration and empty its pending list. The attempts are
     * terminal in memory the moment the file is read; this is what writes that
     * back to disk once, after the caller has stopped the processes.
     *
     * @param {string} workspace
     * @returns {QueueOpResult}
     */
    commitRetiredKindAttempts(workspace) {
      const key = keyFor(workspace);
      const result = applyUnconditional(workspace, () => {
        return (retired_kind_attempts.get(key) || []).length > 0;
      });
      if (result.ok) {
        retired_kind_attempts.set(key, []);
      }
      return result;
    },

    /**
     * Retire one withheld repair-lane saga. Steps 2-4 of the §2 order share
     * ONE persist — the attempts reach `failed`, the intent reaches
     * `needs_human` with `repair_lane_retired`, and the rewritten record
     * carries none of the lane's retired keys. Split across
     * writes, a crash in between would leave a saga whose session is terminal
     * but whose card still claims a repair is running.
     *
     * Step 1 (identify) already happened at load; step 2's PROCESS stop is the
     * caller's, because a pure store cannot kill a pid. Calling this before the
     * stop is what the ordering exists to forbid.
     *
     * The repair Beads the lane already created are deliberately untouched: a
     * human closes them (§2).
     *
     * @param {string} workspace
     * @param {{ root_bead_id: string, at: number }} input
     * @returns {QueueOpResult}
     */
    retireRepairLane(workspace, input) {
      const { root_bead_id, at } = input;
      const key = keyFor(workspace);
      /** @type {string|null} */
      let reason = null;
      const result = applyUnconditional(workspace, (next) => {
        const plan = (repair_lane_retirements.get(key) || []).find(
          (item) => item.root_bead_id === root_bead_id
        );
        if (!plan || typeof at !== 'number' || !Number.isFinite(at)) {
          reason = 'repair_lane_not_pending';
          return false;
        }
        for (const attempt_id of plan.attempt_ids) {
          const attempt = next.attempts[attempt_id];
          if (
            !attempt ||
            TERMINAL_ATTEMPT_STATUSES.has(String(attempt.status))
          ) {
            continue;
          }
          attempt.status = 'failed';
          attempt.cause = 'repair_lane_retired';
          attempt.control = null;
          attempt.finished_at = at;
        }
        next.completion_intents[root_bead_id] = {
          ...clone(plan.intent),
          terminal_reason: {
            reason: 'repair_lane_retired',
            stage: plan.phase,
            failure_key: plan.failure_key,
            evidence: null,
            log_path: plan.log_path,
            op_id: plan.op_id,
            comment_at: null,
            at
          }
        };
        return true;
      });
      if (result.ok) {
        repair_lane_retirements.set(
          key,
          (repair_lane_retirements.get(key) || []).filter(
            (item) => item.root_bead_id !== root_bead_id
          )
        );
      }
      return reason === null ? result : { ...result, reason };
    },

    /**
     * Prerecord an external effect (merge handoff or cleanup replay).
     *
     * @param {string} workspace
     * @param {{ root_bead_id: string, phase: CompletionPhase, op: CompletionOperation }} input
     * @returns {QueueOpResult}
     */
    prepareCompletionOp(workspace, input) {
      const { root_bead_id, phase, op } = input;
      return applyUnconditional(workspace, (next) => {
        const intent = next.completion_intents[root_bead_id];
        const normalized_op = normalizeCompletionOperation(op);
        if (
          !intent ||
          intent.active_op !== null ||
          intent.phase === 'paused' ||
          intent.phase === 'needs_human' ||
          intent.phase === 'completed' ||
          !COMPLETION_PHASES.includes(phase) ||
          phase === 'paused' ||
          phase === 'needs_human' ||
          phase === 'completed' ||
          !normalized_op ||
          normalized_op.status !== 'prepared' ||
          normalized_op.attempt_id !== null
        ) {
          return false;
        }
        if (!applyCompletionPhase(intent, phase)) {
          return false;
        }
        if (normalized_op.kind === 'retry_cleanup' && intent.worker_decision) {
          const failed = next.cleanup_failed[root_bead_id]?.verify_operation_id;
          if (failed) {
            const grant = intent.verification_progress?.find(
              (row) => row.operation_id === failed && row.stage === 'post_merge'
            );
            if (
              !grant ||
              grant.completion_op_id ||
              !next.auto_merge ||
              isMergeShelved(next, root_bead_id) ||
              hasActiveDiscardOperation(next, root_bead_id)
            ) {
              return false;
            }
            grant.completion_op_id = normalized_op.op_id;
          }
        }
        intent.active_op = normalized_op;
        return true;
      });
    },

    /**
     * Preserve the merge effect's pinned head across operation consumption.
     *
     * @param {string} workspace
     * @param {{ root_bead_id: string, head_sha: string }} input
     */
    recordCompletionMergeHead(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        const intent = next.completion_intents[input.root_bead_id];
        if (
          !intent ||
          intent.phase === 'completed' ||
          (intent.followup_wait?.recheck &&
            (input.head_sha !== intent.subject.head_sha ||
              followupBlocked(
                workspace,
                input.root_bead_id,
                intent.followup_wait.recheck.duplicate
              ) ||
              !followupRecheckPassed(
                next,
                input.root_bead_id,
                intent.followup_wait.recheck.operation_id,
                now()
              ))) ||
          !/^[0-9a-f]{40,64}$/i.test(input.head_sha)
        ) {
          return false;
        }
        intent.merge_head_sha = input.head_sha;
        return true;
      });
    },

    /**
     * Advance the currently journaled operation without replacing its identity.
     * Status is monotonic; clearing is legal only after logical consumption.
     *
     * @param {string} workspace
     * @param {{ root_bead_id: string, op_id: string, status: CompletionOperation['status'], next_phase?: CompletionPhase, subject?: CompletionSubject, clear?: boolean }} input
     * @returns {QueueOpResult}
     */
    advanceCompletionOp(workspace, input) {
      const { root_bead_id, op_id, status, next_phase, subject, clear } = input;
      return applyUnconditional(workspace, (next) => {
        const intent = next.completion_intents[root_bead_id];
        const active_op = intent?.active_op;
        const normalized_subject =
          subject === undefined
            ? null
            : normalizeCompletionSubject(subject, root_bead_id);
        const current_index = active_op
          ? COMPLETION_OP_STATUSES.indexOf(active_op.status)
          : -1;
        const next_index = COMPLETION_OP_STATUSES.indexOf(status);
        if (
          !intent ||
          !active_op ||
          active_op.op_id !== op_id ||
          next_index < current_index ||
          next_index < 0 ||
          (clear === true && status !== 'consumed') ||
          (next_phase !== undefined &&
            (!COMPLETION_PHASES.includes(next_phase) ||
              next_phase === 'needs_human' ||
              next_phase === 'completed')) ||
          (subject !== undefined && !normalized_subject)
        ) {
          return false;
        }
        if (clear === true) {
          // A consumed operation is the readback boundary of whatever the retry
          // re-ran, so the resolution record has nothing left to bound. Cleared
          // BEFORE the phase move, because a live record holds the phase.
          intent.auto_resolution = null;
        }
        if (
          next_phase !== undefined &&
          !applyCompletionPhase(intent, next_phase)
        ) {
          return false;
        }
        active_op.status = status;
        if (normalized_subject) {
          intent.subject = normalized_subject;
        }
        if (clear === true) {
          intent.active_op = null;
        }
        if (next_phase === 'paused') {
          next.merge_queue = next.merge_queue.filter(
            (entry) => entry.bead_id !== root_bead_id
          );
        }
        return true;
      });
    },

    /**
     * Refresh the merge subject after an operation has settled. The subject
     * normalizer pins it to the root Bead, so the refresh can only ever carry
     * new SHAs for the root PR — never an unrelated Bead.
     * Preserve the head-keyed handoff claim across base or URL changes so a
     * repeated verify failure cannot notify again for that head (spec §4.4).
     *
     * @param {string} workspace
     * @param {{ root_bead_id: string, phase: CompletionPhase, subject: CompletionSubject }} input
     * @returns {QueueOpResult}
     */
    setCompletionSubject(workspace, input) {
      const { root_bead_id, phase, subject } = input;
      return applyUnconditional(workspace, (next) => {
        const intent = next.completion_intents[root_bead_id];
        const normalized_subject = normalizeCompletionSubject(
          subject,
          root_bead_id
        );
        if (
          !intent ||
          intent.active_op !== null ||
          intent.phase === 'paused' ||
          intent.phase === 'needs_human' ||
          intent.phase === 'completed' ||
          !normalized_subject ||
          !COMPLETION_PHASES.includes(phase) ||
          phase === 'paused' ||
          phase === 'needs_human' ||
          phase === 'completed'
        ) {
          return false;
        }
        if (!applyCompletionPhase(intent, phase)) {
          return false;
        }
        intent.subject = normalized_subject;
        if (
          intent.hold === null ||
          intent.hold.head_sha !== normalized_subject.head_sha
        ) {
          intent.hold = null;
        }
        // The stale rule ends a red-base wait for a new head only (UI-ty6k
        // §4.2); `followup_waits` keeps the spent (PR, head) pairs.
        if (
          intent.followup_wait &&
          intent.followup_wait.head_sha !== normalized_subject.head_sha
        ) {
          delete intent.followup_wait;
        }
        if (
          intent.hold_return &&
          intent.hold_return.head_sha !== normalized_subject.head_sha
        ) {
          delete intent.hold_return;
        }
        return true;
      });
    },

    /**
     * Enter one non-terminal automatic resolution (UI-hk74 §4). The active
     * operation journal is deliberately UNTOUCHED: the failing effect's own
     * duplicate-prevention record is what a re-run must still answer to, and
     * `settleFailure` copies the parts a re-run needs into `resolution.op`.
     *
     * @param {string} workspace
     * @param {{ root_bead_id: string, resolution: CompletionAutoResolution }} input
     * @returns {QueueOpResult}
     */
    startCompletionAutoResolution(workspace, input) {
      const { root_bead_id, resolution } = input;
      return applyUnconditional(workspace, (next) => {
        const intent = next.completion_intents[root_bead_id];
        const normalized = normalizeCompletionAutoResolution(resolution);
        if (
          !intent ||
          !normalized ||
          intent.phase === 'needs_human' ||
          intent.phase === 'completed' ||
          intent.phase === 'paused'
        ) {
          return false;
        }
        intent.auto_resolution = normalized;
        intent.paused_resolution = null;
        return applyCompletionPhase(
          intent,
          COMPLETION_AUTO_RESOLUTION_PHASE[normalized.class]
        );
      });
    },

    /**
     * Record one resolution attempt's progress. Only the bounded per-attempt
     * fields move; class, origin, and return phase are fixed at entry.
     *
     * `supersede_op_id` retires the terminal-failed operation the record was
     * opened on, in the SAME revision that spends the retry (UI-hk74 §3 /
     * review F1). The two must be one write: spending the budget without
     * releasing the journal leaves a re-run that can never open its operation,
     * and releasing it without spending leaves a re-run that costs nothing.
     * Only that exact `op_id` is retired, so a live operation someone else
     * opened is never dropped by a stale retry.
     *
     * @param {string} workspace
     * @param {{ root_bead_id: string, patch: { attempts?: number, next_at?: number|null, last_error?: string|null }, supersede_op_id?: string|null }} input
     * @returns {QueueOpResult}
     */
    updateCompletionAutoResolution(workspace, input) {
      const { root_bead_id, patch, supersede_op_id } = input;
      return applyUnconditional(workspace, (next) => {
        const intent = next.completion_intents[root_bead_id];
        const current = intent?.auto_resolution;
        if (!intent || !current || !isRecord(patch)) {
          return false;
        }
        const merged = normalizeCompletionAutoResolution({
          ...current,
          ...patch
        });
        if (
          !merged ||
          COMPLETION_AUTO_RESOLUTION_PHASE[merged.class] !== intent.phase
        ) {
          return false;
        }
        if (typeof supersede_op_id === 'string' && supersede_op_id.length > 0) {
          if (intent.active_op?.op_id !== supersede_op_id) {
            return false;
          }
          intent.active_op = null;
        }
        intent.auto_resolution = merged;
        return true;
      });
    },

    /**
     * Close one resolution after its success condition read back, returning the
     * saga to the phase the original failure interrupted.
     *
     * @param {string} workspace
     * @param {{ root_bead_id: string, phase: CompletionPhase }} input
     * @returns {QueueOpResult}
     */
    clearCompletionAutoResolution(workspace, input) {
      const { root_bead_id, phase } = input;
      return applyUnconditional(workspace, (next) => {
        const intent = next.completion_intents[root_bead_id];
        if (
          !intent ||
          intent.auto_resolution === null ||
          !COMPLETION_RETURN_PHASES.has(phase)
        ) {
          return false;
        }
        intent.auto_resolution = null;
        intent.paused_resolution = null;
        return applyCompletionPhase(intent, phase);
      });
    },

    /**
     * Stop new completion work after auto-merge is disabled. An in-flight op
     * must settle first; the paused intent remains durable while its pending
     * queue position is released, matching the explicit OFF boundary.
     *
     * @param {string} workspace
     * @param {{ root_bead_id: string }} input
     * @returns {QueueOpResult}
     */
    pauseCompletionIntent(workspace, input) {
      const { root_bead_id } = input;
      return applyUnconditional(workspace, (next) => {
        const intent = next.completion_intents[root_bead_id];
        if (
          !intent ||
          intent.active_op !== null ||
          intent.phase === 'paused' ||
          intent.phase === 'needs_human' ||
          intent.phase === 'completed'
        ) {
          return false;
        }
        applyCompletionPhase(intent, 'paused');
        next.merge_queue = next.merge_queue.filter(
          (entry) => entry.bead_id !== root_bead_id
        );
        return true;
      });
    },

    /**
     * Release the queue position while preserving a per-head hold claim.
     *
     * @param {string} workspace
     * @param {{ root_bead_id: string, hold: CompletionHold, repair_attempt_id?: string, reverify_cancelled?: boolean }} input
     * @returns {QueueOpResult & { reverified?: boolean }}
     */
    holdCompletionIntent(workspace, input) {
      const { root_bead_id, hold } = input;
      let noticed = false;
      let reverified = false;
      const result = applyUnconditional(workspace, (next) => {
        const intent = next.completion_intents[root_bead_id];
        const normalized = normalizeCompletionHold(hold);
        const repair = intent?.subject.pr_url
          ? next.verify_repairs[intent.subject.pr_url]
          : null;
        if (
          !intent ||
          !normalized ||
          (repair?.reservation?.attempt_id ?? undefined) !==
            input.repair_attempt_id ||
          intent.active_op !== null ||
          (intent.phase !== 'gating' &&
            intent.phase !== 'holding' &&
            intent.phase !== 'retrying' &&
            intent.phase !== 'waiting_followup')
        ) {
          return false;
        }
        if (repair?.reservation) {
          repair.last_request = repair.reservation;
          repair.reservation = null;
        }
        intent.auto_resolution = null;
        if (!applyCompletionPhase(intent, 'holding')) {
          return false;
        }
        // A hold nobody was told about, one without a seat, counts as none.
        const first_hold =
          intent.hold?.head_sha !== normalized.head_sha ||
          intent.hold.comment_at === null;
        if (!first_hold && intent.hold) {
          normalized.comment_at = intent.hold.comment_at;
          normalized.verify_repair ??= intent.hold.verify_repair;
        }
        intent.hold = normalized;
        // A wait entered from a hold announces its return to the hold once per
        // (PR, head), apart from the hold entry itself (UI-nqbx §4.3).
        const wait = intent.followup_wait;
        const basis =
          reverifyAuthority(next, root_bead_id)?.reverify ??
          (wait?.stage === 'base_verifying' ? wait.reverify_pair : undefined);
        if (
          basis &&
          !wait?.recheck &&
          sameReverifyPair(
            { pr_url: intent.subject.pr_url, head_sha: normalized.head_sha },
            basis
          ) &&
          !intent.reverify_results?.some((item) =>
            sameReverifyRound(item, basis)
          )
        ) {
          intent.reverify_results = [
            ...(intent.reverify_results || []),
            {
              ...reverifyKey(basis),
              outcome: input.reverify_cancelled ? 'cancelled' : 'held',
              at: normalized.at
            }
          ];
          intent.hold_return = {
            pr_url: basis.pr_url,
            head_sha: basis.head_sha,
            requested_at: normalized.at
          };
          noticed = true;
          reverified = true;
        }
        const pr_url = intent.subject.pr_url;
        const notices = intent.hold_exit_notices || [];
        if (
          wait?.from_hold === true &&
          wait.head_sha === normalized.head_sha &&
          !notices.some(
            (item) =>
              item.pr_url === pr_url && item.head_sha === normalized.head_sha
          )
        ) {
          intent.hold_exit_notices = [
            ...notices,
            { pr_url, head_sha: wait.head_sha }
          ];
          intent.hold_return = {
            pr_url,
            head_sha: wait.head_sha,
            requested_at: normalized.at
          };
          noticed = true;
        } else if (
          first_hold &&
          normalized.head_sha &&
          !intent.hold_launches?.some(
            (item) =>
              item.pr_url === pr_url && item.head_sha === normalized.head_sha
          )
        ) {
          intent.hold_return = {
            pr_url,
            head_sha: normalized.head_sha,
            requested_at: normalized.at,
            entry: true
          };
        }
        // A hold is where a red-base wait ends (UI-ty6k §4.2).
        delete intent.followup_wait;
        next.merge_queue = next.merge_queue.filter(
          (entry) => entry.bead_id !== root_bead_id
        );
        return true;
      });
      return result.ok
        ? { ...result, noticed, ...(reverified ? { reverified } : {}) }
        : result;
    },

    /**
     * @param {string} workspace
     * @param {{ pr_url: string, bead_id: string, attempt_id: string, head_sha: string, head_ref: string, hold: CompletionHold, cap: number, repo?: string }} input
     */
    reserveVerifyRepair(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        const { pr_url, bead_id, attempt_id, head_sha, head_ref, cap } = input;
        const intent = next.completion_intents[bead_id];
        const repair = next.verify_repairs[pr_url] || {
          bead_id,
          count: 0,
          reservation: null
        };
        const hold = normalizeCompletionHold(input.hold);
        if (
          !next.auto_merge ||
          !intent ||
          !hold ||
          intent.active_op ||
          !['gating', 'holding', 'waiting_followup'].includes(intent.phase) ||
          intent.subject.pr_url !== pr_url ||
          intent.subject.head_sha !== head_sha ||
          intent.hold?.head_sha === head_sha ||
          hold.head_sha !== head_sha ||
          repair.bead_id !== bead_id ||
          next.auto_merge_skips[bead_id] ||
          hasActiveDiscardOperation(next, bead_id) ||
          repair.reservation ||
          repair.count >= cap ||
          isMergeShelved(next, bead_id)
        ) {
          return false;
        }
        next.verify_repairs[pr_url] = {
          bead_id,
          count: repair.count,
          reservation: {
            attempt_id,
            origin_attempt_id: attempt_id,
            head_sha,
            head_ref,
            hold,
            target_base: intent.target_base,
            repo: input.repo ?? null,
            launched: false
          }
        };
        delete intent.followup_wait;
        intent.auto_resolution = null;
        intent.phase = 'gating';
        next.merge_queue = next.merge_queue.filter(
          (row) => row.bead_id !== bead_id
        );
        return true;
      });
    },

    /**
     * @param {string} workspace
     * @param {{ pr_url: string, attempt: Parameters<typeof makeAttempt>[0] }} input
     */
    prepareVerifyRepairAttempt(workspace, { pr_url, attempt }) {
      return applyUnconditional(workspace, (next) => {
        const reserved = next.verify_repairs[pr_url]?.reservation;
        if (
          !next.auto_merge ||
          !reserved ||
          reserved.launched ||
          reserved.attempt_id !== attempt.attempt_id ||
          next.verify_repairs[pr_url].bead_id !== attempt.bead_id ||
          (reserved.repo && attempt.repo && reserved.repo !== attempt.repo) ||
          (reserved.target_base &&
            attempt.target_base &&
            reserved.target_base !== attempt.target_base) ||
          next.auto_merge_skips[attempt.bead_id] ||
          hasActiveDiscardOperation(next, attempt.bead_id) ||
          conflictConversationOwns(
            workspace,
            next,
            attempt.bead_id,
            attempt.bead_id,
            reserved.head_sha,
            pr_url
          ) ||
          isMergeShelved(next, attempt.bead_id)
        ) {
          return false;
        }
        reserved.repo ??= attempt.repo ?? null;
        reserved.target_base ??= attempt.target_base ?? null;
        next.attempts[attempt.attempt_id] = makeAttempt({
          ...attempt,
          pr_url,
          head_oid: reserved.head_sha,
          base_oid: reserved.hold.base_sha
        });
        return true;
      });
    },

    /**
     * @param {string} workspace
     * @param {{ pr_url: string, attempt_id: string, head_sha: string, base_ref: string, base_sha?: string, expected_revision?: number, closed?: boolean }} input
     */
    finishVerifyRepair(
      workspace,
      {
        pr_url,
        attempt_id,
        head_sha,
        base_ref,
        base_sha,
        expected_revision,
        closed
      }
    ) {
      return applyUnconditional(workspace, (next) => {
        const repair = next.verify_repairs[pr_url];
        const reserved = repair?.reservation;
        if (
          !reserved ||
          reserved.attempt_id !== attempt_id ||
          (expected_revision !== undefined &&
            next.revision !== expected_revision) ||
          !next.auto_merge ||
          next.auto_merge_skips[repair.bead_id] ||
          isMergeShelved(next, repair.bead_id) ||
          hasActiveDiscardOperation(next, repair.bead_id) ||
          conflictConversationOwns(
            workspace,
            next,
            repair.bead_id,
            repair.bead_id,
            reserved.head_sha,
            pr_url
          ) ||
          Object.values(next.attempts).some(
            (a) =>
              a.bead_id === repair.bead_id &&
              (a.status === 'running' ||
                hubWindowPending(a) ||
                (a.attempt_id === attempt_id && a.status === 'paused'))
          )
        ) {
          return false;
        }
        if (closed) {
          delete next.verify_repairs[pr_url];
          return true;
        }
        const intent = next.completion_intents[repair.bead_id];
        if (
          !intent ||
          intent.subject.pr_url !== pr_url ||
          !isSha(head_sha) ||
          intent.target_base !== base_ref ||
          intent.phase !== 'gating' ||
          intent.active_op ||
          intent.subject.head_sha !== reserved.head_sha
        ) {
          return false;
        }
        repair.last_request = reserved;
        repair.reservation = null;
        intent.subject.head_sha = head_sha;
        intent.subject.base_sha = base_sha ?? null;
        if (
          next.auto_merge &&
          !isMergeShelved(next, repair.bead_id) &&
          !next.merge_queue.some((row) => row.bead_id === repair.bead_id)
        ) {
          insertRunnableMergeEntry(
            next,
            automaticMergeEntry(repair.bead_id, head_sha, base_ref)
          );
        }
        return true;
      });
    },

    /**
     * @param {string} workspace
     * @param {{ bead_id: string, pr_url: string }} input
     */
    dropClosedVerifyRepair(workspace, { bead_id, pr_url }) {
      return applyUnconditional(workspace, (next) => {
        const repair = next.verify_repairs[pr_url];
        if (!repair || repair.bead_id !== bead_id || repair.reservation) {
          return false;
        }
        delete next.verify_repairs[pr_url];
        return true;
      });
    },

    /**
     * Park a verify failure in the red-base wait (UI-ty6k §4.1 4단계): the
     * (PR, head) pair is spent, the `base_red_followup` resolution holds the
     * phase, and the row leaves the merge queue the way a hold does, all in one
     * write. A pair already spent is refused — the contract's `once_per` — and
     * so is a wait for any head but the pinned one.
     *
     * The intent's `hold` is left as it is: a wait that ends in a hold for the
     * same head must not announce that head a second time.
     *
     * A wait entered from a hold (UI-nqbx §4.1) passes `expect`: the save-time
     * recheck refuses it unless `auto_merge` is still on, the intent still
     * holds the very hold the caller observed for the same PR, and the row is
     * not back in the merge queue.
     *
     * @param {string} workspace
     * @param {{ root_bead_id: string, wait: CompletionFollowupWait, resolution: CompletionAutoResolution, expect?: { pr_url: string|null, hold: CompletionHold } }} input
     * @returns {QueueOpResult}
     */
    beginCompletionFollowupWait(workspace, input) {
      const { root_bead_id, wait, resolution, expect } = input;
      return applyUnconditional(workspace, (next) => {
        const intent = next.completion_intents[root_bead_id];
        const normalized_wait = normalizeCompletionFollowupWait({
          ...wait,
          reverify_pair: undefined
        });
        const normalized_resolution =
          normalizeCompletionAutoResolution(resolution);
        if (
          !intent ||
          !normalized_wait ||
          !normalized_resolution ||
          normalized_resolution.class !== 'base_red_followup' ||
          intent.active_op !== null ||
          (intent.phase !== 'gating' &&
            intent.phase !== 'holding' &&
            intent.phase !== 'retrying') ||
          normalized_wait.head_sha !== intent.subject.head_sha
        ) {
          return false;
        }
        if (expect) {
          const held = intent.hold;
          if (
            next.auto_merge !== true ||
            intent.phase !== 'holding' ||
            !held ||
            held.head_sha !== expect.hold.head_sha ||
            held.operation_id !== expect.hold.operation_id ||
            held.at !== expect.hold.at ||
            held.comment_at !== expect.hold.comment_at ||
            intent.subject.pr_url !== expect.pr_url ||
            next.merge_queue.some((entry) => entry.bead_id === root_bead_id)
          ) {
            return false;
          }
        }
        const pr_url = intent.subject.pr_url;
        const spent = intent.followup_waits || [];
        if (
          spent.some(
            (item) =>
              item.pr_url === pr_url &&
              item.head_sha === normalized_wait.head_sha
          )
        ) {
          return false;
        }
        intent.auto_resolution = normalized_resolution;
        intent.paused_resolution = null;
        if (!applyCompletionPhase(intent, 'waiting_followup')) {
          return false;
        }
        const basis = reverifyAuthority(next, root_bead_id)?.reverify;
        if (
          normalized_wait.stage === 'base_verifying' &&
          basis &&
          sameReverifyPair(intent.subject, basis)
        ) {
          normalized_wait.reverify_pair = {
            pr_url: basis.pr_url,
            head_sha: basis.head_sha
          };
        }
        intent.followup_wait = normalized_wait;
        intent.followup_waits = [
          ...spent,
          normalized_wait.from_hold === true
            ? {
                pr_url,
                head_sha: normalized_wait.head_sha,
                links: normalized_wait.links
              }
            : { pr_url, head_sha: normalized_wait.head_sha }
        ];
        next.merge_queue = next.merge_queue.filter(
          (entry) => entry.bead_id !== root_bead_id
        );
        return true;
      });
    },

    /**
     * Move one red-base wait forward a stage (UI-ty6k §4.1 5단계): the base-only
     * verify's operation id once it started, then `waiting` with the 48-hour
     * deadline once it failed. Bound to the head and the stage the caller read,
     * so a late result for a wait that already moved on writes nothing.
     *
     * @param {string} workspace
     * @param {{ root_bead_id: string, head_sha: string, from_stage: CompletionFollowupWait['stage'], patch: { stage?: CompletionFollowupWait['stage'], base_op_id?: string|null, deadline_at?: number|null } }} input
     * @returns {QueueOpResult}
     */
    updateCompletionFollowupWait(workspace, input) {
      const { root_bead_id, head_sha, from_stage, patch } = input;
      return applyUnconditional(workspace, (next) => {
        const intent = next.completion_intents[root_bead_id];
        const current = intent?.followup_wait;
        if (
          !intent ||
          !current ||
          intent.phase !== 'waiting_followup' ||
          current.head_sha !== head_sha ||
          current.stage !== from_stage ||
          !isRecord(patch)
        ) {
          return false;
        }
        const reverify_pair = current.reverify_pair;
        const joins_from_hold =
          patch.stage === 'waiting' &&
          reverify_pair &&
          sameReverifyPair(intent.subject, reverify_pair) &&
          intent.hold?.head_sha === head_sha;
        const merged = normalizeCompletionFollowupWait({
          ...current,
          ...(joins_from_hold ? { from_hold: true } : {}),
          ...(patch.stage === undefined ? {} : { stage: patch.stage }),
          ...(patch.base_op_id === undefined
            ? {}
            : { base_op_id: patch.base_op_id }),
          ...(patch.deadline_at === undefined
            ? {}
            : { deadline_at: patch.deadline_at })
        });
        if (!merged) {
          return false;
        }
        intent.followup_wait = merged;
        if (joins_from_hold && intent.followup_waits) {
          intent.followup_waits = intent.followup_waits.map((pair) =>
            sameReverifyPair(pair, reverify_pair)
              ? { ...pair, links: merged.links }
              : pair
          );
        }
        return true;
      });
    },

    /**
     * End a red-base wait whose linked follow-ups settled on a MOVED base
     * (UI-ty6k §4.2): the subject is re-pinned to the new base, the saga goes
     * back to `gating` at the merge-queue tail, and the wait record stays with
     * `outcome: 'base_moved'` so the one re-verify's hold can say why it
     * failed. One write, because a `gating` intent with no queue row is one
     * nothing would ever drive again.
     *
     * @param {string} workspace
     * @param {{ root_bead_id:string,head_sha:string,base_sha:string,expect:CompletionIntent,checked_at:number,repo_id:string,pr_number:number,script_path:string,script_blob_sha:string,duplicate?:string }} input
     * @returns {QueueOpResult}
     */
    finishCompletionFollowupWait(workspace, input) {
      const { root_bead_id, head_sha, base_sha } = input;
      return applyUnconditional(workspace, (next) => {
        const intent = next.completion_intents[root_bead_id];
        const wait = intent?.followup_wait;
        const pr_url = intent?.subject.pr_url;
        const original = intent?.auto_resolution?.op.operation_id;
        const pair = intent?.followup_waits?.find(
          (item) => item.pr_url === pr_url && item.head_sha === head_sha
        );
        if (
          !intent ||
          !wait ||
          !pair ||
          !pr_url ||
          !original ||
          !wait.base_op_id ||
          !wait.links.length ||
          !isDeepStrictEqual(input.expect, intent) ||
          !permitsWaitReturn(next, root_bead_id) ||
          followupBlocked(workspace, root_bead_id, input.duplicate) ||
          intent.auto_resolution?.class !== 'base_red_followup' ||
          intent.subject.head_sha !== head_sha ||
          intent.subject.base_sha !== wait.base_sha ||
          wait.stage !== 'waiting' ||
          wait.outcome !== null ||
          wait.deadline_at === null ||
          !Number.isFinite(input.checked_at) ||
          input.checked_at < wait.at ||
          input.checked_at >= wait.deadline_at ||
          !input.repo_id ||
          !input.script_path ||
          !isSha(input.script_blob_sha) ||
          !Number.isSafeInteger(input.pr_number) ||
          input.pr_number < 1 ||
          !pr_url.endsWith('/pull/' + input.pr_number) ||
          (input.duplicate &&
            (!wait.links.includes(input.duplicate) ||
              !untouchedFollowup(next, input.duplicate))) ||
          next.merge_queue.some(
            (entry) =>
              entry.bead_id === root_bead_id ||
              next.completion_intents[entry.bead_id]?.subject.pr_url === pr_url
          ) ||
          Object.values(next.completion_intents).some((other) =>
            other.followup_waits?.some(
              (spent) =>
                spent.pr_url === pr_url &&
                spent.head_sha === head_sha &&
                spent.returned_wait_at === wait.at
            )
          ) ||
          intent.phase !== 'waiting_followup' ||
          intent.active_op !== null ||
          wait.head_sha !== head_sha ||
          !isSha(base_sha) ||
          base_sha === wait.base_sha
        ) {
          return false;
        }
        // Cleared before the phase move: a live resolution holds its phase.
        intent.auto_resolution = null;
        intent.paused_resolution = null;
        if (!applyCompletionPhase(intent, 'gating')) {
          return false;
        }
        intent.subject = { ...intent.subject, base_sha };
        const authority_id = randomUUID();
        pair.returned_wait_at = wait.at;
        intent.followup_wait = {
          ...wait,
          outcome: 'base_moved',
          recheck: {
            repo_id: input.repo_id,
            pr_number: input.pr_number,
            authority_id,
            ...(input.duplicate ? { duplicate: input.duplicate } : {}),
            operation_id: null
          }
        };
        return insertRunnableMergeEntry(next, {
          bead_id: root_bead_id,
          resolution_rounds: 0,
          rebase_rounds: 0,
          resolution: null,
          authority: {
            id: authority_id,
            source: AUTO_REVERIFY,
            // A direct hold can recover a poller's real run of this exact
            // moved candidate from the time the hold began (UI-lxxf).
            granted_at:
              !input.duplicate && wait.from_hold && intent.hold
                ? intent.hold.at
                : input.checked_at,
            requested_head_sha: head_sha,
            target_base: intent.target_base,
            reverify_base_sha: base_sha,
            reverify: {
              pr_url,
              head_sha,
              operation_id: original,
              script_path: input.script_path,
              script_blob_sha: input.script_blob_sha,
              comparisons: [wait.base_op_id]
            }
          }
        });
      });
    },

    /**
     * Move the linked follow-ups of a live red-base wait out of serial lanes
     * to the parallel tail (UI-5gf9). The root's `pr_wait` row holds its serial
     * lane, so a follow-up waiting behind it in that lane could never start
     * while the root waits for it. Only waiting serial entries move — a
     * follow-up already parallel, running, in `pr_wait`, being discarded, or
     * not queued is left as it is — and the entry keeps its own row, so its
     * `added_at` grace is not restarted. Nothing to move writes nothing.
     *
     * @param {string} workspace
     * @param {{ root_bead_id: string }} input
     * @returns {QueueOpResult & { moved: Array<{ bead_id: string, lane_id: string }> }}
     */
    moveFollowupsToParallel(workspace, input) {
      const { root_bead_id } = input;
      /** @type {Array<{ bead_id: string, lane_id: string }>} */
      let moved = [];
      const result = applyUnconditional(workspace, (next) => {
        moved = [];
        const intent = next.completion_intents[root_bead_id];
        const wait = intent?.followup_wait;
        if (
          !intent ||
          !wait ||
          intent.phase !== 'waiting_followup' ||
          intent.auto_resolution?.class !== 'base_red_followup'
        ) {
          return false;
        }
        const active = activeBeadIds(next);
        for (const bead_id of wait.links) {
          if (active.has(bead_id) || hasActiveDiscardOperation(next, bead_id)) {
            continue;
          }
          const lane = next.serial_lanes.find((item) =>
            item.entries.some((entry) => entry.bead_id === bead_id)
          );
          const entry = lane?.entries.find((item) => item.bead_id === bead_id);
          if (!lane || !entry) {
            continue;
          }
          removeFromLanes(next, bead_id, true);
          next.queue.push(entry);
          rebindLineageLane(next, bead_id, null);
          moved.push({ bead_id, lane_id: lane.id });
        }
        return moved.length > 0;
      });
      return { ...result, moved: result.ok ? moved : [] };
    },

    /**
     * Claim the automatic conversation of one verify-failure hold (UI-gske
     * §3.5) before it launches. One claim per (PR, held head): a pair already
     * on the intent is refused, so the caller launches nothing.
     *
     * @param {string} workspace
     * @param {{ root_bead_id: string, pr_url: string|null, head_sha: string }} input
     * @returns {QueueOpResult}
     */
    claimCompletionHoldLaunch(workspace, input) {
      const { root_bead_id, pr_url, head_sha } = input;
      return applyUnconditional(workspace, (next) => {
        const intent = next.completion_intents[root_bead_id];
        if (!intent || typeof head_sha !== 'string' || head_sha.length === 0) {
          return false;
        }
        const pr = typeof pr_url === 'string' ? pr_url : null;
        const launches = intent.hold_launches || [];
        if (
          launches.some(
            (item) => item.pr_url === pr && item.head_sha === head_sha
          )
        ) {
          return false;
        }
        intent.hold_launches = [...launches, { pr_url: pr, head_sha }];
        return true;
      });
    },

    /**
     * Spend the pending hold-return conversation request once its launch is
     * confirmed (UI-nqbx §4.3). Only the request recorded at `requested_at`
     * is spent, so a newer request raised meanwhile stays pending.
     *
     * @param {string} workspace
     * @param {{ root_bead_id: string, requested_at: number }} input
     * @returns {QueueOpResult}
     */
    spendCompletionHoldReturn(workspace, input) {
      const { root_bead_id, requested_at } = input;
      return applyUnconditional(workspace, (next) => {
        const intent = next.completion_intents[root_bead_id];
        if (
          !intent?.hold_return ||
          intent.hold_return.requested_at !== requested_at
        ) {
          return false;
        }
        if (intent.hold_return.entry) {
          const { pr_url, head_sha } = intent.hold_return;
          const launches = intent.hold_launches || [];
          if (
            !launches.some(
              (item) => item.pr_url === pr_url && item.head_sha === head_sha
            )
          ) {
            intent.hold_launches = [...launches, { pr_url, head_sha }];
          }
        }
        delete intent.hold_return;
        return true;
      });
    },

    /**
     * Re-enable an idle paused saga at the tail of the root merge queue.
     *
     * @param {string} workspace
     * @param {{ root_bead_id: string }} input
     * @returns {QueueOpResult}
     */
    resumeCompletionIntent(workspace, input) {
      return applyUnconditional(workspace, (next) =>
        resumeCompletionIntentRecord(next, input.root_bead_id)
      );
    },

    /**
     * Stop automatic progress with durable bounded evidence. The active-op
     * journal is deliberately preserved: ambiguity at an external effect is
     * evidence a restart or human diagnosis still needs.
     *
     * @param {string} workspace
     * @param {{ root_bead_id: string, terminal: CompletionTerminalInput }} input
     * @returns {QueueOpResult}
     */
    terminalizeCompletionIntent(workspace, input) {
      const { root_bead_id, terminal } = input;
      return applyUnconditional(workspace, (next) => {
        const intent = next.completion_intents[root_bead_id];
        const normalized_terminal = normalizeCompletionTerminal(terminal);
        if (!intent || intent.phase === 'completed' || !normalized_terminal) {
          return false;
        }
        intent.phase = 'needs_human';
        intent.auto_resolution = null;
        intent.paused_resolution = null;
        delete intent.merge_retry;
        intent.terminal_reason = normalized_terminal;
        next.merge_queue = next.merge_queue.filter(
          (entry) => entry.bead_id !== root_bead_id
        );
        return true;
      });
    },

    /**
     * Commit the observed successor, retire its exact retry, and restore
     * queue ownership in one revision. No gate may run before this lands.
     *
     * @param {string} workspace
     * @param {{expected_revision:number,root:string,attempt_id:string,request?: VerifyRepairReservation,subject:CompletionSubject,legacy_rounds:number,legacy_rebases:number,manual_op:CompletionOperation|null}} input
     * @returns {QueueOpResult}
     */
    resumeResolvedConflict(workspace, input) {
      const { root, attempt_id, subject } = input;
      return applyMutation(workspace, input.expected_revision, (next) => {
        const attempt = next.attempts[attempt_id];
        const origin = attempt?.retry?.origin_attempt_id;
        const intent = next.completion_intents[root];
        const entry = next.merge_queue.find((row) => row.bead_id === root);
        const authority = entry?.authority;
        if (
          !origin ||
          !attempt.retry ||
          !conflictRetryValid(next, attempt) ||
          !subject.head_sha ||
          !subject.base_sha ||
          subject.bead_id !== attempt.bead_id ||
          (next.auto_merge !== true && authority?.source !== 'manual') ||
          authority?.source === AUTO_REVERIFY ||
          (!entry &&
            (!intent ||
              intent.phase !== 'needs_human' ||
              !enqueueMember(next, root, intent.session_pr === true))) ||
          [root, attempt.bead_id].some(
            (id) =>
              isMergeShelved(next, id) ||
              hasActiveDiscardOperation(next, id) ||
              next.auto_merge_skips[id]
          ) ||
          conflictConversationOwns(
            workspace,
            next,
            attempt.bead_id,
            root,
            attempt.head_oid,
            subject.pr_url
          ) ||
          intent?.conflict_recoveries?.some(
            (item) => item.origin_attempt_id === origin
          )
        ) {
          return false;
        }
        const at = now();
        if (input.request && subject.pr_url) {
          const repair = next.verify_repairs[subject.pr_url];
          if (
            !repair ||
            repair.reservation ||
            repair.bead_id !== attempt.bead_id
          ) {
            return false;
          }
          repair.last_request = input.request;
        }
        const evidence = {
          origin_attempt_id: origin,
          head_sha: subject.head_sha,
          base_sha: subject.base_sha,
          at,
          hold: intent?.hold ?? input.request?.hold ?? null,
          op: intent?.active_op ?? null
        };
        if (intent) {
          (intent.conflict_recoveries ??= []).push(evidence);
          if (intent.terminal_reason) {
            intent.resumed_terminal = {
              ...intent.terminal_reason,
              resumed_at: at
            };
          }
          intent.phase = input.manual_op ? 'merging' : 'gating';
          intent.terminal_reason = null;
          intent.active_op = input.manual_op;
          intent.hold = null;
          delete intent.hold_return;
          intent.subject = subject;
        } else {
          attempt.cause_detail = {
            ...attempt.cause_detail,
            conflict_recovery: evidence
          };
        }
        attempt.status = 'superseded';
        attempt.retry.next_at = null;
        next.lineages = next.lineages.filter(
          (row) =>
            row.bead_id !== attempt.bead_id || row.origin_attempt_id !== origin
        );
        if (entry) {
          entry.resolution = null;
          if (authority?.source !== 'manual') {
            Object.assign(
              entry,
              automaticAuthorityFields(subject.head_sha, attempt.target_base)
            );
          }
        } else {
          insertRunnableMergeEntry(next, {
            bead_id: root,
            resolution: null,
            resolution_rounds: input.legacy_rounds,
            rebase_rounds: input.legacy_rebases,
            ...automaticAuthorityFields(subject.head_sha, attempt.target_base)
          });
        }
        return true;
      });
    },

    /**
     * Re-adopt one historical time-only conflict terminal as the same root
     * merge saga. The terminal evidence, merge operation, queue position, and
     * optional live resolver wait change in one persist, so startup cannot
     * clear the terminal and crash before restoring its owner.
     *
     * @param {string} workspace
     * @param {{ root_bead_id: string, subject: CompletionSubject, op: CompletionOperation, resolution_attempt_id?: string|null, resolution_rounds: number, wait_ms: number }} input
     * @returns {QueueOpResult}
     */
    adoptLegacyResolutionTimeout(workspace, input) {
      const {
        root_bead_id,
        subject,
        op,
        resolution_attempt_id,
        resolution_rounds,
        wait_ms
      } = input;
      return applyUnconditional(workspace, (next) => {
        const intent = next.completion_intents[root_bead_id];
        const terminal = intent?.terminal_reason;
        const normalized_subject = normalizeCompletionSubject(
          subject,
          root_bead_id
        );
        const normalized_op = normalizeCompletionOperation(op);
        const active_op = intent?.active_op;
        const active_failure = active_op?.failure_key;
        const active_op_consistent =
          active_op === null ||
          (active_op?.kind === 'merge_subject' &&
            active_op.attempt_id === null &&
            active_op.status !== 'consumed' &&
            active_failure?.stage === 'merge_subject' &&
            active_failure.subject_sha === intent?.subject.head_sha &&
            active_failure.base_sha === intent.subject.base_sha);
        const attempt =
          typeof resolution_attempt_id === 'string'
            ? next.attempts[resolution_attempt_id]
            : null;
        const attempt_started_at =
          typeof attempt?.started_at === 'number' &&
          Number.isFinite(attempt.started_at)
            ? attempt.started_at
            : null;
        if (
          !intent ||
          intent.phase !== 'needs_human' ||
          terminal?.reason !== 'resolution_timeout' ||
          terminal.stage !== 'conflict_resolution' ||
          !normalized_subject ||
          normalized_subject.bead_id !== intent.subject.bead_id ||
          !normalized_op ||
          normalized_op.kind !== 'merge_subject' ||
          normalized_op.attempt_id !== null ||
          normalized_op.status !== 'prepared' ||
          normalized_op.failure_key.stage !== 'merge_subject' ||
          normalized_op.failure_key.subject_sha !==
            normalized_subject.head_sha ||
          normalized_op.failure_key.base_sha !== normalized_subject.base_sha ||
          !active_op_consistent ||
          // A shelved root is not re-adopted into the queue (UI-sd12 §3.3);
          // its terminal evidence stays as it was.
          isMergeShelved(next, root_bead_id) ||
          next.merge_queue.some((entry) => entry.bead_id === root_bead_id) ||
          typeof resolution_rounds !== 'number' ||
          !Number.isInteger(resolution_rounds) ||
          resolution_rounds < 0 ||
          typeof wait_ms !== 'number' ||
          !Number.isFinite(wait_ms) ||
          wait_ms < 0 ||
          (resolution_attempt_id != null &&
            (typeof resolution_attempt_id !== 'string' ||
              resolution_attempt_id.length === 0 ||
              !attempt ||
              attempt.bead_id !== intent.subject.bead_id ||
              attempt.conflict_resolution !== true ||
              (attempt.status !== 'running' && attempt.status !== 'paused') ||
              attempt_started_at === null))
        ) {
          return false;
        }
        intent.phase = 'merging';
        intent.subject = normalized_subject;
        intent.active_op = active_op || normalized_op;
        intent.terminal_reason = null;
        insertRunnableMergeEntry(next, {
          bead_id: root_bead_id,
          resolution_rounds,
          rebase_rounds: 0,
          resolution: attempt
            ? {
                attempt_id: attempt.attempt_id,
                subject_bead_id: attempt.bead_id,
                deadline_at:
                  /** @type {number} */ (attempt_started_at) + wait_ms,
                state: 'waiting',
                yielded_at: null,
                settled_at: null,
                // A historical terminal carries no dispatch identity, so this
                // adoption reads exactly like a legacy record: unreadable
                // grounds, which the charge judgment bills to the session.
                dispatch_head_sha: '',
                base_ref: '',
                head_ref: ''
              }
            : null
        });
        return true;
      });
    },

    /**
     * Queue every eligible row the AUTO enroller (or the lane's toggle click)
     * judged, applying the exclusion filter and the record prune inside the SAME
     * mutation (UI-yk55 §3.2/§3.2.1).
     *
     * The head comparison lives HERE rather than in the caller because the
     * decision and the write must not straddle a persist: a filter evaluated
     * against a snapshot and applied to a later one is exactly how an excluded
     * item slips back into the queue.
     *
     * `expected_revision` is optional: the ws add-all passes the revision its
     * user saw, the enroller passes none (it is a server-owned mutation, like
     * every other scheduler/driver write).
     *
     * An entry's `observed_at` is when its head was observed; a head observed
     * no later than an exclusion was recorded does not clear it (UI-aui8 §3.4).
     *
     * @param {string} workspace
     * @param {{ expected_revision?: number|null, entries: Array<{ bead_id: string, external?: boolean, head_sha: string, observed_at?: number, target_base?: string, foreign_rearm?: boolean, review_hold?: boolean, completion?: { source_attempt_id: string|null, target_base: string, subject: CompletionSubject } }>, present_ids?: string[], verify_blocked_head?: string, review_cancel_observations?: Record<string, { head_sha: string|null, observed_at: number|null }|null> }} input
     * @returns {QueueOpResult}
     */
    enqueueMergeAuto(workspace, input) {
      const { expected_revision, entries, present_ids } = input;
      /**
       * @param {Queue} next
       * @returns {boolean}
       */
      const mutate = (next) => {
        let changed = 0;
        // Prune first: an external row that vanished leaves NO lane mutation
        // behind (its row is a memory overlay), so this scan is the only place
        // its record can be reclaimed (§3.2.1).
        const present = Array.isArray(present_ids)
          ? new Set(present_ids)
          : null;
        for (const [bead_id, skip] of Object.entries(next.auto_merge_skips)) {
          const observed = input.review_cancel_observations?.[bead_id];
          const cancel_expired =
            skip.reason === REVIEW_HOLD_CANCELLED &&
            (observed === null ||
              (typeof observed?.head_sha === 'string' &&
                SHA40_RE.test(observed.head_sha) &&
                observed.head_sha.toLowerCase() !== skip.head_sha &&
                typeof observed.observed_at === 'number' &&
                observed.observed_at >= skip.at));
          const lane_absent =
            present &&
            !present.has(bead_id) &&
            (skip.reason !== REVIEW_HOLD_CANCELLED ||
              !next.completion_intents[bead_id]?.session_pr);
          if (lane_absent || cancel_expired) {
            delete next.auto_merge_skips[bead_id];
            changed += 1;
          }
        }
        for (const entry of Array.isArray(entries) ? entries : []) {
          const bead_id = entry && entry.bead_id;
          if (typeof bead_id !== 'string' || bead_id.length === 0) {
            continue;
          }
          // The candidate list already leaves shelved rows out; this is the
          // write-time recheck against the state the decision lands on
          // (UI-sd12 §3.3).
          if (
            isMergeShelved(next, bead_id) ||
            Object.values(next.verify_repairs).some(
              (repair) => repair.bead_id === bead_id && repair.reservation
            )
          ) {
            continue;
          }
          const review_hold = entry.review_hold === true;
          if (
            review_hold &&
            (next.auto_merge !== true ||
              !entry.completion ||
              !SHA40_RE.test(entry.head_sha) ||
              entry.head_sha !== entry.completion.subject.head_sha ||
              !entry.target_base ||
              entry.target_base !== entry.completion.target_base)
          ) {
            continue;
          }
          const cancelled_review = next.auto_merge_skips[bead_id];
          if (cancelled_review?.reason === REVIEW_HOLD_CANCELLED) {
            if (
              review_hold &&
              (cancelled_review.head_sha === entry.head_sha.toLowerCase() ||
                (typeof entry.observed_at === 'number' &&
                  entry.observed_at < cancelled_review.at))
            ) {
              continue;
            }
            delete next.auto_merge_skips[bead_id];
            changed += 1;
          }
          const review_enrollment = review_hold
            ? { review_enrolled_head_sha: entry.head_sha.toLowerCase() }
            : {};
          // A merge confirmed not landed ended this commit (UI-yvny §4), and
          // the completion root it gets or gets back now must not reopen it.
          const ended = next.auto_merge_skips[bead_id];
          if (
            ended?.reason.startsWith('retry_exhausted:') &&
            ended.head_sha === entry.head_sha &&
            !entry.completion?.subject.merged_sha
          ) {
            continue;
          }
          if (entry.completion) {
            const session_pr = entry.external === true;
            if (
              next.auto_merge !== true ||
              session_pr !== (entry.completion.source_attempt_id === null)
            ) {
              continue;
            }
            const existing_intent = next.completion_intents[bead_id];
            if (existing_intent) {
              if (!enqueueMember(next, bead_id, session_pr)) {
                continue;
              }
              // A foreign handoff the latest observation no longer carries is
              // revived like the manual `[머지]` path does (UI-gsba §3.3).
              const terminal = existing_intent.terminal_reason;
              const revived =
                existing_intent.phase === 'needs_human' &&
                entry.foreign_rearm === true &&
                terminal !== null &&
                foreignHandoffRearmCause(terminal.reason) !== null;
              if (revived && terminal !== null) {
                existing_intent.resumed_terminal = {
                  ...terminal,
                  resumed_at: now()
                };
                existing_intent.phase =
                  existing_intent.subject.merged_sha === null
                    ? 'gating'
                    : 'cleaning';
                existing_intent.terminal_reason = null;
                changed += 1;
              }
              if (
                existing_intent.phase === 'needs_human' ||
                existing_intent.phase === 'completed' ||
                (existing_intent.phase === 'holding' &&
                  entry.completion.subject.merged_sha === null &&
                  existing_intent.hold?.head_sha ===
                    entry.completion.subject.head_sha) ||
                followupWaitStands(
                  existing_intent,
                  entry.completion.subject.head_sha
                )
              ) {
                continue;
              }
              if (next.auto_merge_skips[bead_id]) {
                delete next.auto_merge_skips[bead_id];
                changed += 1;
              }
              const reverify = review_hold
                ? null
                : interruptedReverify(next, bead_id, entry.head_sha);
              if (existing_intent.phase === 'paused') {
                const enrollment = review_hold
                  ? {
                      ...automaticAuthorityFields(
                        entry.head_sha,
                        entry.target_base
                      ),
                      ...review_enrollment
                    }
                  : reverify
                    ? { authority: reverify }
                    : {};
                if (!resumeCompletionIntentRecord(next, bead_id, enrollment)) {
                  continue;
                }
                changed += 1;
                // A parked red-base wait resumes off-queue for its own head.
                if (
                  followupWaitStands(
                    existing_intent,
                    entry.completion.subject.head_sha
                  )
                ) {
                  continue;
                }
              }
              if (!next.merge_queue.some((item) => item.bead_id === bead_id)) {
                insertRunnableMergeEntry(next, {
                  bead_id,
                  resolution_rounds: 0,
                  rebase_rounds: 0,
                  resolution: null,
                  ...review_enrollment,
                  ...(reverify
                    ? { authority: reverify }
                    : revived || session_pr || review_hold
                      ? automaticAuthorityFields(
                          entry.head_sha,
                          entry.completion.target_base
                        )
                      : {})
                });
                changed += 1;
              }
              continue;
            }
            const queued = next.merge_queue.find(
              (item) => item.bead_id === bead_id
            );
            if (
              session_pr &&
              queued &&
              (input.verify_blocked_head !== bead_id ||
                next.merge_queue[0] !== queued ||
                queued.authority?.source !== 'automatic')
            ) {
              continue;
            }
            const normalized = normalizeCompletionIntent(bead_id, {
              target_base: entry.completion.target_base,
              phase: 'gating',
              subject: entry.completion.subject,
              session_pr,
              active_op: null,
              terminal_reason: null
            });
            if (normalized.phase === 'needs_human') {
              continue;
            }
            const source = completionSourceForAnchor(
              next,
              bead_id,
              entry.completion.source_attempt_id,
              entry.completion.target_base,
              normalized.subject
            );
            if (
              (!session_pr && !source) ||
              !enqueueMember(next, bead_id, session_pr)
            ) {
              continue;
            }
            if (source) {
              source.completion_root_id = bead_id;
              source.completion_op_id = null;
              if (source.worker_decision) {
                normalized.worker_decision = source.worker_decision;
              }
            }
            next.completion_intents[bead_id] = normalized;
            if (!next.merge_queue.some((item) => item.bead_id === bead_id)) {
              insertRunnableMergeEntry(next, {
                bead_id,
                resolution_rounds: 0,
                rebase_rounds: 0,
                resolution: null,
                ...review_enrollment,
                ...automaticAuthorityFields(
                  entry.head_sha,
                  entry.completion.target_base
                )
              });
            }
            if (next.auto_merge_skips[bead_id]) {
              delete next.auto_merge_skips[bead_id];
            }
            changed += 1;
            continue;
          }
          if (!enqueueMember(next, bead_id, entry.external === true)) {
            continue;
          }
          const skip = next.auto_merge_skips[bead_id];
          if (skip) {
            if (skip.head_sha === entry.head_sha) {
              // Same head that already failed — the exclusion still holds.
              continue;
            }
            if (
              typeof entry.observed_at === 'number' &&
              entry.observed_at <= skip.at
            ) {
              // The head was observed no later than the exclusion was decided,
              // and that decision read GitHub itself (the third moved
              // recheck's head, UI-aui8 §3.4) — this older head proves no move.
              continue;
            }
            // The branch moved, so whatever failed last time is not what would
            // be merged now.
            delete next.auto_merge_skips[bead_id];
            changed += 1;
          }
          if (next.merge_queue.some((e) => e.bead_id === bead_id)) {
            continue;
          }
          insertRunnableMergeEntry(
            next,
            automaticMergeEntry(bead_id, entry.head_sha, entry.target_base)
          );
          changed += 1;
        }
        return changed > 0;
      };
      return typeof expected_revision === 'number'
        ? applyMutation(workspace, expected_revision, mutate)
        : applyUnconditional(workspace, mutate);
    },

    /**
     * Toggle the durable `auto_merge` flag. CAS-guarded, mirroring
     * {@link toggleAutoAdvance} — the click starts an irreversible chain of
     * merges, so it must not apply against a snapshot the user never saw.
     *
     * `clear_waiting` removes ordinary queued work in the SAME mutation while
     * preserving the active item and every durable resolution journal. Turning
     * auto-merge off pauses new merge/update/resolver effects; it does not
     * cancel a resolver already running or erase its late settlement identity.
     *
     * @param {string} workspace
     * @param {{ expected_revision: number, on: boolean, clear_waiting?: boolean, keep?: string|null }} input
     * @returns {QueueOpResult}
     */
    toggleAutoMerge(workspace, input) {
      const { expected_revision, on, clear_waiting, keep } = input;
      return applyMutation(workspace, expected_revision, (next) => {
        next.auto_merge = !!on;
        if (clear_waiting) {
          // A manual authority is the user's own click — the global toggle
          // owns automatic enrolment only, so it must not sweep those rows
          // (UI-58w8 §1).
          next.merge_queue = next.merge_queue.filter(
            (e) =>
              e.bead_id === (keep || null) ||
              e.resolution !== null ||
              e.authority?.source === 'manual' ||
              e.authority?.source === AUTO_REVERIFY
          );
        }
        return true;
      });
    },

    /**
     * Record an auto-merge exclusion AND drop the item from the merge queue in
     * ONE mutation (UI-yk55 §3.2). Driver-owned, so no CAS.
     *
     * The atomicity is the whole point. Recording and dequeuing as two writes
     * leaves a crash window in either order: record-then-crash keeps a merged-in
     * head at the queue head for the boot-resume driver to merge again, and
     * dequeue-then-crash leaves the row eligible with no exclusion, which is the
     * §3.1 loop verbatim.
     *
     * @param {string} workspace
     * @param {{ bead_id: string, head_sha: string, reason: string }} input
     * @returns {QueueOpResult}
     */
    recordMergeSkip(workspace, input) {
      const { bead_id, head_sha, reason } = input;
      return applyUnconditional(workspace, (next) => {
        if (
          typeof bead_id !== 'string' ||
          bead_id.length === 0 ||
          typeof head_sha !== 'string' ||
          head_sha.length === 0
        ) {
          return false;
        }
        next.auto_merge_skips[bead_id] = {
          head_sha,
          reason: typeof reason === 'string' ? reason : '',
          at: now()
        };
        next.merge_queue = next.merge_queue.filter(
          (e) => e.bead_id !== bead_id
        );
        return true;
      });
    },

    /**
     * Bind one queue item to the exact conflict-resolution attempt that is
     * already durable in the scheduler journal.
     *
     * @param {string} workspace
     * @param {{ bead_id: string, subject_bead_id: string, attempt_id: string, wait_ms: number, dispatch_head_sha: string, base_ref: string, head_ref: string }} input
     * @returns {QueueOpResult}
     */
    bindResolutionWait(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        const entry = next.merge_queue.find(
          (item) => item.bead_id === input.bead_id
        );
        const attempt = next.attempts[input.attempt_id];
        const identity = resolutionDispatchIdentity(input);
        if (
          !entry ||
          !identity ||
          entry.resolution != null ||
          typeof input.subject_bead_id !== 'string' ||
          input.subject_bead_id.length === 0 ||
          typeof input.attempt_id !== 'string' ||
          input.attempt_id.length === 0 ||
          typeof input.wait_ms !== 'number' ||
          !Number.isFinite(input.wait_ms) ||
          input.wait_ms < 0 ||
          !attempt ||
          attempt.attempt_id !== input.attempt_id ||
          attempt.bead_id !== input.subject_bead_id ||
          attempt.conflict_resolution !== true ||
          typeof attempt.started_at !== 'number' ||
          !Number.isFinite(attempt.started_at)
        ) {
          return false;
        }
        entry.resolution = {
          attempt_id: input.attempt_id,
          subject_bead_id: input.subject_bead_id,
          deadline_at: attempt.started_at + input.wait_ms,
          state: 'waiting',
          yielded_at: null,
          settled_at: null,
          ...identity
        };
        return true;
      });
    },

    /**
     * Relinquish only this item's queue turn while its resolver keeps running.
     *
     * @param {string} workspace
     * @param {{ bead_id: string, subject_bead_id: string, attempt_id: string, yielded_at: number }} input
     * @returns {QueueOpResult}
     */
    yieldResolutionWait(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        const index = next.merge_queue.findIndex(
          (item) => item.bead_id === input.bead_id
        );
        const entry = index < 0 ? null : next.merge_queue[index];
        const resolution = entry?.resolution;
        if (
          !entry ||
          !resolution ||
          resolution.state !== 'waiting' ||
          resolution.attempt_id !== input.attempt_id ||
          resolution.subject_bead_id !== input.subject_bead_id ||
          typeof input.yielded_at !== 'number' ||
          !Number.isFinite(input.yielded_at)
        ) {
          return false;
        }
        resolution.state = 'yielded';
        resolution.yielded_at = input.yielded_at;
        next.merge_queue.splice(index, 1);
        next.merge_queue.push(entry);
        return true;
      });
    },

    /**
     * Promote one exact settled wait ahead of ordinary runnable work while
     * preserving the currently active merge turn.
     *
     * @param {string} workspace
     * @param {{ bead_id: string, subject_bead_id: string, attempt_id: string, settled_at: number, active_bead_id: string|null }} input
     * @returns {QueueOpResult}
     */
    settleResolutionWait(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        const entry = next.merge_queue.find(
          (item) => item.bead_id === input.bead_id
        );
        const resolution = entry?.resolution;
        if (
          !entry ||
          !resolution ||
          (resolution.state !== 'waiting' && resolution.state !== 'yielded') ||
          resolution.attempt_id !== input.attempt_id ||
          resolution.subject_bead_id !== input.subject_bead_id ||
          typeof input.settled_at !== 'number' ||
          !Number.isFinite(input.settled_at)
        ) {
          return false;
        }
        resolution.state = 'ready';
        resolution.settled_at = input.settled_at;

        const indexed = next.merge_queue.map((item, index) => ({
          item,
          index
        }));
        const active = indexed.find(
          ({ item }) =>
            item.bead_id === input.active_bead_id &&
            item.resolution?.state !== 'ready'
        );
        const ready = indexed
          .filter(({ item }) => item.resolution?.state === 'ready')
          .sort((left, right) => {
            const left_resolution = left.item.resolution;
            const right_resolution = right.item.resolution;
            const left_at =
              left_resolution?.state === 'ready'
                ? (left_resolution.settled_at ?? 0)
                : 0;
            const right_at =
              right_resolution?.state === 'ready'
                ? (right_resolution.settled_at ?? 0)
                : 0;
            return left_at - right_at || left.index - right.index;
          })
          .map(({ item }) => item);
        const runnable = indexed
          .filter(
            ({ item }) =>
              item !== active?.item &&
              item.resolution?.state !== 'ready' &&
              item.resolution?.state !== 'yielded'
          )
          .map(({ item }) => item);
        const yielded = indexed
          .filter(({ item }) => item.resolution?.state === 'yielded')
          .map(({ item }) => item);
        next.merge_queue = [
          ...(active ? [active.item] : []),
          ...ready,
          ...runnable,
          ...yielded
        ];
        return true;
      });
    },

    /**
     * Consume one ready attempt identity, charging the counter the driver's
     * judgment named (UI-p49g §3.3). A duplicate event finds no ready identity
     * and is a no-op.
     *
     * `session` counts a resolution the session itself failed to land;
     * `rebase` counts one the QUEUE re-conflicted by moving the base under an
     * already-correct resolution; `none` leaves both counters alone.
     *
     * @param {string} workspace
     * @param {{ bead_id: string, attempt_id: string, charge: 'session'|'rebase'|'none' }} input
     * @returns {QueueOpResult}
     */
    consumeResolutionWait(workspace, input) {
      return applyUnconditional(workspace, (next) => {
        const entry = next.merge_queue.find(
          (item) => item.bead_id === input.bead_id
        );
        const resolution = entry?.resolution;
        if (
          !entry ||
          !resolution ||
          resolution.state !== 'ready' ||
          resolution.attempt_id !== input.attempt_id ||
          (input.charge !== 'session' &&
            input.charge !== 'rebase' &&
            input.charge !== 'none')
        ) {
          return false;
        }
        if (input.charge === 'session') {
          entry.resolution_rounds = Number.isFinite(entry.resolution_rounds)
            ? entry.resolution_rounds + 1
            : 1;
        }
        if (input.charge === 'rebase') {
          // Second line of defence for a creation point that forgot the field:
          // a `NaN` budget would compare false against every cap forever.
          entry.rebase_rounds = Number.isFinite(entry.rebase_rounds)
            ? entry.rebase_rounds + 1
            : 1;
        }
        entry.resolution = null;
        return true;
      });
    },

    /**
     * Drop a bead from the merge queue — the DRIVER's own dequeue after it
     * finished (or gave up on) an item. Driver-owned, so no CAS, exactly like
     * the scheduler's lane transitions.
     *
     * @param {string} workspace
     * @param {string} bead_id
     * @returns {QueueOpResult}
     */
    dequeueMerge(workspace, bead_id) {
      return applyUnconditional(workspace, (next) => {
        if (!next.merge_queue.some((e) => e.bead_id === bead_id)) {
          return false;
        }
        next.merge_queue = next.merge_queue.filter(
          (e) => e.bead_id !== bead_id
        );
        return true;
      });
    },

    /**
     * Give up a row's place while its PR takes no merge work (UI-yvny §1), by
     * the rules of {@link standAside}.
     *
     * @param {string} workspace
     * @param {string} bead_id
     * @returns {QueueOpResult}
     */
    leaveMergeQueue(workspace, bead_id) {
      return applyUnconditional(workspace, (next) => {
        if (!next.merge_queue.some((e) => e.bead_id === bead_id)) {
          return false;
        }
        standAside(next, bead_id);
        return true;
      });
    },

    /**
     * Cancel WAITING merge-queue items — one [취소] click, or the lane's
     * [일괄 머지 중단] emptying everything but the item being merged. Both are
     * ONE CAS-guarded write: cancelling item by item would let the active item
     * finish between requests, promote the next waiter to active, and leave
     * that one queued after a click that said "stop all".
     *
     * `keep` names the item the caller must NOT remove (the active one);
     * whether an item is active is the driver's judgment, made before this.
     *
     * @param {string} workspace
     * @param {{ expected_revision: number, bead_id?: string, all?: boolean, keep?: string|null, targets?:string[] }} input
     * @returns {QueueOpResult}
     */
    cancelMerge(workspace, input) {
      const { expected_revision, bead_id, all, keep } = input;
      /** @type {string[]} */
      let cancelled_attempt_ids = [];
      /** @type {string[]} */
      let cancelled = [];
      const result = applyMutation(workspace, expected_revision, (next) => {
        const doomed = all
          ? next.merge_queue
              .map((e) => e.bead_id)
              .filter(
                (id) =>
                  id !== (keep || null) &&
                  (!input.targets || input.targets.includes(id))
              )
          : [bead_id];
        const removed = next.merge_queue.filter((e) =>
          doomed.includes(e.bead_id)
        );
        if (removed.length === 0) {
          return false;
        }
        cancelled = removed.map((entry) => entry.bead_id);
        const at = now();
        for (const entry of removed) {
          if (entry.authority?.direct) {
            if (next.direct_merges?.[entry.bead_id]?.state === 'calling') {
              return false;
            }
            const intent = next.completion_intents[entry.bead_id];
            if (intent?.phase === 'merging') {
              intent.phase = 'paused';
              intent.active_op = null;
            }
          }
          const review_hold =
            entry.hold && REVIEW_HOLD_REASONS.has(entry.hold.reason)
              ? entry.hold
              : null;
          if (
            !review_hold &&
            !entry.review_dispatch &&
            !entry.review_enrolled_head_sha
          ) {
            continue;
          }
          const head_sha = [
            review_hold?.head_sha,
            entry.review_dispatch?.head_sha,
            entry.authority?.requested_head_sha,
            entry.review_enrolled_head_sha
          ].find((head) => typeof head === 'string' && SHA40_RE.test(head));
          if (head_sha) {
            next.auto_merge_skips[entry.bead_id] = {
              reason: REVIEW_HOLD_CANCELLED,
              head_sha: head_sha.toLowerCase(),
              at
            };
          }
        }
        next.merge_queue = next.merge_queue.filter(
          (e) => !doomed.includes(e.bead_id)
        );
        // The cancel's ONE write (UI-d7fy §5.6): the authority reclaim (the
        // entry leaving), and every unsettled review session that authority
        // dispatched, settle together. The process stop is the caller's and
        // comes AFTER — a late session result then fails its binding check and
        // writes nothing, whether or not the process died on time.
        cancelled_attempt_ids = cancelReviewSessions(
          next,
          removed.map((e) => e.bead_id),
          at
        );
        return true;
      });
      if (!result.ok) {
        return { ...result, cancelled_attempt_ids: [] };
      }
      action_history.mark(
        keyFor(workspace),
        cancelled.map((id) => 'merge_cancel:' + id),
        result.queue.revision
      );
      return { ...result, cancelled_attempt_ids };
    },

    /**
     * Shelve or unshelve one PR 대기 row ([보관]/[보관 해제], UI-sd12 §3.2).
     * CAS-guarded like every other merge op.
     *
     * A durable `pr_wait` row is found here. A session-delivered external row
     * lives only in the registry overlay this store cannot see, so the caller
     * vouches for it with `overlay: true` (UI-8d8y) — without that a bead with
     * no durable row is `not_pr_wait`. A durable `external` row is one promoted
     * after its merge was observed, which [보관] no longer applies to.
     *
     * Shelving is ONE write: the record, the bead's merge-queue entry leaving
     * whatever its authority, and the cancellation of the review sessions that
     * entry dispatched — the same settlement [취소] performs, so the caller
     * stops their processes afterwards exactly as it does for a cancel. Whether
     * the driver currently holds the item is the caller's judgment, made
     * before this, as for [취소].
     *
     * Unshelving only drops the record; the next enrolment pass re-judges the
     * row. Setting the value a row already has is `ok:false` with no reason.
     *
     * `released_pr_url` makes the unshelving a decision about that PR
     * (UI-yvny §3), so a marked issue does not shelve it again. The caller has
     * confirmed that it is the PR the person saw. A shelf lifted for another
     * reason, such as a revival, names none. [보관] takes the decision back.
     *
     * @param {string} workspace
     * @param {{ expected_revision: number, bead_id: string, on: boolean, overlay?: boolean, released_pr_url?: string }} input
     * @returns {QueueOpResult}
     */
    setMergeShelved(workspace, input) {
      const { expected_revision, bead_id, on, released_pr_url } = input;
      const overlay = input.overlay === true;
      /** @type {string|null} */
      let reason = null;
      /** @type {string[]} */
      let cancelled_attempt_ids = [];
      const result = applyMutation(workspace, expected_revision, (next) => {
        if (typeof bead_id !== 'string' || bead_id.length === 0) {
          return false;
        }
        if (on !== true) {
          if (!isMergeShelved(next, bead_id)) {
            return false;
          }
          delete next.merge_shelved[bead_id];
          if (released_pr_url) {
            next.merge_released ??= {};
            next.merge_released[bead_id] = {
              pr_url: released_pr_url,
              at: now()
            };
          }
          return true;
        }
        const row = next.pr_wait.find((entry) => entry.bead_id === bead_id);
        if (!row && !overlay) {
          reason = 'not_pr_wait';
          return false;
        }
        if (row && row.external === true) {
          reason = 'external';
          return false;
        }
        if (isMergeShelved(next, bead_id)) {
          return false;
        }
        if (next.direct_merges?.[bead_id]?.state === 'calling') {
          return false;
        }
        const intent = next.completion_intents[bead_id];
        if (
          intent?.phase === 'merging' &&
          next.merge_queue.some(
            (entry) => entry.bead_id === bead_id && entry.authority?.direct
          )
        ) {
          intent.phase = 'paused';
          intent.active_op = null;
        }
        delete next.merge_released?.[bead_id];
        cancelled_attempt_ids = shelveMerge(next, bead_id, { at: now() });
        return true;
      });
      if (!result.ok) {
        return {
          ...result,
          ...(reason === null ? {} : { reason }),
          cancelled_attempt_ids: []
        };
      }
      return { ...result, cancelled_attempt_ids };
    },

    /**
     * Shelve a PR whose merge the user still has to decide (UI-yvny §3), with
     * everything [보관] does. Poller-owned (no CAS). A shelf, a release of this
     * PR and a merge somebody asked for all stand; a release of another PR of
     * the bead is over. A completion root in the middle of its merge turn is
     * left to the check right before the send, which reads the issue again.
     *
     * A queued row leaves by the rules of {@link standAside}, so its commit
     * comes back once the person left the PR to automatic merge.
     *
     * @param {string} workspace
     * @param {{ bead_id: string, pr_url: string, overlay?: boolean }} input
     * `overlay` vouches for a session-delivered row, as in `setMergeShelved`.
     * @returns {QueueOpResult & { cancelled_attempt_ids: string[] }}
     */
    shelveForMergeDecision(workspace, input) {
      const { bead_id, pr_url } = input;
      /** @type {string[]} */
      let cancelled_attempt_ids = [];
      const result = applyUnconditional(workspace, (next) => {
        const row = next.pr_wait.find((entry) => entry.bead_id === bead_id);
        const intent = next.completion_intents[bead_id];
        if (
          (row ? row.external === true : input.overlay !== true) ||
          isMergeShelved(next, bead_id) ||
          samePullRequest(next.merge_released?.[bead_id]?.pr_url, pr_url) ||
          mergeRequestAlive(next, bead_id, pr_url) ||
          (intent?.phase === 'merging' &&
            next.merge_queue.some((entry) => entry.bead_id === bead_id))
        ) {
          return false;
        }
        delete next.merge_released?.[bead_id];
        standAside(next, bead_id);
        cancelled_attempt_ids = shelveMerge(next, bead_id, {
          at: now(),
          source: 'merge_decision'
        });
        return true;
      });
      return { ...result, cancelled_attempt_ids };
    },

    /**
     * Lift the shelf of a PR whose issue asks for no decision any more
     * (UI-yvny §3). A person's own shelf stays. The caller holds the bead's
     * defer lock and has read that the bead is not deferred.
     *
     * @param {string} workspace
     * @param {string} bead_id
     * @returns {QueueOpResult}
     */
    liftMergeDecisionShelf(workspace, bead_id) {
      return applyUnconditional(workspace, (next) => {
        if (next.merge_shelved[bead_id]?.source !== 'merge_decision') {
          return false;
        }
        delete next.merge_shelved[bead_id];
        return true;
      });
    },

    /**
     * Drop the shelf records of beads bd now reads as `closed` (UI-8d8y). A
     * shelved session-delivered external row has no durable row whose lane exit
     * could take the record with it, and `closed` is the status it does not
     * come back from as the same PR wait. Leaving the overlay is not enough: a
     * session that takes the bead back to `in_progress` for a base sync is
     * exactly when the shelf has to hold.
     *
     * A bead still in durable `pr_wait` keeps its record whatever bd says — that
     * row's own lane exit owns it (UI-sd12 §3.1). A bead absent from `statuses`
     * is left alone: an unread status moves nothing. Scheduler-owned (no CAS).
     *
     * @param {string} workspace
     * @param {Record<string, string>} statuses - Bead id → bd status, from ONE
     * scan.
     * @returns {QueueOpResult}
     */
    dropClosedMergeShelves(workspace, statuses) {
      return applyUnconditional(workspace, (next) => {
        let dropped = false;
        for (const bead_id of Object.keys(next.merge_shelved)) {
          if (
            statuses[bead_id] !== 'closed' ||
            next.pr_wait.some((entry) => entry.bead_id === bead_id)
          ) {
            continue;
          }
          delete next.merge_shelved[bead_id];
          dropped = true;
        }
        return dropped;
      });
    },

    /**
     * Retire the durable `pr_wait` row of a bead bd closed while its PR was
     * not merged (UI-26du). The caller proves that order: it read `closed`
     * BEFORE it observed the PR as OPEN, CLOSED-unmerged, or absent. Nothing
     * else can take such a row out — the poller acts only on MERGED — so its
     * seat and shelf would stay forever. The row leaves through the ordinary
     * lane exit, which drops the shelf, merge turn, and auto-merge exclusion
     * with it; it does not enter `done`, which records a merged PR.
     *
     * Refused while anything still works on the row: a started post-merge
     * cleanup (`cleanup_cursor`/`merge_sha`), a recorded cleanup failure, a
     * merge-queue turn, an active discard, an unfinished completion saga, or
     * a non-terminal attempt other than a `paused` record a later attempt
     * already resumed. Scheduler-owned (no CAS).
     *
     * @param {string} workspace
     * @param {string} bead_id
     * @returns {QueueOpResult}
     */
    retireClosedPrWait(workspace, bead_id) {
      return applyUnconditional(workspace, (next) => {
        const row = next.pr_wait.find((entry) => entry.bead_id === bead_id);
        if (
          !row ||
          row.external === true ||
          row.cleanup_cursor !== null ||
          row.merge_sha !== null ||
          next.cleanup_failed[bead_id] ||
          next.merge_queue.some((entry) => entry.bead_id === bead_id) ||
          (next.completion_intents[bead_id] &&
            !isFinishedCompletionIntent(next.completion_intents[bead_id])) ||
          Object.values(next.discard_operations).some(
            (operation) =>
              operation.bead_id === bead_id && discardOperationActive(operation)
          ) ||
          Object.values(next.attempts).some(
            (attempt) =>
              attempt.bead_id === bead_id &&
              !TERMINAL_ATTEMPT_STATUSES.has(String(attempt.status)) &&
              !(
                attempt.status === 'paused' &&
                Object.values(next.attempts).some(
                  (child) => child.resumed_from === attempt.attempt_id
                )
              )
          )
        ) {
          return false;
        }
        removeFromLanes(next, bead_id);
        settleFollowup(next, bead_id, 'cancelled');
        removeVerifyRepairs(next, bead_id);
        return true;
      });
    },

    /**
     * Drop idle verify repair records, admission and legacy merge-click deploy
     * records (`reconcile`) of beads bd reads as `closed` (UI-26du), and the
     * open merge sends, merge releases and merge returns of those no longer
     * waiting on a PR. A bead absent from `statuses` keeps its records. No
     * revision bump when nothing matched. Scheduler-owned (no CAS).
     *
     * @param {string} workspace
     * @param {Record<string, string>} statuses - Bead id → bd status, from ONE
     * scan.
     * @returns {QueueOpResult}
     */
    dropClosedRecords(workspace, statuses) {
      return applyUnconditional(workspace, (next) => {
        let dropped = false;
        for (const bead_id of Object.keys(next.admission)) {
          if (statuses[bead_id] === 'closed') {
            delete next.admission[bead_id];
            dropped = true;
          }
        }
        const legacy = /** @type {Record<string, unknown>} */ (next);
        const reconcile = legacy.reconcile;
        if (isRecord(reconcile)) {
          for (const bead_id of Object.keys(reconcile)) {
            if (statuses[bead_id] === 'closed') {
              delete reconcile[bead_id];
              dropped = true;
            }
          }
          if (dropped && Object.keys(reconcile).length === 0) {
            delete legacy.reconcile;
          }
        }
        for (const [pr_url, repair] of Object.entries(next.verify_repairs)) {
          if (statuses[repair.bead_id] === 'closed' && !repair.reservation) {
            delete next.verify_repairs[pr_url];
            dropped = true;
          }
        }
        for (const bead_id of Object.keys(next.attempt_failure_resumes)) {
          if (statuses[bead_id] === 'closed') {
            clearFailureResume(next, bead_id, true);
            dropped = true;
          }
        }
        for (const { bead_id } of Object.values(next.merge_sends ?? {})) {
          if (
            statuses[bead_id] === 'closed' &&
            !next.pr_wait.some((entry) => entry.bead_id === bead_id)
          ) {
            dropped = dropMergeSends(next, bead_id) || dropped;
          }
        }
        for (const records of [next.merge_released, next.merge_returns]) {
          for (const bead_id of Object.keys(records ?? {})) {
            if (
              statuses[bead_id] === 'closed' &&
              !next.pr_wait.some((entry) => entry.bead_id === bead_id)
            ) {
              delete records?.[bead_id];
              dropped = true;
            }
          }
        }
        return dropped;
      });
    },

    /**
     * Count one consumed conflict-resolution round against a queued item
     * (UI-5v7d §2 step 3). Driver-owned (no CAS) and durable: the cap it feeds
     * has to hold across the restart a deploy causes.
     *
     * @param {string} workspace
     * @param {string} bead_id
     * @returns {QueueOpResult}
     */
    bumpResolutionRound(workspace, bead_id) {
      return applyUnconditional(workspace, (next) => {
        const entry = next.merge_queue.find((e) => e.bead_id === bead_id);
        if (!entry) {
          return false;
        }
        entry.resolution_rounds += 1;
        return true;
      });
    },

    /**
     * Drop cached in-memory state (test hook — forces the next access to
     * cold-load from disk, exercising the restart path).
     */
    __clearCacheForTest() {
      cache.clear();
      profile_revisions.clear();
      load_failures.clear();
      repair_lane_retirements.clear();
      retired_kind_attempts.clear();
      provider_holds.__clearCacheForTest();
    }
  };
}
