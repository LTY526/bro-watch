import type { Database } from 'bun:sqlite';
import { Hono } from 'hono';
import { z } from 'zod';
import {
  createRequireAdmin,
  createRequireAuth,
  type AuthVariables,
} from '../auth';
import type { AppConfig } from '../config';
import { getKnownSecrets, getRawSettings } from './settings';
import { sanitizeErrorMessage } from '../security/redact';
import {
  resolveTestEmailSettings,
  type EmailNotifier,
} from '../services/notifiers/email';

export interface EmailTestRouterDeps {
  db: Database;
  config?: AppConfig;
  emailNotifier: EmailNotifier;
}

const emailAddressSchema = z
  .string()
  .trim()
  .min(3, 'Must be a valid email address')
  .max(254, 'Email address is too long')
  .email('Must be a valid email address')
  .refine((value) => !/[\r\n]/.test(value), 'Invalid email address');

const testEmailSchema = z
  .object({
    to: emailAddressSchema,
    emailProvider: z.enum(['resend', 'smtp']).optional(),
    emailFromAddress: z
      .union([z.literal(''), emailAddressSchema])
      .nullable()
      .optional(),
    emailFromName: z
      .string()
      .trim()
      .max(120, 'emailFromName must be at most 120 characters')
      .refine((value) => !/[\r\n]/.test(value), 'Invalid emailFromName')
      .nullable()
      .optional(),
    resendApiKey: z.string().max(512).nullable().optional(),
    clearResendApiKey: z.boolean().optional(),
    smtpHost: z
      .union([
        z.literal(''),
        z
          .string()
          .trim()
          .min(1)
          .max(255)
          .refine((value) => !/[\r\n\s]/.test(value), 'Invalid smtpHost'),
      ])
      .nullable()
      .optional(),
    smtpPort: z.number().int().min(1).max(65535).optional(),
    smtpSecure: z.boolean().optional(),
    smtpUser: z
      .string()
      .trim()
      .max(255)
      .refine((value) => !/[\r\n]/.test(value), 'Invalid smtpUser')
      .nullable()
      .optional(),
    smtpPass: z.string().max(512).nullable().optional(),
    clearSmtpPassword: z.boolean().optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (
      data.clearResendApiKey &&
      typeof data.resendApiKey === 'string' &&
      data.resendApiKey.trim().length > 0
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Cannot set resendApiKey and clearResendApiKey at the same time',
      });
    }
    if (
      data.clearSmtpPassword &&
      typeof data.smtpPass === 'string' &&
      data.smtpPass.trim().length > 0
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Cannot set smtpPass and clearSmtpPassword at the same time',
      });
    }
  });

export function createEmailTestRouter(
  deps: EmailTestRouterDeps,
): Hono<{ Variables: AuthVariables }> {
  const { db, config, emailNotifier } = deps;
  const router = new Hono<{ Variables: AuthVariables }>();
  const requireAuth = createRequireAuth(db);
  const requireAdmin = createRequireAdmin();

  router.post('/', requireAuth, requireAdmin, async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }

    const parsed = testEmailSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? 'Invalid test email payload' },
        400,
      );
    }

    const { to, ...overrides } = parsed.data;
    const saved = getRawSettings(db);
    const resolved = resolveTestEmailSettings(saved, overrides);
    const secrets: Array<string | null | undefined> = [
      ...getKnownSecrets(db, config),
      overrides.resendApiKey,
      overrides.smtpPass,
      resolved.resendApiKey,
      resolved.smtpPass,
    ];

    try {
      await emailNotifier.sendTest(to, overrides);
      return c.json({ ok: true, provider: resolved.emailProvider }, 200);
    } catch (err) {
      return c.json(
        {
          ok: false,
          provider: resolved.emailProvider,
          error: sanitizeErrorMessage(err, secrets),
        },
        200,
      );
    }
  });

  return router;
}
