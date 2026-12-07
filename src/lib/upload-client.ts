"use client";

/**
 * Browser side of an attachment upload (direct to Cloud Storage).
 *
 *   start (JSON) → PUT the bytes (XHR: real progress) → complete (server validates the stored file)
 *
 * Reliability
 *  - network errors, timeouts, 5xx / 408 / 429 are retried with exponential back-off (3 attempts);
 *  - a signed URL that expired mid-way restarts from `start` once;
 *  - `complete` is idempotent on the server, so a lost response can simply be repeated;
 *  - when the upload is abandoned the server is told, so no half-finished file lingers;
 *  - the file only counts as attached when `complete` succeeds — callers must wait for `ok: true`.
 */
export type UploadMeta = {
  entityType: string;
  entityId: string;
  category: string;
  description?: string | null;
  replacesId?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  accuracyM?: number | null;
  capturedAt?: string | null;
};

export type UploadOutcome = { ok: true; id: string; fileName: string } | { ok: false; error: string };

type Target = { sessionId: string; mode: "direct" | "proxy"; url: string; headers: Record<string, string>; maxBytes: number };
type Json = { ok?: boolean; error?: string; data?: unknown; fieldErrors?: Record<string, string> };

const EXT = /\.(pdf|jpe?g|png|webp|heic|xlsx|csv)$/i;
const TYPE = /^(application\/pdf|image\/(jpeg|png|webp|heic)|text\/csv|application\/vnd\.openxmlformats-officedocument\.spreadsheetml\.sheet)$/;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Quick client-side check so the user hears about a wrong file before any byte moves. The server re-checks the real bytes. */
export function checkFileLocally(file: File, maxBytes: number): string | null {
  if (file.size === 0) return `${file.name} is empty.`;
  if (file.size > maxBytes) return `${file.name} is larger than ${Math.round(maxBytes / 1048576)} MB.`;
  if (!TYPE.test(file.type) && !EXT.test(file.name)) return `${file.name}: only PDF, JPEG, PNG, WebP, HEIC, XLSX or CSV files are accepted.`;
  return null;
}

function xhrSend(method: string, url: string, body: XMLHttpRequestBodyInit | null, headers: Record<string, string>, onProgress: ((loaded: number, total: number) => void) | undefined, signal: AbortSignal | undefined): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(method, url);
    for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, v);
    xhr.timeout = 10 * 60 * 1000;
    if (onProgress) xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded, e.total);
    xhr.onload = () => resolve({ status: xhr.status, text: xhr.responseText });
    xhr.onerror = () => reject(new Error("network"));
    xhr.ontimeout = () => reject(new Error("timeout"));
    xhr.onabort = () => reject(new DOMException("aborted", "AbortError"));
    signal?.addEventListener("abort", () => xhr.abort(), { once: true });
    xhr.send(body);
  });
}

const retryable = (status: number) => status === 408 || status === 429 || status >= 500;
const parse = (text: string): Json => {
  try {
    return JSON.parse(text) as Json;
  } catch {
    return {};
  }
};

async function withRetry<T extends { status: number }>(run: () => Promise<T>, attempts: number, signal?: AbortSignal): Promise<T> {
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    if (signal?.aborted) throw new DOMException("aborted", "AbortError");
    try {
      const res = await run();
      if (!retryable(res.status) || i === attempts - 1) return res;
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") throw e;
      last = e;
      if (i === attempts - 1) throw e;
    }
    await wait(1000 * 2 ** i);
  }
  throw last ?? new Error("network");
}

export async function uploadAttachmentFile(file: File, meta: UploadMeta, opts: { onProgress?: (percent: number) => void; signal?: AbortSignal; attempts?: number } = {}): Promise<UploadOutcome> {
  const attempts = opts.attempts ?? 3;
  const progress = (loaded: number, total: number) => opts.onProgress?.(Math.min(99, Math.round((loaded / total) * 100)));
  const networkError = "Network problem — check the connection and retry. Nothing was attached.";
  let restarted = false;

  try {
    for (;;) {
      // 1. start
      const startRes = await withRetry(async () => {
        const r = await fetch("/api/attachments/uploads", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...meta, fileName: file.name, sizeBytes: file.size, declaredType: file.type }), signal: opts.signal });
        return { status: r.status, text: await r.text() };
      }, attempts, opts.signal);
      const start = parse(startRes.text);
      if (!start.ok) return { ok: false, error: start.fieldErrors?.file ?? start.error ?? "Upload could not be started." };
      const target = start.data as Target;

      // 2. send the bytes
      const sent = await withRetry(() => xhrSend("PUT", target.url, file, target.headers, progress, opts.signal), attempts, opts.signal);
      // 412: the object already exists (an earlier attempt landed) — `complete` verifies it.
      if (sent.status >= 400 && sent.status !== 412) {
        if (!restarted && (sent.status === 400 || sent.status === 403) && target.mode === "direct") {
          restarted = true; // signed URL expired / rejected: ask for a fresh one once
          void fetch(`/api/attachments/uploads/${target.sessionId}`, { method: "DELETE" }).catch(() => {});
          continue;
        }
        const body = parse(sent.text);
        void fetch(`/api/attachments/uploads/${target.sessionId}`, { method: "DELETE" }).catch(() => {});
        return { ok: false, error: body.error ?? `Upload failed (${sent.status}).` };
      }
      opts.onProgress?.(99);

      // 3. complete (idempotent → safe to repeat)
      const done = await withRetry(async () => {
        const r = await fetch(`/api/attachments/uploads/${target.sessionId}/complete`, { method: "POST", signal: opts.signal });
        return { status: r.status, text: await r.text() };
      }, attempts, opts.signal);
      const result = parse(done.text);
      if (result.ok) {
        opts.onProgress?.(100);
        const d = result.data as { id: string; fileName: string };
        return { ok: true, id: d.id, fileName: d.fileName };
      }
      if (result.fieldErrors?.upload === "missing" && !restarted) {
        restarted = true; // the object never landed: send it again
        continue;
      }
      return { ok: false, error: result.error ?? "The file could not be verified." };
    }
  } catch (e) {
    if (e instanceof DOMException && e.name === "AbortError") return { ok: false, error: "Upload cancelled." };
    return { ok: false, error: networkError };
  }
}
