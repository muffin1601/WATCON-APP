import "server-only";
import { adminDb } from "@/lib/firebase/admin";
import { COL } from "@/lib/firebase/paths";
import { col, nowTs, str, toDateReq } from "@/lib/firebase/store";
import type { Api } from "./service.types";

/** In-app notifications on Firestore (`orgs/{org}/notifications`, written by tasks in their transactions). */
const mine = (orgId: string, userId: string) => col(orgId, COL.notifications).where("userId", "==", userId);

export const listNotifications: Api["listNotifications"] = async (userId, organizationId) => {
  if (!organizationId) throw new Error("listNotifications needs the organization on Firestore");
  const [items, unread] = await Promise.all([mine(organizationId, userId).orderBy("createdAt", "desc").limit(15).get(), mine(organizationId, userId).where("readAt", "==", null).count().get()]);
  return {
    items: items.docs.map((d) => ({ id: d.id, userId, type: d.get("type") as string, title: d.get("title") as string, body: str(d.get("body")), link: str(d.get("link")), readAt: d.get("readAt") ? toDateReq(d.get("readAt")) : null, createdAt: toDateReq(d.get("createdAt")) })),
    unread: unread.data().count,
  };
};

export const markAllRead: Api["markAllRead"] = async (userId, organizationId) => {
  if (!organizationId) throw new Error("markAllRead needs the organization on Firestore");
  const snap = await mine(organizationId, userId).where("readAt", "==", null).limit(500).get();
  const batch = adminDb().batch();
  const at = nowTs();
  for (const d of snap.docs) batch.update(d.ref, { readAt: at });
  await batch.commit();
};
