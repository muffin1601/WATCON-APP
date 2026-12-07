import "server-only";

/** Authentication entry point (Firebase Auth + Firestore). */
export * from "./service.shared";
export * from "./service.fs";
export type { RequestContext, SessionUser } from "./service.types";
