export const lookupPath = "/api/public-references";
export const queryLengthLimit = 256;

export type ReferenceHit = { title: string; url: string };

export function validPublicQuery(value: unknown): value is string {
  // Do not normalize what the owner saw. Disallow controls that can hide or reorder it.
  return typeof value === "string" && value.length <= queryLengthLimit && value.trim().length > 0 &&
    value.isWellFormed() && !/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/u.test(value);
}
