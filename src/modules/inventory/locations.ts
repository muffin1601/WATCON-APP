import "server-only";

/**
 * Locations (Firestore). Warehouse / office / site location masters: masters.fs.ts. Balances,
 * reservations, consumption and reversals belong to the stock engine: stock.fs.ts and reservations.fs.ts.
 */
export * from "./locations.shared";
export type { LocationOption, ItemBrandOption } from "./locations.types";

export { listLocationOptions, listLocations, createLocation, updateLocation } from "./masters.fs";
export { listLocationBalances, recordConsumption, reverseStockEntry, itemBrandOptions, stockTxnAccess } from "./stock.fs";
export { reserveStock, releaseReservation, listReservations } from "./reservations.fs";
