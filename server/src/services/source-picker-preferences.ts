import type { Database } from 'bun:sqlite';
import { z } from 'zod';
import {
  withImmediateTx,
  type SourcePickerResolution,
  type SourcePickerSortOrder,
  type UserSourcePickerPreferenceRow,
} from '../db';
import { getRawSettings } from '../routes/settings';

export const SOURCE_PICKER_RESOLUTIONS = ['all', '2160p', '1080p', '720p', '480p'] as const;
export const SOURCE_PICKER_SORT_ORDERS = ['addon', 'size_desc', 'size_asc'] as const;

export interface SourcePickerPreferencesDTO {
  resolution: SourcePickerResolution;
  sortOrder: SourcePickerSortOrder;
  cachedOnly: boolean;
  isDefault: boolean;
  updatedAt: number | null;
}

export type SourcePickerPreferencesErrorCode = 'INVALID_PREFERENCES';

export class SourcePickerPreferencesError extends Error {
  readonly status: 400;
  readonly code: SourcePickerPreferencesErrorCode;

  constructor(
    message: string,
    code: SourcePickerPreferencesErrorCode = 'INVALID_PREFERENCES',
  ) {
    super(message);
    this.name = 'SourcePickerPreferencesError';
    this.status = 400;
    this.code = code;
  }
}

export const putSourcePickerPreferencesSchema = z
  .object({
    resolution: z.enum(SOURCE_PICKER_RESOLUTIONS),
    sortOrder: z.enum(SOURCE_PICKER_SORT_ORDERS),
    cachedOnly: z.boolean(),
  })
  .strict();

export function getDefaultSourcePickerPreferences(db: Database): SourcePickerPreferencesDTO {
  return {
    resolution: 'all',
    sortOrder: 'addon',
    cachedOnly: getRawSettings(db).cachedOnlyDefault,
    isDefault: true,
    updatedAt: null,
  };
}

export function parseSourcePickerPreferencesInput(input: unknown): {
  resolution: SourcePickerResolution;
  sortOrder: SourcePickerSortOrder;
  cachedOnly: boolean;
} {
  const parsed = putSourcePickerPreferencesSchema.safeParse(input);
  if (!parsed.success) {
    throw new SourcePickerPreferencesError(
      parsed.error.issues[0]?.message ?? 'Invalid source picker preferences payload',
    );
  }
  return parsed.data;
}

export function getUserSourcePickerPreferences(
  db: Database,
  userId: number,
): SourcePickerPreferencesDTO {
  const row = db
    .query<UserSourcePickerPreferenceRow, [number]>(
      `SELECT user_id, resolution, sort_order, cached_only, updated_at
       FROM user_source_picker_preferences
       WHERE user_id = ?`,
    )
    .get(userId);

  if (!row) {
    return getDefaultSourcePickerPreferences(db);
  }

  const parsed = putSourcePickerPreferencesSchema.safeParse({
    resolution: row.resolution,
    sortOrder: row.sort_order,
    cachedOnly: row.cached_only === 1,
  });

  if (!parsed.success) {
    return getDefaultSourcePickerPreferences(db);
  }

  return {
    resolution: parsed.data.resolution,
    sortOrder: parsed.data.sortOrder,
    cachedOnly: parsed.data.cachedOnly,
    isDefault: false,
    updatedAt: row.updated_at,
  };
}

export function saveUserSourcePickerPreferences(
  db: Database,
  userId: number,
  input: unknown,
  now: number = Date.now(),
): SourcePickerPreferencesDTO {
  const validated = parseSourcePickerPreferencesInput(input);
  const timestamp = Math.trunc(now);

  withImmediateTx(db, () => {
    db.query(
      `INSERT INTO user_source_picker_preferences (
         user_id, resolution, sort_order, cached_only, updated_at
       ) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         resolution = excluded.resolution,
         sort_order = excluded.sort_order,
         cached_only = excluded.cached_only,
         updated_at = excluded.updated_at`,
    ).run(
      userId,
      validated.resolution,
      validated.sortOrder,
      validated.cachedOnly ? 1 : 0,
      timestamp,
    );
  });

  return {
    resolution: validated.resolution,
    sortOrder: validated.sortOrder,
    cachedOnly: validated.cachedOnly,
    isDefault: false,
    updatedAt: timestamp,
  };
}
