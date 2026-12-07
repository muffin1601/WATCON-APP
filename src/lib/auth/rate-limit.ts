/** Sliding-window rate limiter (Firestore, shared by every app instance). See `lib/firebase/rate-limit.ts`. */
export { clearRateLimit, isRateLimited, recordRateLimitHit, reserveAttempt } from "@/lib/firebase/rate-limit";
