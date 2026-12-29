import type { DB } from "./db.ts";

/**
 * Agents report the assistant turns of the WHOLE transcript every time a
 * session ends. A resumed session keeps its id and transcript, so each end
 * repeats all earlier turns. `events.session_turns` keeps the count as reported;
 * `events.turns` holds only what that end added, so sums over events are right.
 */
export function reportsSessionTurns(event: {
  event_type: string;
  session_id?: string | null;
}): boolean {
  return (
    event.event_type === "session_end" &&
    Boolean(event.session_id) &&
    !event.session_id!.startsWith("scan:")
  );
}

/**
 * Recompute `turns` for every end of one session, and the project totals that
 * include them. Works from the reported counts in time order, so events that
 * arrive late (outbox) or twice still land right. Run inside a transaction.
 */
export function recountSession(
  db: DB,
  userId: number,
  sessionId: string,
): void {
  const ends = db
    .prepare(
      `SELECT e.id, e.project_id, e.turns, e.session_turns
       FROM events e JOIN projects p ON p.id = e.project_id
       WHERE p.user_id = ? AND e.session_id = ? AND e.session_turns IS NOT NULL
       ORDER BY julianday(e.ts), e.id`,
    )
    .all(userId, sessionId) as {
    id: number;
    project_id: number;
    turns: number;
    session_turns: number;
  }[];
  const setTurns = db.prepare("UPDATE events SET turns = ? WHERE id = ?");
  const addTotal = db.prepare(
    "UPDATE projects SET total_turns = total_turns + ? WHERE id = ?",
  );

  let counted = 0;
  for (const end of ends) {
    const turns = Math.max(0, end.session_turns - counted);
    counted += turns;
    if (turns === end.turns) continue;
    setTurns.run(turns, end.id);
    addTotal.run(turns - end.turns, end.project_id);
  }
}

/**
 * Add `events.session_turns` to databases created before it existed and correct
 * their double-counted turns. The old values stay in `session_turns`.
 */
export function migrateSessionTurns(db: DB): void {
  const columns = db.pragma("table_info(events)") as { name: string }[];
  if (columns.some((c) => c.name === "session_turns")) return;

  db.transaction(() => {
    db.exec("ALTER TABLE events ADD COLUMN session_turns INTEGER");
    db.exec(
      `UPDATE events SET session_turns = turns
       WHERE event_type = 'session_end' AND session_id IS NOT NULL
         AND session_id <> '' AND session_id NOT LIKE 'scan:%'`,
    );
    const repeated = db
      .prepare(
        `SELECT p.user_id AS userId, e.session_id AS sessionId
         FROM events e JOIN projects p ON p.id = e.project_id
         WHERE e.session_turns IS NOT NULL
         GROUP BY p.user_id, e.session_id HAVING COUNT(*) > 1`,
      )
      .all() as { userId: number; sessionId: string }[];
    for (const s of repeated) recountSession(db, s.userId, s.sessionId);
    if (repeated.length > 0) {
      console.log(
        `[gph-server] corrected turns of ${repeated.length} resumed session(s)`,
      );
    }
  })();
}
