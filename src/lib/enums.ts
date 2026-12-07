/**
 * Domain enums (string unions + const maps). Plain TypeScript — no database client.
 * Values are stored as strings in Firestore.
 */

export const RoleKey = {
  SUPER_ADMIN: 'SUPER_ADMIN',
  ADMIN: 'ADMIN',
  USER: 'USER',
  PROJECT_MANAGER: 'PROJECT_MANAGER',
  SITE_ENGINEER: 'SITE_ENGINEER',
  PURCHASE: 'PURCHASE',
  STOREKEEPER: 'STOREKEEPER',
  ACCOUNTS: 'ACCOUNTS',
  VIEWER: 'VIEWER'
} as const

export type RoleKey = (typeof RoleKey)[keyof typeof RoleKey]


export const AccountStatus = {
  ACTIVE: 'ACTIVE',
  INACTIVE: 'INACTIVE'
} as const

export type AccountStatus = (typeof AccountStatus)[keyof typeof AccountStatus]


export const RecordStatus = {
  ACTIVE: 'ACTIVE',
  INACTIVE: 'INACTIVE'
} as const

export type RecordStatus = (typeof RecordStatus)[keyof typeof RecordStatus]


export const Priority = {
  LOW: 'LOW',
  MEDIUM: 'MEDIUM',
  HIGH: 'HIGH',
  CRITICAL: 'CRITICAL'
} as const

export type Priority = (typeof Priority)[keyof typeof Priority]


export const ProjectStatus = {
  PLANNING: 'PLANNING',
  ACTIVE: 'ACTIVE',
  ON_HOLD: 'ON_HOLD',
  COMPLETED: 'COMPLETED',
  CANCELLED: 'CANCELLED'
} as const

export type ProjectStatus = (typeof ProjectStatus)[keyof typeof ProjectStatus]


export const TaskStatus = {
  TODO: 'TODO',
  IN_PROGRESS: 'IN_PROGRESS',
  BLOCKED: 'BLOCKED',
  COMPLETED: 'COMPLETED',
  CANCELLED: 'CANCELLED'
} as const

export type TaskStatus = (typeof TaskStatus)[keyof typeof TaskStatus]


export const TaskActivityAction = {
  CREATED: 'CREATED',
  EDITED: 'EDITED',
  ASSIGNEES_CHANGED: 'ASSIGNEES_CHANGED',
  DEPARTMENTS_CHANGED: 'DEPARTMENTS_CHANGED',
  OWNER_CHANGED: 'OWNER_CHANGED',
  STATUS_CHANGED: 'STATUS_CHANGED',
  PROGRESS_CHANGED: 'PROGRESS_CHANGED',
  DUE_DATE_CHANGED: 'DUE_DATE_CHANGED',
  COMMENT_ADDED: 'COMMENT_ADDED',
  COMPLETED: 'COMPLETED',
  REOPENED: 'REOPENED'
} as const

export type TaskActivityAction = (typeof TaskActivityAction)[keyof typeof TaskActivityAction]


export const CodeScope = {
  PROJECT: 'PROJECT',
  TASK: 'TASK',
  DEPARTMENT: 'DEPARTMENT',
  EMPLOYEE: 'EMPLOYEE',
  ITEM: 'ITEM',
  BRAND: 'BRAND',
  STOCK_TXN: 'STOCK_TXN',
  PARTY: 'PARTY',
  LOCATION: 'LOCATION'
} as const

export type CodeScope = (typeof CodeScope)[keyof typeof CodeScope]


export const StockTxnType = {
  OPENING: 'OPENING',
  INWARD: 'INWARD',
  OUTWARD: 'OUTWARD',
  ADJUSTMENT: 'ADJUSTMENT',
  RECEIPT: 'RECEIPT',
  TRANSFER_OUT: 'TRANSFER_OUT',
  TRANSFER_IN: 'TRANSFER_IN',
  RETURN_TO_SUPPLIER: 'RETURN_TO_SUPPLIER',
  CLIENT_DELIVERY: 'CLIENT_DELIVERY',
  CONSUMPTION: 'CONSUMPTION',
  WRITE_OFF: 'WRITE_OFF',
  REVERSAL: 'REVERSAL'
} as const

export type StockTxnType = (typeof StockTxnType)[keyof typeof StockTxnType]


export const LocationType = {
  WAREHOUSE: 'WAREHOUSE',
  SITE: 'SITE',
  TRANSIT: 'TRANSIT',
  QUARANTINE: 'QUARANTINE'
} as const

export type LocationType = (typeof LocationType)[keyof typeof LocationType]


export const ReservationStatus = {
  ACTIVE: 'ACTIVE',
  RELEASED: 'RELEASED',
  FULFILLED: 'FULFILLED'
} as const

export type ReservationStatus = (typeof ReservationStatus)[keyof typeof ReservationStatus]


export const VerificationStatus = {
  PENDING: 'PENDING',
  VERIFIED: 'VERIFIED',
  REJECTED: 'REJECTED'
} as const

export type VerificationStatus = (typeof VerificationStatus)[keyof typeof VerificationStatus]


