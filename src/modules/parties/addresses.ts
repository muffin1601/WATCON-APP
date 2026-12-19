import { z } from "zod";
import { GSTIN_RE, GST_STATES, gstinChecksumValid, stateName } from "@/lib/gst";
import { optionalText, phone, text } from "@/lib/validations/common";

/**
 * Client address book: billing and delivery addresses kept on the party (`parties/{id}.addresses[]`).
 *
 * - The party's own profile (legal name, GSTIN, address) is its REGISTERED address. It is the bill-to whenever the
 *   book has no default billing address, so existing clients keep working without any data change.
 * - BILLING addresses carry the name and GSTIN invoices are raised on (a client can hold GST registrations in
 *   several states). DELIVERY addresses are where material goes (sites, warehouses). BOTH serves either role.
 * - Addresses are never deleted, only made inactive, because documents point at them.
 * - A document (Sales Order, later bills / challans) stores a SNAPSHOT copy of the chosen address. Editing the
 *   book never changes a document already made.
 *
 * Client-safe (no server imports): the form and the server share these rules.
 */

export const ADDRESS_KINDS = ["BILLING", "DELIVERY", "BOTH"] as const;
export type AddressKind = (typeof ADDRESS_KINDS)[number];
export const ADDRESS_KIND_LABEL: Record<AddressKind, string> = { BILLING: "Billing", DELIVERY: "Delivery", BOTH: "Billing & delivery" };
export const MAX_ADDRESSES = 100;

const blankToNull = (v: string | null | undefined) => (v ? v : null);

export const partyAddressSchema = z
  .object({
    kind: z.enum(ADDRESS_KINDS),
    label: text("Label", 80),
    /** Billing: name as on the GST registration. Delivery: consignee / site name. */
    name: z.string({ error: "Name is required." }).trim().min(1, "Name is required.").min(2, "Name must be at least 2 characters.").max(200, "Name must be at most 200 characters."),
    address: text("Address", 500),
    city: optionalText("City", 80),
    stateCode: z
      .string()
      .trim()
      .optional()
      .nullable()
      .transform(blankToNull)
      .refine((v) => v === null || v in GST_STATES, "Choose a valid state."),
    pincode: z
      .string()
      .trim()
      .optional()
      .nullable()
      .transform(blankToNull)
      .refine((v) => v === null || /^[1-9]\d{5}$/.test(v), "Enter a 6-digit PIN code."),
    gstin: z.string().trim().toUpperCase().max(15).optional().nullable().transform(blankToNull),
    contactPerson: optionalText("Contact person", 120),
    phone,
    isDefaultBilling: z.boolean().default(false),
    isDefaultDelivery: z.boolean().default(false),
  })
  .superRefine((v, ctx) => {
    if (v.gstin) {
      if (v.kind === "DELIVERY") ctx.addIssue({ code: "custom", path: ["gstin"], message: "GSTIN belongs on a billing address." });
      else if (!GSTIN_RE.test(v.gstin)) ctx.addIssue({ code: "custom", path: ["gstin"], message: "GSTIN format is 15 characters, e.g. 27AAPFU0939F1ZV." });
      else if (!gstinChecksumValid(v.gstin)) ctx.addIssue({ code: "custom", path: ["gstin"], message: "GSTIN check digit is invalid — please re-check it." });
      else if (v.stateCode && v.stateCode !== v.gstin.slice(0, 2)) ctx.addIssue({ code: "custom", path: ["stateCode"], message: `GSTIN belongs to state code ${v.gstin.slice(0, 2)}.` });
    }
    if (v.kind !== "DELIVERY" && !v.stateCode && !v.gstin) ctx.addIssue({ code: "custom", path: ["stateCode"], message: "Choose the state (it decides CGST + SGST or IGST)." });
    if (v.isDefaultBilling && v.kind === "DELIVERY") ctx.addIssue({ code: "custom", path: ["isDefaultBilling"], message: "A delivery-only address cannot be the default billing address." });
    if (v.isDefaultDelivery && v.kind === "BILLING") ctx.addIssue({ code: "custom", path: ["isDefaultDelivery"], message: "A billing-only address cannot be the default delivery address." });
  })
  .transform((v) => ({ ...v, stateCode: v.stateCode ?? (v.gstin && GSTIN_RE.test(v.gstin) ? v.gstin.slice(0, 2) : null) }));

export type PartyAddressInput = z.input<typeof partyAddressSchema>;
export type PartyAddressData = z.output<typeof partyAddressSchema>;

/** One address of a client's book, as stored and as shown. */
export type PartyAddress = PartyAddressData & { id: string; status: "ACTIVE" | "INACTIVE" };

/**
 * The frozen copy of an address on a document. `source` says where it came from: an address of the book, the
 * client's registered profile, the project site, or typed on the document.
 */
export type AddressSnapshot = {
  source: "BOOK" | "REGISTERED" | "PROJECT_SITE" | "MANUAL";
  addressId: string | null;
  label: string | null;
  name: string;
  address: string | null;
  city: string | null;
  stateCode: string | null;
  pincode: string | null;
  gstin: string | null;
  contactPerson: string | null;
  phone: string | null;
};

