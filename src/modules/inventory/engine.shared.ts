/** The organisation's built-in stock locations (created on first use). */
export const SYSTEM_LOCATIONS = {
  WAREHOUSE: { code: "WH-MAIN", name: "Central Warehouse", type: "WAREHOUSE" },
  TRANSIT: { code: "TRANSIT", name: "Goods in transit", type: "TRANSIT" },
  QUARANTINE: { code: "QC-HOLD", name: "Damaged / quarantine", type: "QUARANTINE" },
} as const;
