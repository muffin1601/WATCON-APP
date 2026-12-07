import "server-only";

/**
 * Inventory service (Firestore). Item / brand / item-brand / category masters live in masters.fs.ts.
 * Stock postings, summary and ledger are the stock engine (stock.fs.ts on engine.fs.ts).
 */
export * from "./service.shared";
export type { EvidenceFile } from "./service.types";

export { listItems, listItemCategories, getItem, createItem, updateItem, setItemStatus, listBrands, listBrandOptions, createBrand, updateBrand, setBrandStatus, linkBrand, unlinkBrand } from "./masters.fs";
export { listStockPositionOptions, postStockMovement, getStockSummary, getLedger } from "./stock.fs";
