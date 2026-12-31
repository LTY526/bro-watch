import type { Database } from 'bun:sqlite';
import { z } from 'zod';
import { withImmediateTx, type UserCatalogPreferenceRow } from '../db';
import {
  DISCOVER_CATALOG_IDS,
  MAX_DISCOVER_GENRE_LENGTH,
  type CatalogMediaType,
  type DiscoverCatalogId,
} from './cinemeta';

export const MIN_USER_CATALOG_SHELVES = 1;
export const MAX_USER_CATALOG_SHELVES = 12;
export const MAX_SHELF_ID_LENGTH = 64;
export const MAX_SHELF_LABEL_LENGTH = 80;
export const MIN_CATALOG_YEAR = 1880;
export const MAX_CATALOG_YEAR = 2100;

const SHELF_ID_PATTERN = /^[a-zA-Z0-9._-]+$/;
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
const YEAR_PATTERN = /^\d{4}$/;

export interface UserCatalogShelf {
  id: string;
  mediaType: CatalogMediaType;
  catalogId: DiscoverCatalogId;
  genre: string | null;
  label: string | null;
  enabled: boolean;
}

export interface UserCatalogPreferences {
  shelves: UserCatalogShelf[];
  isDefault: boolean;
  updatedAt: number | null;
}

export type CatalogPreferencesErrorCode = 'INVALID_PREFERENCES';

export class CatalogPreferencesError extends Error {
  readonly status: 400;
  readonly code: CatalogPreferencesErrorCode;

  constructor(message: string, code: CatalogPreferencesErrorCode = 'INVALID_PREFERENCES') {
    super(message);
    this.name = 'CatalogPreferencesError';
    this.status = 400;
    this.code = code;
  }
}

const DEFAULT_USER_CATALOG_SHELVES: readonly UserCatalogShelf[] = [
  {
    id: 'default-movie-top',
    mediaType: 'movie',
    catalogId: 'top',
    genre: null,
    label: null,
    enabled: true,
  },
  {
    id: 'default-series-top',
    mediaType: 'series',
    catalogId: 'top',
    genre: null,
    label: null,
    enabled: true,
  },
  {
    id: 'default-movie-imdbRating',
    mediaType: 'movie',
    catalogId: 'imdbRating',
    genre: null,
    label: null,
    enabled: true,
  },
  {
    id: 'default-series-imdbRating',
    mediaType: 'series',
    catalogId: 'imdbRating',
    genre: null,
    label: null,
    enabled: true,
  },
  {
    id: 'default-movie-year',
    mediaType: 'movie',
    catalogId: 'year',
    genre: 'current',
    label: null,
    enabled: false,
  },
  {
    id: 'default-series-year',
    mediaType: 'series',
    catalogId: 'year',
    genre: 'current',
    label: null,
    enabled: false,
  },
];

function cloneShelf(shelf: UserCatalogShelf): UserCatalogShelf {
  return {
    id: shelf.id,
    mediaType: shelf.mediaType,
    catalogId: shelf.catalogId,
    genre: shelf.genre,
    label: shelf.label,
    enabled: shelf.enabled,
  };
}

export function getDefaultCatalogPreferences(): UserCatalogPreferences {
  return {
    shelves: DEFAULT_USER_CATALOG_SHELVES.map(cloneShelf),
    isDefault: true,
    updatedAt: null,
  };
}

function optionalNormalizedTextSchema(
  fieldName: string,
  maxLength: number,
): z.ZodType<string | null, z.ZodTypeDef, unknown> {
  return z
    .union([
      z
        .string()
        .max(maxLength * 4, `${fieldName} is too long`)
        .refine((value) => !CONTROL_CHAR_PATTERN.test(value), {
          message: `${fieldName} contains invalid control characters`,
        })
        .transform((value) => {
          const trimmed = value.trim();
          return trimmed.length > 0 ? trimmed : null;
        })
        .refine((value) => value === null || value.length <= maxLength, {
          message: `${fieldName} must be at most ${maxLength} characters`,
        }),
      z.null(),
    ])
    .optional()
    .transform((value) => value ?? null);
}

const discoverCatalogIdTuple = DISCOVER_CATALOG_IDS as readonly [
  DiscoverCatalogId,
  ...DiscoverCatalogId[],
];