export const BillMatchMode = {
  TWO_WAY: 'TWO_WAY',
  THREE_WAY: 'THREE_WAY'
} as const

export type BillMatchMode = (typeof BillMatchMode)[keyof typeof BillMatchMode]


export const StockDirection = {
  IN: 'IN',
  OUT: 'OUT'
} as const

export type StockDirection = (typeof StockDirection)[keyof typeof StockDirection]


export const RequirementStatus = {
  OPEN: 'OPEN',
  CLOSED: 'CLOSED',
  CANCELLED: 'CANCELLED'
} as const

export type RequirementStatus = (typeof RequirementStatus)[keyof typeof RequirementStatus]


export const PrStatus = {
  DRAFT: 'DRAFT',
  SUBMITTED: 'SUBMITTED',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
  PARTIALLY_ORDERED: 'PARTIALLY_ORDERED',
  ORDERED: 'ORDERED',
  CLOSED: 'CLOSED',
  CANCELLED: 'CANCELLED'
} as const

export type PrStatus = (typeof PrStatus)[keyof typeof PrStatus]


export const RfqStatus = {
  DRAFT: 'DRAFT',
  SENT: 'SENT',
  RESPONSES_IN: 'RESPONSES_IN',
  AWARD_PENDING: 'AWARD_PENDING',
  AWARDED: 'AWARDED',
  CLOSED: 'CLOSED',
  CANCELLED: 'CANCELLED'
} as const

export type RfqStatus = (typeof RfqStatus)[keyof typeof RfqStatus]


export const QuotationStatus = {
  RECEIVED: 'RECEIVED',
  SUPERSEDED: 'SUPERSEDED',
  AWARDED: 'AWARDED',
  REJECTED: 'REJECTED'
} as const

export type QuotationStatus = (typeof QuotationStatus)[keyof typeof QuotationStatus]


export const PoStatus = {
  DRAFT: 'DRAFT',
  PENDING_APPROVAL: 'PENDING_APPROVAL',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
  SENT: 'SENT',
  ACKNOWLEDGED: 'ACKNOWLEDGED',
  PARTIALLY_RECEIVED: 'PARTIALLY_RECEIVED',
  FULLY_RECEIVED: 'FULLY_RECEIVED',
  CLOSED: 'CLOSED',
  CANCELLED: 'CANCELLED'
} as const

export type PoStatus = (typeof PoStatus)[keyof typeof PoStatus]


export const TaxMode = {
  INTRA: 'INTRA',
  INTER: 'INTER'
} as const

export type TaxMode = (typeof TaxMode)[keyof typeof TaxMode]


export const ChallanType = {
  ISSUE_TO_SITE: 'ISSUE_TO_SITE',
  SITE_TO_SITE: 'SITE_TO_SITE',
  RETURN_TO_STORE: 'RETURN_TO_STORE',
  RETURN_TO_SUPPLIER: 'RETURN_TO_SUPPLIER',
  CLIENT_DELIVERY: 'CLIENT_DELIVERY'
} as const

export type ChallanType = (typeof ChallanType)[keyof typeof ChallanType]


export const ChallanStatus = {
  DRAFT: 'DRAFT',
  DISPATCHED: 'DISPATCHED',
  PARTIALLY_RECEIVED: 'PARTIALLY_RECEIVED',
  RECEIVED: 'RECEIVED',
  DELIVERED: 'DELIVERED',
  CLOSED: 'CLOSED',
  CANCELLED: 'CANCELLED'
} as const

export type ChallanStatus = (typeof ChallanStatus)[keyof typeof ChallanStatus]


export const GrnStatus = {
  DRAFT: 'DRAFT',
  SUBMITTED: 'SUBMITTED',
  POSTED: 'POSTED',
  REJECTED: 'REJECTED',
  CANCELLED: 'CANCELLED',
  REVERSED: 'REVERSED'
} as const

export type GrnStatus = (typeof GrnStatus)[keyof typeof GrnStatus]


export const BillStatus = {
  DRAFT: 'DRAFT',
  PENDING_APPROVAL: 'PENDING_APPROVAL',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
  PARTIALLY_PAID: 'PARTIALLY_PAID',
  PAID: 'PAID',
  CANCELLED: 'CANCELLED'
} as const

export type BillStatus = (typeof BillStatus)[keyof typeof BillStatus]


export const MatchStatus = {
  NOT_MATCHED: 'NOT_MATCHED',
  MATCHED: 'MATCHED',
  EXCEPTION: 'EXCEPTION'
} as const

export type MatchStatus = (typeof MatchStatus)[keyof typeof MatchStatus]


export const PaymentDirection = {
  OUT: 'OUT',
  IN: 'IN'
} as const

export type PaymentDirection = (typeof PaymentDirection)[keyof typeof PaymentDirection]


export const PaymentMode = {
  BANK_TRANSFER: 'BANK_TRANSFER',
  CHEQUE: 'CHEQUE',
  UPI: 'UPI',
  CASH: 'CASH',
  CARD: 'CARD',
  OTHER: 'OTHER'
} as const

export type PaymentMode = (typeof PaymentMode)[keyof typeof PaymentMode]


