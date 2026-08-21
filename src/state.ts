import { limitMatches } from './policy.js';
import type { AgentAction, PolicyLimit, SessionSnapshot } from './types.js';

/**
 * Outcome of testing an action against the session limits.
 *
 * When nothing blocks, capacity is already reserved and the caller MUST call
 * exactly one of `commit` or `rollback`. Reserving up front rather than
 * counting after the decision closes a race: `evaluate` awaits the semantic
 * evaluator between the check and the record, so two concurrent calls could
 * both pass a `maxCount: 1` check before either had counted. A security control
 * that fails open under concurrency is not a control.
 */
export type LimitVerdict =
  | { blocked: PolicyLimit; reason: string }
  | { blocked: null; commit(): void; rollback(): void };

/**
 * Per-session counters and markers.
 *
 * A guard instance owns exactly one of these, so **a guard instance is the
 * session boundary**. Reuse one guard for a whole agent run; call `reset()`
 * between runs. Constructing a fresh guard per action silently disables every
 * limit -- there is no way for the SDK to detect that, so it is called out here
 * and in THREAT_MODEL.md.
 */
export class SessionState {
  private readonly limits: readonly PolicyLimit[];
  private readonly counts = new Map<string, number>();
  private readonly markers = new Set<string>();
  /**
   * Bumped by `reset`. A reservation taken before a reset belongs to the old
   * session, so settling it must not write into the new one -- otherwise a
   * marker set by an action that was in flight during `reset` survives it, and
   * the caller does not actually get the clean session they asked for.
   */
  private generation = 0;

  constructor(limits: readonly PolicyLimit[] = []) {
    this.limits = limits;
  }

  /** Test an action against every limit, reserving capacity when it passes. */
  admit(action: AgentAction): LimitVerdict {
    const matched = this.limits.filter((limit) => limitMatches(limit, action));

    for (const limit of matched) {
      const marker = (limit.blockedAfter ?? []).find((name) => this.markers.has(name));
      if (marker !== undefined) {
        return {
          blocked: limit,
          reason: `Blocked by limit "${limit.id}": marker "${marker}" is already set for this session.`,
        };
      }
      if (limit.maxCount !== undefined && (this.counts.get(limit.id) ?? 0) >= limit.maxCount) {
        return {
          blocked: limit,
          reason: `Blocked by limit "${limit.id}": already allowed ${limit.maxCount} matching action(s) this session.`,
        };
      }
    }

    for (const limit of matched) {
      this.counts.set(limit.id, (this.counts.get(limit.id) ?? 0) + 1);
    }

    let settled = false;
    const generation = this.generation;
    return {
      blocked: null,
      commit: () => {
        if (settled || generation !== this.generation) return;
        settled = true;
        // Markers are recorded only once the action is actually allowed: a read
        // that was blocked never saw the untrusted content, so it cannot taint.
        for (const limit of matched) {
          for (const marker of limit.marks ?? []) this.markers.add(marker);
        }
      },
      rollback: () => {
        if (settled || generation !== this.generation) return;
        settled = true;
        for (const limit of matched) {
          const count = this.counts.get(limit.id) ?? 0;
          if (count <= 1) this.counts.delete(limit.id);
          else this.counts.set(limit.id, count - 1);
        }
      },
    };
  }

  /** Record a marker directly. Hosts use this to seed taint the guard cannot observe. */
  mark(marker: string): void {
    if (typeof marker !== 'string' || marker.trim() === '') {
      throw new TypeError('A marker must be a non-empty string.');
    }
    this.markers.add(marker);
  }

  snapshot(): SessionSnapshot {
    return Object.freeze({
      counts: Object.freeze(Object.fromEntries(this.counts)),
      markers: Object.freeze([...this.markers]),
    });
  }

  reset(): void {
    this.counts.clear();
    this.markers.clear();
    this.generation += 1;
  }
}