export const userCatalogShelfSchema: z.ZodType<UserCatalogShelf, z.ZodTypeDef, unknown> = z
  .object({
    id: z
      .string()
      .max(MAX_SHELF_ID_LENGTH * 2, `Shelf id must be at most ${MAX_SHELF_ID_LENGTH} characters`)
      .refine((value) => !CONTROL_CHAR_PATTERN.test(value), {
        message: 'Shelf id contains invalid control characters',
      })
      .transform((value) => value.trim())
      .pipe(
        z
          .string()
          .min(1, 'Shelf id is required')
          .max(MAX_SHELF_ID_LENGTH, `Shelf id must be at most ${MAX_SHELF_ID_LENGTH} characters`)
          .regex(
            SHELF_ID_PATTERN,
            'Shelf id may only contain letters, numbers, dots, hyphens, and underscores',
          ),
      ),
    mediaType: z.enum(['movie', 'series']),
    catalogId: z.enum(discoverCatalogIdTuple),
    genre: optionalNormalizedTextSchema('Genre', MAX_DISCOVER_GENRE_LENGTH),
    label: optionalNormalizedTextSchema('Label', MAX_SHELF_LABEL_LENGTH),
    enabled: z.boolean(),
  })
  .strict()
  .superRefine((shelf, ctx) => {
    if (shelf.catalogId !== 'year') {
      return;
    }

    if (shelf.genre === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['genre'],
        message: `Year catalog shelf requires a 4-digit year (${MIN_CATALOG_YEAR}-${MAX_CATALOG_YEAR}) or "current"`,
      });
      return;
    }

    if (shelf.genre.toLowerCase() === 'current') {
      return;
    }

    if (YEAR_PATTERN.test(shelf.genre)) {
      const numericYear = Number(shelf.genre);
      if (numericYear >= MIN_CATALOG_YEAR && numericYear <= MAX_CATALOG_YEAR) {
        return;
      }
    }

    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['genre'],
      message: `Year catalog shelf requires a 4-digit year (${MIN_CATALOG_YEAR}-${MAX_CATALOG_YEAR}) or "current"`,
    });
  })
  .transform(
    (shelf): UserCatalogShelf => ({
      id: shelf.id,
      mediaType: shelf.mediaType,
      catalogId: shelf.catalogId,
      genre:
        shelf.catalogId === 'year' &&
        shelf.genre !== null &&
        shelf.genre.toLowerCase() === 'current'
          ? 'current'
          : shelf.genre,
      label: shelf.label,
      enabled: shelf.enabled,
    }),
  );

export const userCatalogShelvesSchema = z
  .array(userCatalogShelfSchema)
  .min(MIN_USER_CATALOG_SHELVES, `At least ${MIN_USER_CATALOG_SHELVES} shelf is required`)
  .max(MAX_USER_CATALOG_SHELVES, `At most ${MAX_USER_CATALOG_SHELVES} shelves are allowed`)
  .superRefine((shelves, ctx) => {
    const seen = new Set<string>();
    for (let index = 0; index < shelves.length; index += 1) {
      const shelf = shelves[index]!;
      if (seen.has(shelf.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [index, 'id'],
          message: `Duplicate shelf id: ${shelf.id}`,
        });
      } else {
        seen.add(shelf.id);
      }
    }
  });

export const putCatalogPreferencesSchema = z
  .object({
    shelves: userCatalogShelvesSchema,
  })
  .strict();

export function parseUserCatalogPreferencesInput(input: unknown): {
  shelves: UserCatalogShelf[];
} {
  const parsed = putCatalogPreferencesSchema.safeParse(input);
  if (!parsed.success) {
    throw new CatalogPreferencesError(
      parsed.error.issues[0]?.message ?? 'Invalid catalog preferences payload',
    );
  }
  return {
    shelves: parsed.data.shelves.map(cloneShelf),
  };
}

function parseStoredShelvesJson(rawJson: string): UserCatalogShelf[] | null {
  let raw: unknown;
  try {
    raw = JSON.parse(rawJson);
  } catch {
    return null;
  }

  const parsed = userCatalogShelvesSchema.safeParse(raw);
  if (!parsed.success) {
    return null;
  }
  return parsed.data.map(cloneShelf);
}

export function getUserCatalogPreferences(db: Database, userId: number): UserCatalogPreferences {
  const row = db
    .query<UserCatalogPreferenceRow, [number]>(
      'SELECT user_id, shelves_json, updated_at FROM user_catalog_preferences WHERE user_id = ?',
    )
    .get(userId);

  if (!row) {
    return getDefaultCatalogPreferences();
  }

  const shelves = parseStoredShelvesJson(row.shelves_json);
  if (!shelves) {
    return getDefaultCatalogPreferences();
  }

  return {
    shelves,
    isDefault: false,
    updatedAt: row.updated_at,
  };
}

export function saveUserCatalogPreferences(
  db: Database,
  userId: number,
  input: unknown,
  now: number = Date.now(),
): UserCatalogPreferences {
  const { shelves } = parseUserCatalogPreferencesInput(input);
  const timestamp = Math.trunc(now);
  const serialized = JSON.stringify(shelves);

  withImmediateTx(db, () => {
    db.query(
      `INSERT INTO user_catalog_preferences (user_id, shelves_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         shelves_json = excluded.shelves_json,
         updated_at = excluded.updated_at`,
    ).run(userId, serialized, timestamp);
  });

  return {
    shelves: shelves.map(cloneShelf),
    isDefault: false,
    updatedAt: timestamp,
  };
}

export function resetUserCatalogPreferences(db: Database, userId: number): UserCatalogPreferences {
  withImmediateTx(db, () => {
    db.query('DELETE FROM user_catalog_preferences WHERE user_id = ?').run(userId);
  });

  return getDefaultCatalogPreferences();
}
