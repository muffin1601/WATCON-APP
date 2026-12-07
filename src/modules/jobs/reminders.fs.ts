import "server-only";
import { COL } from "@/lib/firebase/paths";
import { col, nowTs } from "@/lib/firebase/store";

/**
 * Daily task reminders (Firebase backend). Business rule stays here, in the app's own code: an OPEN task
 * (TODO / IN_PROGRESS / BLOCKED) that is due today or overdue notifies its assignees and its owner — once a
 * day. Notification ids are deterministic (`rem_{task}_{user}_{day}`) and written with create(), so a retried
 * or duplicated run cannot notify anybody twice.
 */
const OPEN = ["TODO", "IN_PROGRESS", "BLOCKED"];

export async function sendTaskReminders(orgId: string, today: string): Promise<{ tasks: number; created: number; skipped: number }> {
  let tasks = 0;
  let created = 0;
  let skipped = 0;
  let last: FirebaseFirestore.QueryDocumentSnapshot | undefined;
  for (;;) {
    // Needs the (status, dueDate) index; null due dates never match the range.
    let q = col(orgId, COL.tasks).where("status", "in", OPEN).where("dueDate", "<=", today).orderBy("dueDate").limit(300);
    if (last) q = q.startAfter(last);
    const snap = await q.get();
    if (snap.empty) break;
    for (const t of snap.docs) {
      tasks++;
      const users = new Set<string>([...((t.get("assigneeIds") ?? []) as string[]), ...(t.get("ownerId") ? [t.get("ownerId") as string] : [])]);
      const overdue = (t.get("dueDate") as string) < today;
      await Promise.all(
        [...users].map(async (userId) => {
          try {
            await col(orgId, COL.notifications)
              .doc(`rem_${t.id}_${userId}_${today}`)
              .create({ userId, type: overdue ? "TASK_OVERDUE" : "TASK_DUE_TODAY", title: overdue ? "Task overdue" : "Task due today", body: `${t.get("code")} · ${t.get("title")}`, link: `/tasks/${t.id}`, readAt: null, createdAt: nowTs() });
            created++;
          } catch (e) {
            if ((e as { code?: number }).code === 6) skipped++; // ALREADY_EXISTS: reminded earlier today
            else throw e;
          }
        }),
      );
    }
    last = snap.docs[snap.docs.length - 1];
    if (snap.size < 300) break;
  }
  return { tasks, created, skipped };
}
