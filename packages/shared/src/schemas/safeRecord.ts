import { z } from 'zod';

export const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Creates a bounded Zod record schema that rejects prototype-pollution keys
 * (`__proto__`, `constructor`, `prototype`), caps key length, and caps total entry count.
 */
export function safeRecordSchema<V extends z.ZodTypeAny>(
  valueSchema: V,
  maxEntries = 500,
  maxKeyLength = 512,
) {
  const safeKeySchema = z
    .string()
    .min(1)
    .max(maxKeyLength)
    .refine((key) => !FORBIDDEN_RECORD_KEYS.has(key), {
      message: 'Forbidden object key',
    });

  return z
    .record(safeKeySchema, valueSchema)
    .refine((rec) => Object.keys(rec).length <= maxEntries, {
      message: `Record exceeds maximum of ${maxEntries} entries`,
    })
    .refine(
      (rec) => Object.getOwnPropertyNames(rec).every((key) => !FORBIDDEN_RECORD_KEYS.has(key)),
      { message: 'Forbidden object key' },
    );
}
