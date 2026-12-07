import { addMoney, subMoney } from "@/lib/money";

/** What is still owed on a bill: net payable minus paid and adjusted (credit / debit note) amounts. */
export const outstandingOf = (net: string, paid: string, adjusted: string) => subMoney(net, addMoney(paid, adjusted));
