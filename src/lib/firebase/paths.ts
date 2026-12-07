/**
 * Firestore layout — the single source of truth for collection names and document ids.
 * Full mapping and rationale: docs/firebase-migration/DATA-MAPPING.md.
 *
 * Every business document lives under its organization: `orgs/{orgId}/<collection>/{id}`.
 * The org in the PATH (not just a field) makes tenant isolation structural — a query can
 * never return another org's rows by forgetting a `where`.
 */
export const COL = {
  // identity & settings
  users: "users",
  roles: "roles",
  /** Server-side session registry (one doc per signed-in device; Batch 2). */
  sessions: "sessions",
  settings: "settings",
  counters: "counters",
  uniques: "uniques",
  idempotency: "idempotency",
  auditLog: "auditLog",
  notifications: "notifications",
  // masters
  departments: "departments",
  projects: "projects",
  parties: "parties",
  items: "items",
  brands: "brands",
  itemBrands: "itemBrands",
  locations: "locations",
  paymentTermTemplates: "paymentTermTemplates",
  // work
  tasks: "tasks",
  /** Append-only task history, org-level so project / dashboard timelines are one indexed query. */
  taskActivity: "taskActivity",
  // stock
  stockBalances: "stockBalances",
  stockMovements: "stockMovements",
  stockReservations: "stockReservations",
  stockCounts: "stockCounts",
  /**
   * Batch 3 read model, one doc per project × item–brand (`{projectId}__{itemBrandId}`): the
   * material that reached / left the project, kept in the SAME transaction as every movement,
   * challan and receipt. Replaces the SQL aggregations over the ledger used by planning, the
   * Sales-Order authority check and delivery tracking.
   */
  projectMaterial: "projectMaterial",
  // planning / procurement
  requirements: "requirements",
  purchaseRequisitions: "purchaseRequisitions",
  rfqs: "rfqs",
  supplierQuotations: "supplierQuotations",
  purchaseOrders: "purchaseOrders",
  /** PO amendment snapshots (PoRevision). */
  poRevisions: "poRevisions",
  grns: "grns",
  challans: "challans",
  supplierBills: "supplierBills",
  // sales / billing
  clientQuotations: "clientQuotations",
  /** Client quotation revision snapshots. */
  quotationRevisions: "quotationRevisions",
  clientPos: "clientPos",
  /** Client PO revision / variation snapshots. */
  clientPoRevisions: "clientPoRevisions",
  salesOrders: "salesOrders",
  /** SoAmendmentRequest (org-level so pending requests are one indexed query). */
  soAmendments: "soAmendments",
  raBills: "raBills",
  invoiceRecords: "invoiceRecords",
  payments: "payments",
  paymentAllocations: "paymentAllocations",
  adjustmentNotes: "adjustmentNotes",
  // files
  attachments: "attachments",
  /** Batch 5: one doc per direct-to-Storage upload (OPEN → COMPLETED / REJECTED / EXPIRED). */
  uploadSessions: "uploadSessions",
  /** Batch 5: one doc per background-job run (`{job}__{period}`) — makes scheduled jobs idempotent. */
  jobRuns: "jobRuns",
  // read models (pre-computed for fast screens)
  summaries: "summaries",
} as const;

export type CollectionName = (typeof COL)[keyof typeof COL];

/**
 * Top-level (not per-org) collections — needed BEFORE the organisation is known (sign-in).
 * They hold no business data: `logins` maps a username / email to {uid, orgId};
 * `rateLimits` holds sliding-window attempt timestamps keyed by a SHA-256 of the limit key.
 */
/** Subcollections (append-only histories under their parent document). */
export const SUB = { taskComments: "comments", projectStatusUpdates: "statusUpdates" } as const;

export const TOP = { logins: "logins", rateLimits: "rateLimits", system: "system" } as const;

/** Ids we generate are Firestore auto-ids or these deterministic keys — never user input. */
const SAFE_ID = /^[A-Za-z0-9_-]{1,200}$/;
function seg(part: string): string {
  if (!SAFE_ID.test(part)) throw new Error("Invalid Firestore id segment");
  return part;
}

export const orgPath = (orgId: string) => `orgs/${seg(orgId)}`;
export const colPath = (orgId: string, col: CollectionName) => `${orgPath(orgId)}/${col}`;
export const docPath = (orgId: string, col: CollectionName, id: string) => `${colPath(orgId, col)}/${seg(id)}`;

/** Deterministic ids (uniqueness + idempotency enforced by "create fails if it exists"). */
export const ids = {
  /** One balance row per item-brand per location — replaces UNIQUE(item_brand_id, location_id). */
  stockBalance: (itemBrandId: string, locationId: string) => `${seg(itemBrandId)}__${seg(locationId)}`,
  /** Document number counter, e.g. PO + "2026-27". */
  counter: (docType: string, fiscalYear: string) => `${seg(docType)}__${seg(fiscalYear)}`,
  /** Summary read-model doc, e.g. summaries/project__{projectId}. */
  summary: (kind: "project" | "salesOrder" | "purchaseOrder" | "dashboard", id: string) => `${kind}__${seg(id)}`,
  /** Project × item–brand material read model (Batch 3). */
  projectMaterial: (projectId: string, itemBrandId: string) => `${seg(projectId)}__${seg(itemBrandId)}`,
};

/**
 * Uniqueness guard id for values that are not document ids (e.g. invoice number per FY,
 * case-insensitive). Hex-encoded so any text is a valid, collision-free id.
 */
export function uniqueKey(kind: string, ...parts: string[]): string {
  // Each part is hex-encoded on its own and joined with "_" (never a hex digit), so
  // ("A|B","C") and ("A","B|C") can never produce the same id.
  const hex = (s: string) => Array.from(new TextEncoder().encode(s.trim().toUpperCase()), (b) => b.toString(16).padStart(2, "0")).join("");
  const id = [seg(kind), ...parts.map(hex)].join("_");
  if (id.length > 1400) throw new Error("Unique key too long");
  return id;
}

/** Cloud Storage object path for an attachment (private bucket; server-generated parts only). */
export function attachmentObjectPath(orgId: string, entityType: string, entityId: string, attachmentId: string): string {
  return `orgs/${seg(orgId)}/attachments/${seg(entityType)}/${seg(entityId)}/${seg(attachmentId)}`;
}

/** Cached image thumbnail of an image attachment (generated on first request; derived data, safe to delete). */
export function thumbObjectPath(orgId: string, attachmentId: string): string {
  return `orgs/${seg(orgId)}/thumbs/${seg(attachmentId)}.webp`;
}

/** Company logo / signature / stamp (content-addressed: a changed image is a new object, the old one is kept). */
export function brandingObjectPath(orgId: string, kind: "logo" | "signature" | "stamp", sha256: string): string {
  return `orgs/${seg(orgId)}/branding/${kind}-${seg(sha256.slice(0, 32))}`;
}
