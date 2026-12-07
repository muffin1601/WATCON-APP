/** A JSON-serialisable value (replaces the database client's JsonValue). */
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
