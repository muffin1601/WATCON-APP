/** Client-account records of a project's transaction list: running bills, client receipts / refunds, invoice records, client notes. */
const CLIENT_KINDS = ["Client receipt", "Refund to client", "Running bill", "Tally invoice"];
export const isClientTxn = (t: { kind: string }) => CLIENT_KINDS.some((k) => t.kind.startsWith(k)) || t.kind.endsWith("(client)");
