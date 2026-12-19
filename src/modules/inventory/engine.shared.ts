/** The organisation's built-in stock locations (created on first use). */
export const SYSTEM_LOCATIONS = {
  WAREHOUSE: { code: "WH-MAIN", name: "Central Warehouse", type: "WAREHOUSE" },
  TRANSIT: { code: "TRANSIT", name: "Goods in transit", type: "TRANSIT" },
  QUARANTINE: { code: "QC-HOLD", name: "Damaged / quarantine", type: "QUARANTINE" },
  /**
   * Direct supply (supplier → client site): a "direct from supplier" client challan receives the PO quantity here
   * and delivers it to the client in the same transaction, so its balance is always zero.
   */
  DIRECT: { code: "DIRECT", name: "Direct supply (supplier → client)", type: "TRANSIT" },
} as const;
