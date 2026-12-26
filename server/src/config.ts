import { z } from 'zod';

const optionalTrimmedString = z
  .string()
  .optional()
  .transform((value) => {
    if (value === undefined) return undefined;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  });

const portSchema = z
  .string()
  .optional()
  .transform((value, ctx) => {
    if (value === undefined || value.trim() === '') {
      return 8080;
    }
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'PORT must be an integer between 1 and 65535',
      });
      return z.NEVER;
    }
    const parsed = Number(trimmed);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'PORT must be an integer between 1 and 65535',
      });
      return z.NEVER;
    }
    return parsed;
  });

const cookieSecureSchema = z
  .string()
  .optional()
  .transform((value, ctx) => {
    if (value === undefined || value.trim() === '') {
      return 'auto' as const;
    }
    const normalized = value.trim().toLowerCase();
    if (normalized === 'auto' || normalized === 'true' || normalized === 'false') {
      return normalized;
    }
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'COOKIE_SECURE must be one of: auto, true, false',
    });
    return z.NEVER;
  });

const trustProxySchema = z
  .string()
  .optional()
  .transform((value, ctx) => {
    if (value === undefined || value.trim() === '') {
      return true;
    }
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1' || normalized === 'yes') {
      return true;
    }
    if (normalized === 'false' || normalized === '0' || normalized === 'no') {
      return false;
    }
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'TRUST_PROXY must be a boolean (true/false)',
    });
    return z.NEVER;
  });

const optionalHttpUrl = optionalTrimmedString.superRefine((value, ctx) => {
  if (value === undefined) return;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'URL must use http:// or https://',
      });
    }
  } catch {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Must be a valid http(s) URL',
    });
  }
});

const envSchema = z.object({
  PORT: portSchema,
  CONFIG_DIR: optionalTrimmedString.transform((value) => value ?? './data/config'),
  MEDIA_DIR: optionalTrimmedString.transform((value) => value ?? './data/media'),
  MEDIA_ROOTS: optionalTrimmedString,
  STATIC_DIR: optionalTrimmedString,
  COOKIE_SECURE: cookieSecureSchema,
  TRUST_PROXY: trustProxySchema,
  ADMIN_USERNAME: optionalTrimmedString,
  ADMIN_PASSWORD: z
    .string()
    .optional()
    .transform((value) => (value !== undefined && value.trim().length > 0 ? value : undefined)),
  ARIA2_RPC_URL: optionalHttpUrl,
  ARIA2_RPC_SECRET: z
    .string()
    .optional()
    .transform((value) => (value !== undefined && value.trim().length > 0 ? value : undefined)),
});

export type CookieSecureMode = 'auto' | 'true' | 'false';

export interface AppConfig {
  port: number;
  configDir: string;
  mediaDir: string;
  mediaRoots: string[];
  mediaRootsExplicit: boolean;
  staticDir?: string;
  cookieSecure: CookieSecureMode;
  trustProxy: boolean;
  adminUsername?: string;
  adminPassword?: string;
  aria2RpcUrl?: string;
  aria2RpcSecret?: string;
}

function parseMediaRoots(
  rawRoots: string | undefined,
  fallbackMediaDir: string,
): { mediaRoots: string[]; mediaRootsExplicit: boolean } {
  if (!rawRoots) {
    return { mediaRoots: [fallbackMediaDir], mediaRootsExplicit: false };
  }
  const seen = new Set<string>();
  const roots: string[] = [];
  for (const part of rawRoots.split(',')) {
    const trimmed = part.trim();
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed);
      roots.push(trimmed);
    }
  }
  if (roots.length > 0) {
    return { mediaRoots: roots, mediaRootsExplicit: true };
  }
  return { mediaRoots: [fallbackMediaDir], mediaRootsExplicit: false };
}

export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const parsed = envSchema.parse(env);
  const { mediaRoots, mediaRootsExplicit } = parseMediaRoots(
    parsed.MEDIA_ROOTS,
    parsed.MEDIA_DIR,
  );
  const mediaDir = mediaRoots[0] ?? parsed.MEDIA_DIR;

  return {
    port: parsed.PORT,
    configDir: parsed.CONFIG_DIR,
    mediaDir,
    mediaRoots,
    mediaRootsExplicit,
    staticDir: parsed.STATIC_DIR,
    cookieSecure: parsed.COOKIE_SECURE,
    trustProxy: parsed.TRUST_PROXY,
    adminUsername: parsed.ADMIN_USERNAME,
    adminPassword: parsed.ADMIN_PASSWORD,
    aria2RpcUrl: parsed.ARIA2_RPC_URL,
    aria2RpcSecret: parsed.ARIA2_RPC_SECRET,
  };
}
