// The task state machine. This is the single source of truth for which
// status changes are legal. Every status write goes through
// `assertTransition` (see src/db/tasks.ts), so illegal jumps fail loudly.
//
//   QUEUED ──(dependencies committed)──► READY
//   READY ──► RUNNING ──► VERIFYING ──pass──► REVIEW_READY ──commit──► COMMITTED ──push──► PUSHED
//               │  ▲          │                     │  │                 ▲
//               │  │          │                     │  └─done─► DONE ─commit (any time)
//               │  │          └─fail─► REPAIRING ─┐  └─reject─► READY   (DONE can be rejected too)
//               │  └──────────────────────────────┘
//               ├─blocked command─► NEEDS_APPROVAL ──(all decided)──► READY
//               └─problem─► BLOCKED ──retry──► READY (or VERIFYING / QUEUED)
//   BLOCKED (verify_manual / verify_unconfirmed) ──orca verify──► VERIFYING
//                                               ──orca skip-verify──► REVIEW_READY
//   REVIEW_READY / DONE / COMMITTED ──its dependent starts in the same worktree──► CONTINUED
//   REVIEW_READY ──orca recheck (you edited it after the evidence)──► VERIFYING
//   REVIEW_READY / DONE ──next-PR work moved onto a new base (scheduler/stack.ts)──► VERIFYING
//
// DONE: you reviewed it and are finished with it, without a commit (a step
// of a bigger feature, or work you keep uncommitted). Its changes stay in
// the worktree; commit and push stay possible, and `orca clean` removes it.
// COMMITTED ──done──► DONE too: you pushed or merged the commit yourself, so
// orca has nothing left to do (no further commit, reject or push).
//
// CANCELED and FAILED can be reached from any non-terminal state.

export const TASK_STATUSES = [
  'QUEUED', // waiting on dependencies (Phase 2)
  'READY', // waiting for a scheduler slot (fresh start, or resume with feedback)
  'RUNNING', // an agent process is working on it
  'NEEDS_APPROVAL', // agent asked for commands the policy did not allow; human decides
  'VERIFYING', // orca is running the project's verification commands
  'REPAIRING', // verification failed, or the reviewer found something (evidence.review_fixes); waiting for a slot to resume the agent with it
  'REVIEW_READY', // verified; human reviews the diff
  'DONE', // human finished reviewing it, no commit (yet); work stays in the worktree
  'COMMITTED', // human wrote the commit message; orca committed
  'PUSHED', // human confirmed branch; orca pushed
  'BLOCKED', // needs a human decision (see blocked_reason)
  'FAILED', // given up
  'CANCELED', // stopped by the human
  'CONTINUED', // its dependent took over its worktree and branch (continued_in) and carries the work on
] as const;

export type TaskStatus = (typeof TASK_STATUSES)[number];

/** Dependency states that let a dependent task start. */
export const DEPENDENCY_DONE: readonly TaskStatus[] = ['COMMITTED', 'PUSHED'];

/** States in which the scheduler may start an agent run. */
export const SCHEDULABLE: readonly TaskStatus[] = ['READY', 'REPAIRING'];

/** States that occupy a concurrency slot. */
export const ACTIVE: readonly TaskStatus[] = ['RUNNING', 'VERIFYING'];

/** States after which the task never changes again (except cleanup). */
export const TERMINAL: readonly TaskStatus[] = ['PUSHED', 'FAILED', 'CANCELED', 'CONTINUED'];

/** Finished as far as lists and cleanup are concerned (DONE can still be committed). */
export const FINISHED: readonly TaskStatus[] = [...TERMINAL, 'DONE'];

/** States in which the human has to do something. */
export const WAITING_ON_HUMAN: readonly TaskStatus[] = ['NEEDS_APPROVAL', 'REVIEW_READY', 'BLOCKED', 'COMMITTED'];

const TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
  QUEUED: ['READY', 'BLOCKED'],
  READY: ['RUNNING'],
  RUNNING: ['VERIFYING', 'NEEDS_APPROVAL', 'BLOCKED'],
  NEEDS_APPROVAL: ['READY'],
  VERIFYING: ['REVIEW_READY', 'REPAIRING', 'BLOCKED'],
  REPAIRING: ['RUNNING'],
  REVIEW_READY: ['COMMITTED', 'DONE', 'READY', 'CONTINUED', 'VERIFYING'],
  DONE: ['COMMITTED', 'READY', 'CONTINUED', 'VERIFYING'],
  COMMITTED: ['PUSHED', 'CONTINUED', 'DONE'],
  PUSHED: [],
  BLOCKED: ['READY', 'VERIFYING', 'QUEUED', 'REVIEW_READY'],
  FAILED: ['READY'],
  CANCELED: ['READY'],
  CONTINUED: [],
};

export function canTransition(from: TaskStatus, to: TaskStatus): boolean {
  if (to === 'CANCELED' || to === 'FAILED') return !TERMINAL.includes(from);
  return TRANSITIONS[from].includes(to);
}

export function assertTransition(from: TaskStatus, to: TaskStatus): void {
  if (!canTransition(from, to)) {
    throw new Error(`illegal task transition ${from} -> ${to}`);
  }
}

export function isTaskStatus(value: string): value is TaskStatus {
  return (TASK_STATUSES as readonly string[]).includes(value);
}
