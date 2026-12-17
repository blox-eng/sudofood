// Types only, so the browser bundle can read the field lists without the API's error and config code.
export type FieldType = "text" | "number" | "integer" | "enum" | "array" | "date" | "uuid" | "boolean";
export type Field = { column: string; type: FieldType; sort?: boolean };

// noun names the list in errors. search is the tsvector column a bare word or phrase searches;
// in memory, the same words are looked for in the text fields. key names the field that is unique
// per row (id unless given), which ends every sort.
export type FieldList = { noun: string; search?: string; key?: string; fields: Record<string, Field> };
