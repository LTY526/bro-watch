import { afterEach, describe, expect, test } from 'bun:test';
import { SESSION_COOKIE_NAME } from '../src/auth';
import { loadConfig } from '../src/config';
import { createAppRuntime, type AppRuntime } from '../src/index';
import { getRawSettings, type RawSettings } from '../src/routes/settings';
import {
  BRAND_LOGO_CID,
  BRAND_LOGO_FILENAME,
  EmailNotifier,
  renderDigestEmail,
  renderTestEmail,
  sanitizePosterUrl,
} from '../src/services/notifiers/email';
import {
  ResendEmailProvider,
  SmtpEmailProvider,
  type SmtpMailAttachment,
  type SmtpTransportConfig,
} from '../src/services/notifiers/email-providers';
import { NotifierRegistry } from '../src/services/notifiers/registry';
import type {
  DeliveryContext,
  DigestDeliveryItem,
  EmailMessage,
  IEmailProvider,
  INotifier,
} from '../src/services/notifiers/types';

const runtimes: AppRuntime[] = [];

afterEach(() => {
  while (runtimes.length > 0) {
    runtimes.pop()?.close();
  }
});

async function loginAs(
  app: AppRuntime['app'],
  username: string,
  password: string,
): Promise<string> {
  const res = await app.request('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  expect(res.status).toBe(200);
  const setCookie = res.headers.get('set-cookie') ?? '';
  const match = setCookie.match(new RegExp(`${SESSION_COOKIE_NAME}=([^;]+)`));
  return `${SESSION_COOKIE_NAME}=${match![1]}`;
}

describe('INotifier registry, Resend/SMTP IEmailProvider, and /api/settings/test-email', () => {
  test('NotifierRegistry manages multiple channels and checks enabled state per channel', () => {
    const runtime = createAppRuntime({
      config: loadConfig({ ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: 'AdminPassword123!' }),
      dbPath: ':memory:',
    });
    runtimes.push(runtime);

    const registry = new NotifierRegistry();
    const emailNotifier = new EmailNotifier({ db: runtime.db });
    let webhookEnabled = true;

    const webhookNotifier: INotifier = {
      channel: 'webhook',
      isEnabled: () => webhookEnabled,
      sendDigest: async () => {},
      sendTest: async () => {},
    };

    registry.register(emailNotifier);
    registry.register(webhookNotifier);

    const baseSettings = getRawSettings(runtime.db);
    expect(registry.get('EMAIL')).toBe(emailNotifier);
    expect(registry.get('webhook')).toBe(webhookNotifier);
    expect(registry.isChannelEnabled('email', baseSettings)).toBe(false);
    expect(registry.isChannelEnabled('webhook', baseSettings)).toBe(true);
    expect(registry.listEnabledChannels(baseSettings)).toEqual(['webhook']);

    const enabledEmailSettings: RawSettings = {
      ...baseSettings,
      emailEnabled: true,
      emailFromAddress: 'alerts@example.com',
    };
    expect(registry.isChannelEnabled('email', enabledEmailSettings)).toBe(true);
    expect(registry.listEnabledChannels(enabledEmailSettings)).toEqual(['email', 'webhook']);

    webhookEnabled = false;
    expect(registry.listEnabledChannels(enabledEmailSettings)).toEqual(['email']);
  });

  test('ResendEmailProvider sends HTTP POST with Bearer auth and Idempotency-Key and redacts secrets on error', async () => {
    const apiKey = 're_secret_key_for_resend_12345';
    const capturedRequests: Array<{ url: string; init: RequestInit }> = [];

    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedRequests.push({ url: String(input), init: init ?? {} });
      return new Response(JSON.stringify({ id: 'email_123' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const provider = new ResendEmailProvider({ apiKey, fetchFn: mockFetch });
    expect(provider.providerId).toBe('resend');

    await provider.send({
      from: 'bro-watch <noreply@example.com>',
      to: 'user@example.com',
      subject: 'Test digest',
      html: '<p>Hello</p>',
      text: 'Hello',
      idempotencyKey: 'idem-key-001',
    });

    expect(capturedRequests).toHaveLength(1);
    expect(capturedRequests[0]!.url).toBe('https://api.resend.com/emails');
    expect(capturedRequests[0]!.init.method).toBe('POST');
    const headers = capturedRequests[0]!.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${apiKey}`);
    expect(headers['Idempotency-Key']).toBe('idem-key-001');
    expect(JSON.parse(String(capturedRequests[0]!.init.body))).toEqual({
      from: 'bro-watch <noreply@example.com>',
      to: ['user@example.com'],
      subject: 'Test digest',
      html: '<p>Hello</p>',
      text: 'Hello',
    });

    const failingFetch = (async () =>
      new Response(JSON.stringify({ message: `Rejected key ${apiKey}` }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      })) as unknown as typeof fetch;

    const failingProvider = new ResendEmailProvider({ apiKey, fetchFn: failingFetch });
    let thrownMessage = '';
    try {
      await failingProvider.send({
        from: 'noreply@example.com',
        to: 'user@example.com',
        subject: 'Fail',
        html: '<p>x</p>',
        text: 'x',
      });
    } catch (err) {
      thrownMessage = err instanceof Error ? err.message : String(err);
    }
    expect(thrownMessage).toContain('Resend API error (403)');
    expect(thrownMessage).not.toContain(apiKey);
    expect(thrownMessage).toContain('[REDACTED]');
  });

  test('SmtpEmailProvider sends via nodemailer transport, closes transport, and redacts smtpPass on error', async () => {
    const smtpPass = 'smtp_top_secret_pass_67890';
    const capturedConfigs: SmtpTransportConfig[] = [];
    const capturedMails: Array<{
      from: string;
      to: string;
      subject: string;
      html: string;
      text: string;
      headers?: Record<string, string>;
    }> = [];
    let closed = false;

    const provider = new SmtpEmailProvider({
      host: 'smtp.example.com',
      port: 587,
      secure: false,
      user: 'mailer@example.com',
      pass: smtpPass,
      createTransport: (cfg) => {
        capturedConfigs.push(cfg);
        return {
          sendMail: async (opts) => {
            capturedMails.push(opts);
          },
          close: () => {
            closed = true;
          },
        };
      },
    });

    expect(provider.providerId).toBe('smtp');
    await provider.send({
      from: 'bro-watch <noreply@example.com>',
      to: 'dest@example.com',
      subject: 'SMTP Test',
      html: '<p>Hi</p>',
      text: 'Hi',
      idempotencyKey: 'smtp-idem-1',
    });

    expect(capturedConfigs).toHaveLength(1);
    expect(capturedConfigs[0]!.host).toBe('smtp.example.com');
    expect(capturedConfigs[0]!.port).toBe(587);
    expect(capturedConfigs[0]!.auth).toEqual({ user: 'mailer@example.com', pass: smtpPass });
    expect(capturedMails).toHaveLength(1);
    expect(capturedMails[0]!.headers).toEqual({ 'X-Idempotency-Key': 'smtp-idem-1' });
    expect(closed).toBe(true);

    let failedClosed = false;
    const failingProvider = new SmtpEmailProvider({
      host: 'smtp.example.com',
      port: 465,
      secure: true,
      user: 'mailer',
      pass: smtpPass,
      createTransport: () => ({
        sendMail: async () => {
          throw new Error(`535 Authentication failed for password=${smtpPass}`);
        },
        close: () => {
          failedClosed = true;
        },
      }),
    });

    let errMsg = '';
    try {
      await failingProvider.send({
        from: 'noreply@example.com',
        to: 'dest@example.com',
        subject: 'Fail',
        html: '<p>x</p>',
        text: 'x',
      });
    } catch (err) {
      errMsg = err instanceof Error ? err.message : String(err);
    }
    expect(failedClosed).toBe(true);
    expect(errMsg).not.toContain(smtpPass);
    expect(errMsg).toContain('[REDACTED]');
  });

  test('EmailNotifier escapes HTML in digest content and formats single and multi-item digests', async () => {
    const runtime = createAppRuntime({
      config: loadConfig({ ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: 'AdminPassword123!' }),
      dbPath: ':memory:',
    });
    runtimes.push(runtime);

    const adminCookie = await loginAs(runtime.app, 'admin', 'AdminPassword123!');
    await runtime.app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        emailEnabled: true,
        emailFromAddress: 'alerts@example.com',
        emailFromName: 'Bro "Watch"',
        resendApiKey: 're_test_12345',
      }),
    });

    const sentMessages: EmailMessage[] = [];
    const fakeProvider: IEmailProvider = {
      providerId: 'resend',
      send: async (msg) => {
        sentMessages.push(msg);
      },
    };

    const notifier = new EmailNotifier({
      db: runtime.db,
      providerFactory: () => fakeProvider,
    });

    const items: DigestDeliveryItem[] = [
      {
        deliveryId: 1,
        eventType: 'request_created',
        requestId: 10,
        payload: {
          title: '<script>alert("xss")</script>',
          requesterUsername: 'alice',
          mediaType: 'movie',
          note: 'Please & thank you',
        },
        createdAt: 1_700_000_000_000,
      },
    ];
    const ctx: DeliveryContext = {
      audience: 'admin',
      bucketKey: 'admin:1:requests',
      idempotencyKey: 'digest-key-1',
    };

    await notifier.sendDigest('admin@example.com', items, ctx);
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]!.from).toBe('"Bro \\"Watch\\"" <alerts@example.com>');
    expect(sentMessages[0]!.html).not.toContain('<script>');
    expect(sentMessages[0]!.html).toContain('&lt;script&gt;');
    expect(sentMessages[0]!.idempotencyKey).toBe('digest-key-1');
  });

  test('POST /api/settings/test-email enforces admin RBAC, tests saved and unsaved configs without persisting, and redacts candidate secrets', async () => {
    const savedResendKey = 're_saved_resend_secret_1111';
    const unsavedResendKey = 're_unsaved_candidate_secret_2222';
    const unsavedSmtpPass = 'smtp_unsaved_candidate_pass_3333';

    let nextResendBehavior: 'ok' | 'fail_leak' = 'ok';
    let nextSmtpBehavior: 'ok' | 'fail_leak' = 'ok';
    const resendCalls: Array<{ auth: string; body: Record<string, unknown> }> = [];
    const smtpCalls: Array<{ config: SmtpTransportConfig; to: string }> = [];

    const runtime = createAppRuntime({
      config: loadConfig({ ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: 'AdminPassword123!' }),
      dbPath: ':memory:',
      emailFetchFn: (async (_url: RequestInfo | URL, init?: RequestInit) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const auth = headers.Authorization ?? '';
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        resendCalls.push({ auth, body });
        if (nextResendBehavior === 'fail_leak') {
          return new Response(
            JSON.stringify({
              message: `Upstream rejected ${savedResendKey} and ${unsavedResendKey}`,
            }),
            { status: 401, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ id: 'ok' }), { status: 200 });
      }) as typeof fetch,
      createSmtpTransport: (cfg) => ({
        sendMail: async (mail) => {
          smtpCalls.push({ config: cfg, to: mail.to });
          if (nextSmtpBehavior === 'fail_leak') {
            throw new Error(`SMTP auth failed with ${unsavedSmtpPass} and ${savedResendKey}`);
          }
        },
        close: () => {},
      }),
    });
    runtimes.push(runtime);
    const { app, db } = runtime;

    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');
    await app.request('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ username: 'viewer', password: 'ViewerPassword123!', role: 'user' }),
    });
    const userCookie = await loginAs(app, 'viewer', 'ViewerPassword123!');

    expect(
      (
        await app.request('/api/settings/test-email', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ to: 'test@example.com' }),
        })
      ).status,
    ).toBe(401);

    expect(
      (
        await app.request('/api/settings/test-email', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: userCookie },
          body: JSON.stringify({ to: 'test@example.com' }),
        })
      ).status,
    ).toBe(403);

    await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        emailEnabled: true,
        emailProvider: 'resend',
        emailFromAddress: 'saved@example.com',
        resendApiKey: savedResendKey,
      }),
    });

    const savedRes = await app.request('/api/settings/test-email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ to: 'admin@example.com' }),
    });
    expect(savedRes.status).toBe(200);
    expect(await savedRes.json()).toEqual({ ok: true, provider: 'resend' });
    expect(resendCalls[0]!.auth).toBe(`Bearer ${savedResendKey}`);
    expect(resendCalls[0]!.body.from).toBe('bro-watch <saved@example.com>');

    const unsavedSmtpRes = await app.request('/api/settings/test-email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        to: 'admin@example.com',
        emailProvider: 'smtp',
        emailFromAddress: 'unsaved@example.com',
        smtpHost: 'smtp.unsaved.local',
        smtpPort: 2525,
        smtpSecure: false,
        smtpUser: 'tester',
        smtpPass: unsavedSmtpPass,
      }),
    });
    expect(unsavedSmtpRes.status).toBe(200);
    expect(await unsavedSmtpRes.json()).toEqual({ ok: true, provider: 'smtp' });
    expect(smtpCalls).toHaveLength(1);
    expect(smtpCalls[0]!.config.host).toBe('smtp.unsaved.local');

    const rawAfterTest = getRawSettings(db);
    expect(rawAfterTest.emailProvider).toBe('resend');
    expect(rawAfterTest.emailFromAddress).toBe('saved@example.com');
    expect(rawAfterTest.smtpHost).toBeNull();
    expect(rawAfterTest.smtpPass).toBeNull();

    nextResendBehavior = 'fail_leak';
    const leakResendRes = await app.request('/api/settings/test-email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        to: 'admin@example.com',
        emailProvider: 'resend',
        resendApiKey: unsavedResendKey,
      }),
    });
    expect(leakResendRes.status).toBe(200);
    const leakResendText = await leakResendRes.text();
    expect(leakResendText).not.toContain(savedResendKey);
    expect(leakResendText).not.toContain(unsavedResendKey);
    const leakResendBody = JSON.parse(leakResendText) as { ok: boolean; error: string };
    expect(leakResendBody.ok).toBe(false);
    expect(leakResendBody.error).toContain('[REDACTED]');

    nextSmtpBehavior = 'fail_leak';
    const leakSmtpRes = await app.request('/api/settings/test-email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        to: 'admin@example.com',
        emailProvider: 'smtp',
        smtpHost: 'smtp.unsaved.local',
        smtpPort: 587,
        smtpPass: unsavedSmtpPass,
      }),
    });
    expect(leakSmtpRes.status).toBe(200);
    const leakSmtpText = await leakSmtpRes.text();
    expect(leakSmtpText).not.toContain(unsavedSmtpPass);
    expect(leakSmtpText).not.toContain(savedResendKey);
    const leakSmtpBody = JSON.parse(leakSmtpText) as { ok: boolean; error: string };
    expect(leakSmtpBody.ok).toBe(false);
    expect(leakSmtpBody.error).toContain('[REDACTED]');

    const badTestPayload = await app.request('/api/settings/test-email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ to: 'bad-email' }),
    });
    expect(badTestPayload.status).toBe(400);
  });

  test('ResendEmailProvider and SmtpEmailProvider forward inline CID attachments cleanly', async () => {
    const logoBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
    let resendBody: Record<string, unknown> | null = null;
    const resendProvider = new ResendEmailProvider({
      apiKey: 're_attach_test_key',
      fetchFn: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        resendBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return new Response(JSON.stringify({ id: 'email_att' }), { status: 200 });
      }) as typeof fetch,
    });

    await resendProvider.send({
      from: 'bro-watch <alerts@example.com>',
      to: 'user@example.com',
      subject: 'Inline logo',
      html: `<img src="cid:${BRAND_LOGO_CID}" />`,
      text: 'Inline logo',
      attachments: [
        {
          filename: BRAND_LOGO_FILENAME,
          content: logoBytes,
          contentType: 'image/png',
          contentId: BRAND_LOGO_CID,
        },
      ],
    });

    expect(resendBody).not.toBeNull();
    expect(resendBody!.attachments).toEqual([
      {
        filename: BRAND_LOGO_FILENAME,
        content: logoBytes.toString('base64'),
        content_type: 'image/png',
        content_id: BRAND_LOGO_CID,
      },
    ]);

    let capturedSmtpAttachments: SmtpMailAttachment[] | undefined;
    const smtpProvider = new SmtpEmailProvider({
      host: 'smtp.example.com',
      port: 587,
      secure: false,
      createTransport: () => ({
        sendMail: async (opts) => {
          capturedSmtpAttachments = opts.attachments;
        },
        close: () => {},
      }),
    });

    await smtpProvider.send({
      from: 'bro-watch <alerts@example.com>',
      to: 'user@example.com',
      subject: 'Inline logo SMTP',
      html: `<img src="cid:${BRAND_LOGO_CID}" />`,
      text: 'Inline logo SMTP',
      attachments: [
        {
          filename: BRAND_LOGO_FILENAME,
          content: logoBytes,
          contentType: 'image/png',
          contentId: BRAND_LOGO_CID,
        },
      ],
    });

    expect(capturedSmtpAttachments).toEqual([
      {
        filename: BRAND_LOGO_FILENAME,
        content: logoBytes,
        contentType: 'image/png',
        cid: BRAND_LOGO_CID,
        contentDisposition: 'inline',
      },
    ]);
  });

  test('Clean Editorial email renderer includes branding, posters, monograms, dark-mode CSS, sanitization, and DB fallback enrichment', async () => {
    expect(sanitizePosterUrl('https://images.metahub.space/poster/medium/tt15239678/img')).toBe(
      'https://images.metahub.space/poster/medium/tt15239678/img',
    );
    expect(sanitizePosterUrl('javascript:alert(1)')).toBeNull();
    expect(sanitizePosterUrl('data:image/svg+xml,<svg/>')).toBeNull();
    expect(sanitizePosterUrl('https://example.com/" onerror="alert(1)')).toBeNull();

    const fakeLogo = Buffer.from([1, 2, 3, 4]);
    const digest = renderDigestEmail(
      [
        {
          deliveryId: 1,
          eventType: 'request_resolved',
          requestId: 101,
          payload: {
            title: 'Dune: Part Two',
            year: '2024',
            mediaType: 'movie',
            status: 'available',
            posterUrl: 'https://images.metahub.space/poster/medium/tt15239678/img',
            fulfillmentNote: '4K HDR added',
            counts: { available: 1 },
          },
          createdAt: 1_700_000_000_000,
        },
        {
          deliveryId: 2,
          eventType: 'request_resolved',
          requestId: 102,
          payload: {
            title: 'Oppenheimer',
            year: '2023',
            mediaType: 'movie',
            status: 'declined',
            posterUrl: 'javascript:alert(1)',
            declineReason: 'Already in 4K library',
            creditRefunded: true,
          },
          createdAt: 1_700_000_001_000,
        },
      ],
      {
        audience: 'user',
        bucketKey: 'user:7',
        idempotencyKey: 'key-editorial',
        recipientUserId: 7,
      },
      {
        brandName: 'bro-watch',
        recipientUsername: 'alex',
        logoPng: fakeLogo,
      },
    );

    expect(digest.subject).toBe('[bro-watch] 2 request updates');
    expect(digest.html).toContain('prefers-color-scheme: dark');
    expect(digest.html).toContain(`src="cid:${BRAND_LOGO_CID}"`);
    expect(digest.html).toContain('>BRO<');
    expect(digest.html).toContain('>WATCH<');
    expect(digest.html).toContain('Hi alex,');
    expect(digest.html).toContain('https://images.metahub.space/poster/medium/tt15239678/img');
    expect(digest.html).not.toContain('javascript:');
    expect(digest.html).toContain('>OP<');
    expect(digest.html).toContain('Admin note:');
    expect(digest.html).toContain('4K HDR added');
    expect(digest.html).toContain('Reason:');
    expect(digest.html).toContain('Already in 4K library');
    expect(digest.html).toContain('1 request credit refunded');
    expect(digest.attachments).toHaveLength(1);
    expect(digest.attachments![0]!.contentId).toBe(BRAND_LOGO_CID);
    expect(digest.text).toContain('Hi alex,');
    expect(digest.text).toContain('[Ready to Watch] Dune: Part Two (2024)');
    expect(digest.text).toContain('[Declined] Oppenheimer (2023)');
    expect(digest.text).toContain('1 request credit refunded.');

    const testWithoutLogo = renderTestEmail({
      brandName: 'bro-watch',
      providerLabel: 'Resend',
      logoPng: null,
    });
    expect(testWithoutLogo.subject).toBe('[bro-watch] Test Email');
    expect(testWithoutLogo.html).not.toContain(`cid:${BRAND_LOGO_CID}`);
    expect(testWithoutLogo.html).toContain('>BRO<');
    expect(testWithoutLogo.attachments).toBeUndefined();

    const runtime = createAppRuntime({
      config: loadConfig({ ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: 'AdminPassword123!' }),
      dbPath: ':memory:',
    });
    runtimes.push(runtime);
    const adminCookie = await loginAs(runtime.app, 'admin', 'AdminPassword123!');

    const createUserRes = await runtime.app.request('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ username: 'maya', password: 'MayaPassword123!', role: 'user' }),
    });
    const mayaId = ((await createUserRes.json()) as { user: { id: number } }).user.id;

    const now = Date.now();
    const insertedReq = runtime.db
      .query(
        `INSERT INTO requests (
           user_id, media_type, imdb_id, title, year, poster_url, status, version, created_at, updated_at
         ) VALUES (?, 'series', 'tt11280740', 'Severance', '2022', 'https://images.metahub.space/poster/medium/tt11280740/img', 'available', 1, ?, ?)`,
      )
      .run(mayaId, now, now);
    const requestId = Number(insertedReq.lastInsertRowid);

    await runtime.app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        emailEnabled: true,
        emailFromAddress: 'alerts@example.com',
        resendApiKey: 're_test_fallback_1234',
      }),
    });

    const sent: EmailMessage[] = [];
    const notifier = new EmailNotifier({
      db: runtime.db,
      providerFactory: () => ({
        providerId: 'resend',
        send: async (msg) => {
          sent.push(msg);
        },
      }),
    });

    await notifier.sendDigest(
      'maya@example.com',
      [
        {
          deliveryId: 55,
          eventType: 'request_resolved',
          requestId,
          payload: {
            title: 'Severance',
            mediaType: 'series',
            status: 'available',
            counts: { available: 10 },
          },
          createdAt: now,
        },
      ],
      {
        audience: 'user',
        bucketKey: `user:${mayaId}`,
        idempotencyKey: 'fallback-key-1',
        recipientUserId: mayaId,
      },
    );

    expect(sent).toHaveLength(1);
    expect(sent[0]!.subject).toBe('[bro-watch] Severance — ready to watch');
    expect(sent[0]!.html).toContain('Hi maya,');
    expect(sent[0]!.html).toContain('https://images.metahub.space/poster/medium/tt11280740/img');
    expect(sent[0]!.html).toContain('(2022)');
    expect(sent[0]!.attachments).toHaveLength(1);
    expect(sent[0]!.attachments![0]!.contentId).toBe(BRAND_LOGO_CID);
  });
});