/**
 * Address choice on a document form. A book address id, or:
 * - bill-to `REGISTERED`: the client's registered profile;
 * - ship-to `MANUAL`: the address typed on the document (pre-filled with the project site).
 * Left out (e.g. an order made from a quotation): the client's default, else REGISTERED / MANUAL.
 */
export const BILL_TO_REGISTERED = "REGISTERED";
export const SHIP_TO_MANUAL = "MANUAL";

export const canBill = (a: Pick<PartyAddress, "kind">) => a.kind !== "DELIVERY";
export const canDeliver = (a: Pick<PartyAddress, "kind">) => a.kind !== "BILLING";

/** Stored array → typed addresses (tolerates missing fields on old data). */
export function addressesOf(raw: unknown): PartyAddress[] {
  if (!Array.isArray(raw)) return [];
  const s = (v: unknown) => (typeof v === "string" && v !== "" ? v : null);
  return raw
    .filter((a): a is Record<string, unknown> => !!a && typeof a === "object" && typeof (a as { id?: unknown }).id === "string")
    .map((a) => ({
      id: a.id as string,
      kind: (ADDRESS_KINDS as readonly string[]).includes(a.kind as string) ? (a.kind as AddressKind) : "BOTH",
      label: s(a.label) ?? "Address",
      name: s(a.name) ?? "",
      address: s(a.address) ?? "",
      city: s(a.city),
      stateCode: s(a.stateCode),
      pincode: s(a.pincode),
      gstin: s(a.gstin),
      contactPerson: s(a.contactPerson),
      phone: s(a.phone),
      isDefaultBilling: a.isDefaultBilling === true,
      isDefaultDelivery: a.isDefaultDelivery === true,
      status: a.status === "INACTIVE" ? "INACTIVE" : "ACTIVE",
    }));
}

export const snapshotOfAddress = (a: PartyAddress): AddressSnapshot => ({ source: "BOOK", addressId: a.id, label: a.label, name: a.name, address: a.address, city: a.city, stateCode: a.stateCode, pincode: a.pincode, gstin: a.gstin, contactPerson: a.contactPerson, phone: a.phone });

type RegisteredParty = { name: string; legalName: string | null; address: string | null; city: string | null; stateCode: string | null; pincode?: string | null; gstin: string | null; contactPerson?: string | null; phone: string | null };

/** The client's registered profile as a bill-to (used when the book has no default billing address). */
export const registeredSnapshot = (p: RegisteredParty): AddressSnapshot => ({ source: "REGISTERED", addressId: null, label: "Registered address", name: p.legalName || p.name, address: p.address, city: p.city, stateCode: p.stateCode, pincode: p.pincode ?? null, gstin: p.gstin, contactPerson: p.contactPerson ?? null, phone: p.phone });

/** Default address ids the form pre-selects for a client. */
export function defaultAddressIds(book: PartyAddress[]): { billTo: string | null; shipTo: string | null } {
  const active = book.filter((a) => a.status === "ACTIVE");
  return { billTo: active.find((a) => a.isDefaultBilling && canBill(a))?.id ?? null, shipTo: active.find((a) => a.isDefaultDelivery && canDeliver(a))?.id ?? null };
}

/** Form value for a client: its default bill-to / ship-to choice (book defaults, else registered / typed). */
export function defaultChoices(client: { addresses?: PartyAddress[] } | undefined): { billToAddressId: string; shipToAddressId: string } {
  const d = defaultAddressIds(client?.addresses ?? []);
  return { billToAddressId: d.billTo ?? BILL_TO_REGISTERED, shipToAddressId: d.shipTo ?? SHIP_TO_MANUAL };
}

/** One-line text of an address (for the legacy `deliveryAddress` field, lists and search). */
export function addressLine(a: Pick<AddressSnapshot, "address" | "city" | "pincode" | "stateCode">): string {
  const cityLine = [a.city, a.pincode].filter(Boolean).join(" – ");
  return [a.address?.replace(/\s*\n\s*/g, ", "), cityLine, a.stateCode ? stateName(a.stateCode) : null].filter(Boolean).join(", ");
}

/** Stored snapshot → typed (null when absent / unreadable). */
export function snapshotFrom(v: unknown): AddressSnapshot | null {
  if (!v || typeof v !== "object") return null;
  const a = v as Record<string, unknown>;
  const s = (x: unknown) => (typeof x === "string" && x !== "" ? x : null);
  if (!s(a.name)) return null;
  const source = a.source === "BOOK" || a.source === "REGISTERED" || a.source === "PROJECT_SITE" || a.source === "MANUAL" ? a.source : "MANUAL";
  return { source, addressId: s(a.addressId), label: s(a.label), name: s(a.name)!, address: s(a.address), city: s(a.city), stateCode: s(a.stateCode), pincode: s(a.pincode), gstin: s(a.gstin), contactPerson: s(a.contactPerson), phone: s(a.phone) };
}