export const PaymentStatus = {
  POSTED: 'POSTED',
  CANCELLED: 'CANCELLED'
} as const

export type PaymentStatus = (typeof PaymentStatus)[keyof typeof PaymentStatus]


export const NoteType = {
  CREDIT: 'CREDIT',
  DEBIT: 'DEBIT'
} as const

export type NoteType = (typeof NoteType)[keyof typeof NoteType]


export const PartyRole = {
  SUPPLIER: 'SUPPLIER',
  CLIENT: 'CLIENT'
} as const

export type PartyRole = (typeof PartyRole)[keyof typeof PartyRole]


export const NoteStatus = {
  DRAFT: 'DRAFT',
  APPROVED: 'APPROVED',
  CANCELLED: 'CANCELLED'
} as const

export type NoteStatus = (typeof NoteStatus)[keyof typeof NoteStatus]


export const ContractStatus = {
  DRAFT: 'DRAFT',
  PENDING_APPROVAL: 'PENDING_APPROVAL',
  ACTIVE: 'ACTIVE',
  REJECTED: 'REJECTED',
  COMPLETED: 'COMPLETED',
  CLOSED: 'CLOSED',
  CANCELLED: 'CANCELLED'
} as const

export type ContractStatus = (typeof ContractStatus)[keyof typeof ContractStatus]


export const SoStatus = {
  DRAFT: 'DRAFT',
  PENDING_APPROVAL: 'PENDING_APPROVAL',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
  PARTIALLY_FULFILLED: 'PARTIALLY_FULFILLED',
  FULFILLED: 'FULFILLED',
  CLOSED: 'CLOSED',
  CANCELLED: 'CANCELLED'
} as const

export type SoStatus = (typeof SoStatus)[keyof typeof SoStatus]


export const RaBillStatus = {
  DRAFT: 'DRAFT',
  INTERNAL_REVIEW: 'INTERNAL_REVIEW',
  SUBMITTED: 'SUBMITTED',
  CLIENT_CERTIFIED: 'CLIENT_CERTIFIED',
  DISPUTED: 'DISPUTED',
  INVOICED: 'INVOICED',
  PARTIALLY_PAID: 'PARTIALLY_PAID',
  PAID: 'PAID',
  CANCELLED: 'CANCELLED'
} as const

export type RaBillStatus = (typeof RaBillStatus)[keyof typeof RaBillStatus]


export const InvoiceStatus = {
  DRAFT: 'DRAFT',
  ISSUED: 'ISSUED',
  PARTIALLY_PAID: 'PARTIALLY_PAID',
  PAID: 'PAID',
  CANCELLED: 'CANCELLED'
} as const

export type InvoiceStatus = (typeof InvoiceStatus)[keyof typeof InvoiceStatus]


export const StockCountStatus = {
  DRAFT: 'DRAFT',
  POSTED: 'POSTED',
  CANCELLED: 'CANCELLED'
} as const

export type StockCountStatus = (typeof StockCountStatus)[keyof typeof StockCountStatus]


export const SoLineKind = {
  MATERIAL: 'MATERIAL',
  SERVICE: 'SERVICE',
  INSTALLATION: 'INSTALLATION'
} as const

export type SoLineKind = (typeof SoLineKind)[keyof typeof SoLineKind]


export const SoAmendmentStatus = {
  PENDING: 'PENDING',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
  WITHDRAWN: 'WITHDRAWN'
} as const

export type SoAmendmentStatus = (typeof SoAmendmentStatus)[keyof typeof SoAmendmentStatus]


export const ClientQuotationStatus = {
  DRAFT: 'DRAFT',
  PENDING_APPROVAL: 'PENDING_APPROVAL',
  APPROVED: 'APPROVED',
  SENT: 'SENT',
  ACCEPTED: 'ACCEPTED',
  REJECTED: 'REJECTED',
  CONVERTED: 'CONVERTED',
  CANCELLED: 'CANCELLED'
} as const

export type ClientQuotationStatus = (typeof ClientQuotationStatus)[keyof typeof ClientQuotationStatus]


export const InvoiceKind = {
  TAX_INVOICE: 'TAX_INVOICE',
  PROFORMA: 'PROFORMA'
} as const

export type InvoiceKind = (typeof InvoiceKind)[keyof typeof InvoiceKind]


export const InvoiceSource = {
  WATCON: 'WATCON',
  EXTERNAL: 'EXTERNAL'
} as const

export type InvoiceSource = (typeof InvoiceSource)[keyof typeof InvoiceSource]


export const ExternalInvoiceBasis = {
  RUNNING_BILL: 'RUNNING_BILL',
  ADVANCE: 'ADVANCE',
  MILESTONE: 'MILESTONE',
  OTHER: 'OTHER'
} as const

export type ExternalInvoiceBasis = (typeof ExternalInvoiceBasis)[keyof typeof ExternalInvoiceBasis]


export const PurchasePurpose = {
  PROJECT: 'PROJECT',
  WAREHOUSE: 'WAREHOUSE',
  OFFICE: 'OFFICE'
} as const

export type PurchasePurpose = (typeof PurchasePurpose)[keyof typeof PurchasePurpose]
