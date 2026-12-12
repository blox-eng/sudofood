// An Open Food Facts code: a barcode of 8 to 14 digits, or a tag such as en:eggs.
export function codeKind(code: string): "category" | "product" | null {
  if (/^[0-9]{8,14}$/.test(code)) return "product";
  if (/^[a-z]{2}:[a-z0-9]+(-[a-z0-9]+)*$/.test(code)) return "category";
  return null;
}

export const offCredit = "Open Food Facts codes © Open Food Facts contributors, ODbL";
