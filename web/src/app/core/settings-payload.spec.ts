import { describe, expect, it } from 'bun:test';
import {
  DEFAULT_ADMIN_DIGEST,
  DEFAULT_SUBTITLE_PREFERRED_LANGUAGES,
  DEFAULT_USER_DIGEST,
  MAX_ADMIN_EMAIL_RECIPIENTS,
  MAX_DOWNLOADER_CONCURRENCY,
  MAX_SUBTITLE_PREFERRED_LANGUAGES,
  MIN_DOWNLOADER_CONCURRENCY,
  type NotificationsSettingsDraft,
  applyPickedLibraryRootPath,
  buildCreditsSettingsUpdatePayload,
  buildDownloaderUpdatePayload,
  buildJellyfinUpdatePayload,
  buildNotificationsSettingsUpdatePayload,
  buildOpenListUpdatePayload,
  buildOpenSubtitlesUpdatePayload,
  buildStorageUpdatePayload,
  buildStreamAddonUpdatePayload,
  buildTestEmailPayload,
  buildTestJellyfinPayload,
  buildTestManifestPayload,
  buildTestOpenListPayload,
  buildTestOpenSubtitlesPayload,
  clampDownloaderConcurrency,
  deriveLibraryRootLabelFromPath,
  formatSpeedLimitSetting,
  isValidDailyTime,
  isValidEmailAddress,
  isValidHttpUrl,
  isValidSubtitleLanguageCode,
  normalizeAdminEmailRecipients,
  normalizeExcludedLibraryIds,
  normalizeExcludedTags,
  normalizeOpenListBaseUrl,
  normalizeSubtitlePreferredLanguages,
  parseAdminEmailRecipientsInput,
  parseExcludedTagInput,
  parseSpeedLimit,
  parseSubtitleLanguagesInput,
  slugifyRootId,
  speedLimitToKbps,
  validateDigestSchedule,
  validateNotificationsSettingsDraft,
  validateOpenListDraft,
  validateOpenSubtitlesDraft,
  validateTestEmailDraft,
  validateTestOpenListDraft,
} from './settings-payload';

describe('Write-Only Settings Payload Builders', () => {
  it('omits aiostreamsManifestUrl when input is blank so stored secrets are never overwritten', () => {
    const payload = buildStreamAddonUpdatePayload({
      manifestUrlInput: '   ',
      clearManifestUrl: false,
      cachedOnlyDefault: true,
    });

    expect(payload).toEqual({ cachedOnlyDefault: true });
    expect('aiostreamsManifestUrl' in payload).toBe(false);
    expect('clearAIOStreamsUrl' in payload).toBe(false);
  });

  it('sends aiostreamsManifestUrl when provided and never sends clearAIOStreamsUrl together', () => {
    const payload = buildStreamAddonUpdatePayload({
      manifestUrlInput: '  https://addon.example.com/secret/manifest.json  ',
      clearManifestUrl: false,
      cachedOnlyDefault: false,
    });

    expect(payload).toEqual({
      cachedOnlyDefault: false,
      aiostreamsManifestUrl: 'https://addon.example.com/secret/manifest.json',
    });
    expect('clearAIOStreamsUrl' in payload).toBe(false);
  });

  it('sends clearAIOStreamsUrl exclusively when clearing stored manifest URL', () => {
    const payload = buildStreamAddonUpdatePayload({
      manifestUrlInput: 'https://ignored.example.com/manifest.json',
      clearManifestUrl: true,
      cachedOnlyDefault: true,
    });

    expect(payload).toEqual({
      cachedOnlyDefault: true,
      clearAIOStreamsUrl: true,
    });
    expect('aiostreamsManifestUrl' in payload).toBe(false);
  });

  it('omits jellyfinApiKey when blank and preserves existing stored API key', () => {
    const payload = buildJellyfinUpdatePayload({
      jellyfinEnabled: true,
      jellyfinUrl: '  http://192.168.1.10:8096  ',
      apiKeyInput: '',
      clearApiKey: false,
    });

    expect(payload).toEqual({
      jellyfinEnabled: true,
      jellyfinUrl: 'http://192.168.1.10:8096',
    });
    expect('jellyfinApiKey' in payload).toBe(false);
    expect('clearJellyfinApiKey' in payload).toBe(false);
  });

  it('sends clearJellyfinApiKey exclusively and normalizes blank jellyfinUrl to null', () => {
    const payload = buildJellyfinUpdatePayload({
      jellyfinEnabled: false,
      jellyfinUrl: '   ',
      apiKeyInput: 'should-not-be-sent',
      clearApiKey: true,
    });

    expect(payload).toEqual({
      jellyfinEnabled: false,
      jellyfinUrl: null,
      clearJellyfinApiKey: true,
    });
    expect('jellyfinApiKey' in payload).toBe(false);
  });

  it('normalizes libraryRoots and omits blank jellyfinPath', () => {
    const payload = buildStorageUpdatePayload({
      jellyfinNamingEnabled: true,
      libraryRoots: [
        {
          id: ' movies ',
          label: ' Movies ',
          containerPath: ' /media/movies ',
          jellyfinPath: ' /data/movies ',
        },
        {
          id: 'tv',
          label: 'TV Shows',
          containerPath: '/media/tv',
          jellyfinPath: '   ',
        },
      ],
    });

    expect(payload).toEqual({
      jellyfinNamingEnabled: true,
      libraryRoots: [
        {
          id: 'movies',
          label: 'Movies',
          containerPath: '/media/movies',
          jellyfinPath: '/data/movies',
        },
        {
          id: 'tv',
          label: 'TV Shows',
          containerPath: '/media/tv',
        },
      ],
    });
  });

  it('builds downloader settings payload with clean integers and default unlimited speed', () => {
    expect(
      buildDownloaderUpdatePayload({
        maxConcurrentDownloads: 4,
        downloadSplit: 12,
        downloadSpeedLimit: '',
      }),
    ).toEqual({
      maxConcurrentDownloads: 4,
      downloadSplit: 12,
      downloadSpeedLimit: '0',
    });

    expect(
      buildDownloaderUpdatePayload({
        maxConcurrentDownloads: 3,
        downloadSplit: 16,
        downloadSpeedLimit: '50M',
        downloadPerFileSpeedLimit: '15M',
      }),
    ).toEqual({
      maxConcurrentDownloads: 3,
      downloadSplit: 16,
      downloadSpeedLimit: '50M',
      downloadPerFileSpeedLimit: '15M',
    });

    expect(parseSpeedLimit('0')).toEqual({ value: 0, unit: 'M' });
    expect(parseSpeedLimit('25M')).toEqual({ value: 25, unit: 'M' });
    expect(parseSpeedLimit('500K')).toEqual({ value: 500, unit: 'K' });
    expect(parseSpeedLimit('2G')).toEqual({ value: 2048, unit: 'M' });
    expect(formatSpeedLimitSetting(0, 'M')).toBe('0');
    expect(formatSpeedLimitSetting(15, 'M')).toBe('15M');
    expect(formatSpeedLimitSetting(512, 'K')).toBe('512K');
    expect(speedLimitToKbps(10, 'M')).toBe(10240);
    expect(speedLimitToKbps(500, 'K')).toBe(500);
  });

  it('builds test payloads omitting blank secrets so backend tests saved credentials', () => {
    expect(buildTestManifestPayload('   ')).toEqual({});
    expect(buildTestManifestPayload(' https://addon.example.com/manifest.json ')).toEqual({
      manifestUrl: 'https://addon.example.com/manifest.json',
    });

    expect(buildTestJellyfinPayload('', '')).toEqual({});
    expect(buildTestJellyfinPayload(' http://jf:8096 ', '')).toEqual({
      jellyfinUrl: 'http://jf:8096',
    });
    expect(buildTestJellyfinPayload('http://jf:8096', ' secret-token ')).toEqual({
      jellyfinUrl: 'http://jf:8096',
      jellyfinApiKey: 'secret-token',
    });
  });

  it('generates unique library root slug IDs', () => {
    expect(slugifyRootId('Movies', [])).toBe('movies');
    expect(slugifyRootId('Movies', ['movies'])).toBe('movies-2');
    expect(slugifyRootId('4K Movies!', ['4k-movies', '4k-movies-2'])).toBe('4k-movies-3');
  });

  it('derives labels and applies picked Library Root paths for add and row targets without clobbering custom fields', () => {
    expect(deriveLibraryRootLabelFromPath('/media/rclone/gdrive/movies')).toBe('Movies');
    expect(deriveLibraryRootLabelFromPath('/')).toBe('Media');

    // Add mode appends with unique slug
    const addedFirst = applyPickedLibraryRootPath([], { kind: 'add' }, '/mnt/disk1/movies');
    expect(addedFirst).toEqual([
      { id: 'movies', label: 'Movies', containerPath: '/mnt/disk1/movies', jellyfinPath: '' },
    ]);

    const addedSecond = applyPickedLibraryRootPath(
      addedFirst,
      { kind: 'add' },
      '/mnt/disk2/movies',
    );
    expect(addedSecond[1]).toEqual({
      id: 'movies-2',
      label: 'Movies',
      containerPath: '/mnt/disk2/movies',
      jellyfinPath: '',
    });

    // Row mode preserves existing custom label, id, and jellyfinPath
    const existingRows = [
      {
        id: 'custom-movies',
        label: '4K Movies',
        containerPath: '/old/movies',
        jellyfinPath: '/jf/movies',
      },
      {
        id: '',
        label: 'Anime',
        containerPath: '',
        jellyfinPath: '',
      },
      {
        id: 'library',
        label: '',
        containerPath: '',
        jellyfinPath: '',
      },
    ];

    const updatedCustom = applyPickedLibraryRootPath(
      existingRows,
      { kind: 'row', index: 0 },
      '/mnt/user/movies',
    );
    expect(updatedCustom[0]).toEqual({
      id: 'custom-movies',
      label: '4K Movies',
      containerPath: '/mnt/user/movies',
      jellyfinPath: '/jf/movies',
    });

    // Row mode with non-blank label and blank id derives id from label
    const updatedBlankId = applyPickedLibraryRootPath(
      existingRows,
      { kind: 'row', index: 1 },
      '/mnt/user/japanese-shows',
    );
    expect(updatedBlankId[1]).toEqual({
      id: 'anime',
      label: 'Anime',
      containerPath: '/mnt/user/japanese-shows',
      jellyfinPath: '',
    });

    // Row mode with fresh empty-row placeholder replaces default "library" id and blank label
    const updatedPlaceholder = applyPickedLibraryRootPath(
      existingRows,
      { kind: 'row', index: 2 },
      '/mnt/user/tv',
    );
    expect(updatedPlaceholder[2]).toEqual({
      id: 'tv',
      label: 'Tv',
      containerPath: '/mnt/user/tv',
      jellyfinPath: '',
    });
  });

  it('clamps Downloader concurrency and split values cleanly to 1-16', () => {
    expect(MIN_DOWNLOADER_CONCURRENCY).toBe(1);
    expect(MAX_DOWNLOADER_CONCURRENCY).toBe(16);
    expect(clampDownloaderConcurrency(0, 3)).toBe(1);
    expect(clampDownloaderConcurrency(-5, 3)).toBe(1);
    expect(clampDownloaderConcurrency(17, 3)).toBe(16);
    expect(clampDownloaderConcurrency('24', 3)).toBe(16);
    expect(clampDownloaderConcurrency('8', 3)).toBe(8);
    expect(clampDownloaderConcurrency('   ', 4)).toBe(4);
    expect(clampDownloaderConcurrency(Number.NaN, 12)).toBe(12);
    expect(clampDownloaderConcurrency(7.9, 3)).toBe(7);
  });

  it('normalizes and serializes jellyfinExcludedLibraryIds and jellyfinExcludedTags in Jellyfin payload', () => {
    const payload = buildJellyfinUpdatePayload({
      jellyfinEnabled: true,
      jellyfinUrl: 'http://192.168.1.10:8096',
      apiKeyInput: '',
      clearApiKey: false,
      jellyfinExcludedLibraryIds: [' lib-private ', '', 'lib-archive', 'lib-private', '   '],
      jellyfinExcludedTags: [' Private ', 'HIDDEN', 'private', '', 'Kids-Only '],
    });

    expect(payload).toEqual({
      jellyfinEnabled: true,
      jellyfinUrl: 'http://192.168.1.10:8096',
      jellyfinExcludedLibraryIds: ['lib-private', 'lib-archive'],
      jellyfinExcludedTags: ['private', 'hidden', 'kids-only'],
    });
  });

  it('parses comma-separated excluded tag input and normalizes library IDs and tags', () => {
    expect(parseExcludedTagInput(' Private, HIDDEN , , private ,  archive ')).toEqual([
      'private',
      'hidden',
      'archive',
    ]);
    expect(normalizeExcludedLibraryIds([' lib-a ', 'lib-b', 'lib-a', ''])).toEqual([
      'lib-a',
      'lib-b',
    ]);
    expect(normalizeExcludedTags([' TagOne ', 'tagone', 'TAGTWO', '   '])).toEqual([
      'tagone',
      'tagtwo',
    ]);
  });

  it('builds request credits and timezone settings payload cleanly', () => {
    expect(
      buildCreditsSettingsUpdatePayload({
        creditsEnabled: true,
        defaultDailyCredits: 5,
        serverTimezone: '  Asia/Singapore  ',
      }),
    ).toEqual({
      creditsEnabled: true,
      defaultDailyCredits: 5,
      serverTimezone: 'Asia/Singapore',
    });

    expect(
      buildCreditsSettingsUpdatePayload({
        creditsEnabled: false,
        defaultDailyCredits: 0,
        serverTimezone: '   ',
      }),
    ).toEqual({
      creditsEnabled: false,
      defaultDailyCredits: 0,
      serverTimezone: 'UTC',
    });

    expect(
      buildCreditsSettingsUpdatePayload({
        creditsEnabled: true,
        defaultDailyCredits: 2500,
        serverTimezone: 'America/New_York',
      }),
    ).toEqual({
      creditsEnabled: true,
      defaultDailyCredits: 1000,
      serverTimezone: 'America/New_York',
    });
  });
});

function createValidNotificationsDraft(
  overrides: Partial<NotificationsSettingsDraft> = {},
): NotificationsSettingsDraft {
  return {
    emailEnabled: true,
    emailProvider: 'resend',
    emailFromAddress: 'noreply@example.com',
    emailFromName: 'bro-watch',
    resendApiKeyInput: '',
    clearResendApiKey: false,
    smtpHost: '',
    smtpPort: 587,
    smtpSecure: false,
    smtpUser: '',
    smtpPassInput: '',
    clearSmtpPassword: false,
    adminEmailRecipients: [],
    adminDigest: { ...DEFAULT_ADMIN_DIGEST },
    userDigest: { ...DEFAULT_USER_DIGEST },
    suppressEmailIfReadInApp: true,
    notifyAdminOnDownloadFailed: false,
    ...overrides,
  };
}

describe('Notifications & Email Settings Validation and Payloads', () => {
  it('validates email addresses and 24-hour HH:MM daily times strictly', () => {
    expect(isValidEmailAddress('admin@example.com')).toBe(true);
    expect(isValidEmailAddress('  user+tag@mail.example.co.uk  ')).toBe(true);
    expect(isValidEmailAddress('not-an-email')).toBe(false);
    expect(isValidEmailAddress('missing-domain@')).toBe(false);
    expect(isValidEmailAddress('bad..dots@example.com')).toBe(false);
    expect(isValidEmailAddress('bad@example..com')).toBe(false);
    expect(isValidEmailAddress('bad\r\n@example.com')).toBe(false);

    expect(isValidDailyTime('00:00')).toBe(true);
    expect(isValidDailyTime('09:05')).toBe(true);
    expect(isValidDailyTime('23:59')).toBe(true);
    expect(isValidDailyTime('9:00')).toBe(false);
    expect(isValidDailyTime('24:00')).toBe(false);
    expect(isValidDailyTime('12:60')).toBe(false);
    expect(isValidDailyTime('morning')).toBe(false);
  });

  it('rejects invalid email addresses, invalid HH:MM times, and maxWaitMinutes < debounceMinutes before submit', () => {
    expect(
      validateNotificationsSettingsDraft(
        createValidNotificationsDraft({ emailEnabled: true, emailFromAddress: '   ' }),
      ),
    ).toContain('From Address is required');

    expect(
      validateNotificationsSettingsDraft(
        createValidNotificationsDraft({ emailEnabled: false, emailFromAddress: '' }),
      ),
    ).toBeNull();

    expect(
      validateNotificationsSettingsDraft(
        createValidNotificationsDraft({ emailFromAddress: 'invalid-from' }),
      ),
    ).toContain('From Address must be a valid email address');

    expect(
      validateNotificationsSettingsDraft(
        createValidNotificationsDraft({ adminEmailRecipients: ['good@example.com', 'bad-email'] }),
      ),
    ).toContain('Invalid static admin recipient');

    expect(
      validateNotificationsSettingsDraft(
        createValidNotificationsDraft({
          adminDigest: { ...DEFAULT_ADMIN_DIGEST, debounceMinutes: 30, maxWaitMinutes: 15 },
        }),
      ),
    ).toContain('max wait (15m) must be greater than or equal to the quiet window (30m)');

    expect(
      validateNotificationsSettingsDraft(
        createValidNotificationsDraft({
          userDigest: { ...DEFAULT_USER_DIGEST, dailyTime: '25:10' },
        }),
      ),
    ).toContain('24-hour HH:MM');

    expect(
      validateDigestSchedule(
        { ...DEFAULT_ADMIN_DIGEST, intervalHours: 0 },
        'Admin digest schedule',
      ),
    ).toContain('1 and 24 hours');

    expect(
      validateNotificationsSettingsDraft(
        createValidNotificationsDraft({ smtpHost: 'smtp bad host' }),
      ),
    ).toContain('SMTP Host');

    expect(
      validateNotificationsSettingsDraft(createValidNotificationsDraft({ smtpPort: 70000 })),
    ).toContain('SMTP Port');

    const tooMany = Array.from(
      { length: MAX_ADMIN_EMAIL_RECIPIENTS + 1 },
      (_, idx) => `admin${idx}@example.com`,
    );
    expect(
      validateNotificationsSettingsDraft(
        createValidNotificationsDraft({ adminEmailRecipients: tooMany }),
      ),
    ).toContain(`At most ${MAX_ADMIN_EMAIL_RECIPIENTS}`);
  });

  it('builds write-only PUT /api/settings payload omitting blank secrets and enforcing clear* exclusivity', () => {
    const preservedPayload = buildNotificationsSettingsUpdatePayload(
      createValidNotificationsDraft({
        emailFromAddress: '  noreply@example.com  ',
        emailFromName: '   ',
        resendApiKeyInput: '   ',
        clearResendApiKey: false,
        smtpPassInput: '',
        clearSmtpPassword: false,
        adminEmailRecipients: [' Ops@Example.com ', 'ops@example.com', 'Admin2@Example.com'],
      }),
    );

    expect(preservedPayload).toEqual({
      emailEnabled: true,
      emailProvider: 'resend',
      emailFromAddress: 'noreply@example.com',
      emailFromName: 'bro-watch',
      smtpHost: null,
      smtpPort: 587,
      smtpSecure: false,
      smtpUser: null,
      adminEmailRecipients: ['ops@example.com', 'admin2@example.com'],
      adminDigest: { ...DEFAULT_ADMIN_DIGEST },
      userDigest: { ...DEFAULT_USER_DIGEST },
      suppressEmailIfReadInApp: true,
      notifyAdminOnDownloadFailed: false,
    });
    expect('resendApiKey' in preservedPayload).toBe(false);
    expect('clearResendApiKey' in preservedPayload).toBe(false);
    expect('smtpPass' in preservedPayload).toBe(false);
    expect('clearSmtpPassword' in preservedPayload).toBe(false);

    const clearPayload = buildNotificationsSettingsUpdatePayload(
      createValidNotificationsDraft({
        resendApiKeyInput: 're_ignored_when_clearing',
        clearResendApiKey: true,
        smtpPassInput: 'smtp_ignored_when_clearing',
        clearSmtpPassword: true,
      }),
    );
    expect(clearPayload.clearResendApiKey).toBe(true);
    expect('resendApiKey' in clearPayload).toBe(false);
    expect(clearPayload.clearSmtpPassword).toBe(true);
    expect('smtpPass' in clearPayload).toBe(false);

    const setSecretsPayload = buildNotificationsSettingsUpdatePayload(
      createValidNotificationsDraft({
        emailProvider: 'smtp',
        resendApiKeyInput: '  dummy-resend-key  ',
        smtpHost: '  relay.example.test  ',
        smtpPort: 465,
        smtpSecure: true,
        smtpUser: '  test-user  ',
        smtpPassInput: '  dummy-pass-value  ',
        notifyAdminOnDownloadFailed: true,
        suppressEmailIfReadInApp: false,
      }),
    );
    expect(setSecretsPayload.resendApiKey).toBe('dummy-resend-key');
    expect('clearResendApiKey' in setSecretsPayload).toBe(false);
    expect(setSecretsPayload.smtpHost).toBe('relay.example.test');
    expect(setSecretsPayload.smtpPort).toBe(465);
    expect(setSecretsPayload.smtpSecure).toBe(true);
    expect(setSecretsPayload.smtpUser).toBe('test-user');
    expect(setSecretsPayload.smtpPass).toBe('dummy-pass-value');
    expect('clearSmtpPassword' in setSecretsPayload).toBe(false);
    expect(setSecretsPayload.notifyAdminOnDownloadFailed).toBe(true);
    expect(setSecretsPayload.suppressEmailIfReadInApp).toBe(false);
  });

  it('parses and normalizes admin email recipient inputs cleanly', () => {
    expect(
      parseAdminEmailRecipientsInput(
        ' Alice@Example.com, bad-addr; bob@example.com\nalice@example.com ',
      ),
    ).toEqual({
      valid: ['alice@example.com', 'bob@example.com'],
      invalid: ['bad-addr'],
    });
    expect(normalizeAdminEmailRecipients([' A@B.CO ', 'a@b.co', ''])).toEqual(['a@b.co']);
  });

  it('validates and builds POST /api/settings/test-email payloads with unsaved overrides', () => {
    expect(
      validateTestEmailDraft({
        to: 'bad-to',
        emailProvider: 'resend',
        emailFromAddress: 'noreply@example.com',
        emailFromName: 'bro-watch',
        resendApiKeyInput: '',
        clearResendApiKey: false,
        smtpHost: '',
        smtpPort: 587,
        smtpSecure: false,
        smtpUser: '',
        smtpPassInput: '',
        clearSmtpPassword: false,
      }),
    ).toContain('valid recipient email');

    expect(
      validateTestEmailDraft({
        to: 'test@example.com',
        emailProvider: 'smtp',
        emailFromAddress: 'noreply@example.com',
        emailFromName: 'bro-watch',
        resendApiKeyInput: '',
        clearResendApiKey: false,
        smtpHost: '   ',
        smtpPort: 587,
        smtpSecure: false,
        smtpUser: '',
        smtpPassInput: '',
        clearSmtpPassword: false,
      }),
    ).toContain('SMTP Host');

    const resendPayload = buildTestEmailPayload({
      to: '  test@example.test  ',
      emailProvider: 'resend',
      emailFromAddress: '  noreply@example.test  ',
      emailFromName: '  Bro Watch  ',
      resendApiKeyInput: '  dummy-test-key  ',
      clearResendApiKey: false,
      smtpHost: 'relay.ignored.test',
      smtpPort: 587,
      smtpSecure: false,
      smtpUser: 'test-ignored',
      smtpPassInput: 'test-ignored',
      clearSmtpPassword: false,
    });
    expect(resendPayload).toEqual({
      to: 'test@example.test',
      emailProvider: 'resend',
      emailFromAddress: 'noreply@example.test',
      emailFromName: 'Bro Watch',
      resendApiKey: 'dummy-test-key',
    });
    expect('smtpHost' in resendPayload).toBe(false);
    expect('smtpPass' in resendPayload).toBe(false);

    const smtpClearPayload = buildTestEmailPayload({
      to: 'test@example.test',
      emailProvider: 'smtp',
      emailFromAddress: 'noreply@example.test',
      emailFromName: '',
      resendApiKeyInput: 'test-ignored',
      clearResendApiKey: true,
      smtpHost: '  relay.example.test  ',
      smtpPort: 465,
      smtpSecure: true,
      smtpUser: '  test-user@example.test  ',
      smtpPassInput: 'test-ignored',
      clearSmtpPassword: true,
    });
    expect(smtpClearPayload).toEqual({
      to: 'test@example.test',
      emailProvider: 'smtp',
      emailFromAddress: 'noreply@example.test',
      emailFromName: 'bro-watch',
      smtpHost: 'relay.example.test',
      smtpPort: 465,
      smtpSecure: true,
      smtpUser: 'test-user@example.test',
      clearSmtpPassword: true,
    });
    expect('smtpPass' in smtpClearPayload).toBe(false);
    expect('resendApiKey' in smtpClearPayload).toBe(false);
    expect('clearResendApiKey' in smtpClearPayload).toBe(false);
  });
});

describe('OpenSubtitles Settings Validation and Payloads', () => {
  it('validates, parses, and normalizes subtitle language codes cleanly', () => {
    expect(DEFAULT_SUBTITLE_PREFERRED_LANGUAGES).toEqual(['en', 'zh-cn', 'zh-tw']);
    expect(isValidSubtitleLanguageCode('en')).toBe(true);
    expect(isValidSubtitleLanguageCode('ZH-CN')).toBe(true);
    expect(isValidSubtitleLanguageCode('pt-br')).toBe(true);
    expect(isValidSubtitleLanguageCode('a')).toBe(false);
    expect(isValidSubtitleLanguageCode('en_US')).toBe(false);
    expect(isValidSubtitleLanguageCode('../en')).toBe(false);

    expect(parseSubtitleLanguagesInput(' EN, zh-CN ; bad_code ja\nEN ')).toEqual({
      valid: ['en', 'zh-cn', 'ja'],
      invalid: ['bad_code'],
    });
    expect(normalizeSubtitlePreferredLanguages([' EN ', 'zh-cn', 'en', 'invalid!'])).toEqual([
      'en',
      'zh-cn',
    ]);
  });

  it('rejects invalid languages, >20 preferred languages, and multiline usernames', () => {
    expect(
      validateOpenSubtitlesDraft({
        apiKeyInput: '',
        clearApiKey: false,
        username: 'user\nname',
        passwordInput: '',
        clearPassword: false,
        preferredLanguages: ['en'],
      }),
    ).toContain('username');

    expect(
      validateOpenSubtitlesDraft({
        apiKeyInput: '',
        clearApiKey: false,
        username: '',
        passwordInput: '',
        clearPassword: false,
        preferredLanguages: ['en', 'bad_lang'],
      }),
    ).toContain('Invalid subtitle language code');

    const tooMany = Array.from(
      { length: MAX_SUBTITLE_PREFERRED_LANGUAGES + 1 },
      (_, idx) => `l${String.fromCharCode(97 + (idx % 26))}-${String(idx).padStart(2, '0')}`,
    );
    expect(
      validateOpenSubtitlesDraft({
        apiKeyInput: '',
        clearApiKey: false,
        username: '',
        passwordInput: '',
        clearPassword: false,
        preferredLanguages: tooMany,
      }),
    ).toContain(`At most ${MAX_SUBTITLE_PREFERRED_LANGUAGES}`);

    expect(
      validateOpenSubtitlesDraft({
        apiKeyInput: '',
        clearApiKey: false,
        username: 'subber',
        passwordInput: '',
        clearPassword: false,
        preferredLanguages: ['en', 'zh-cn', 'zh-tw'],
      }),
    ).toBeNull();
  });

  it('builds write-only OpenSubtitles PUT /api/settings payloads preserving blank secrets and enforcing clear* exclusivity', () => {
    const preserved = buildOpenSubtitlesUpdatePayload({
      apiKeyInput: '   ',
      clearApiKey: false,
      username: '  ',
      passwordInput: '',
      clearPassword: false,
      preferredLanguages: ['EN', 'zh-cn', 'en'],
    });
    expect(preserved).toEqual({
      opensubtitlesUsername: null,
      subtitlePreferredLanguages: ['en', 'zh-cn'],
    });
    expect('opensubtitlesApiKey' in preserved).toBe(false);
    expect('clearOpensubtitlesApiKey' in preserved).toBe(false);
    expect('opensubtitlesPassword' in preserved).toBe(false);
    expect('clearOpensubtitlesPassword' in preserved).toBe(false);

    const setAll = buildOpenSubtitlesUpdatePayload({
      apiKeyInput: '  dummy-os-key-value  ',
      clearApiKey: false,
      username: '  dummy-user  ',
      passwordInput: '  dummy-pass-value  ',
      clearPassword: false,
      preferredLanguages: ['en', 'zh-tw'],
    });
    expect(setAll).toEqual({
      opensubtitlesApiKey: 'dummy-os-key-value',
      opensubtitlesUsername: 'dummy-user',
      opensubtitlesPassword: 'dummy-pass-value',
      subtitlePreferredLanguages: ['en', 'zh-tw'],
    });

    const cleared = buildOpenSubtitlesUpdatePayload({
      apiKeyInput: 'dummy-ignored-key',
      clearApiKey: true,
      username: '',
      passwordInput: 'dummy-ignored-pass',
      clearPassword: true,
      preferredLanguages: ['en'],
    });
    expect(cleared).toEqual({
      clearOpensubtitlesApiKey: true,
      opensubtitlesUsername: null,
      clearOpensubtitlesPassword: true,
      subtitlePreferredLanguages: ['en'],
    });
    expect('opensubtitlesApiKey' in cleared).toBe(false);
    expect('opensubtitlesPassword' in cleared).toBe(false);
  });

  it('builds strict POST /api/settings/test-opensubtitles payloads without preferredLanguages', () => {
    const withOverrides = buildTestOpenSubtitlesPayload({
      apiKeyInput: '  dummy-test-key  ',
      clearApiKey: false,
      username: '  dummy-test-user  ',
      passwordInput: '  dummy-test-pass  ',
      clearPassword: false,
    });
    expect(withOverrides).toEqual({
      opensubtitlesApiKey: 'dummy-test-key',
      opensubtitlesUsername: 'dummy-test-user',
      opensubtitlesPassword: 'dummy-test-pass',
    });
    expect('subtitlePreferredLanguages' in withOverrides).toBe(false);

    const withClears = buildTestOpenSubtitlesPayload({
      apiKeyInput: 'dummy-ignored',
      clearApiKey: true,
      username: '   ',
      passwordInput: 'dummy-ignored',
      clearPassword: true,
    });
    expect(withClears).toEqual({
      clearOpensubtitlesApiKey: true,
      opensubtitlesUsername: null,
      clearOpensubtitlesPassword: true,
    });
    expect('opensubtitlesApiKey' in withClears).toBe(false);
    expect('opensubtitlesPassword' in withClears).toBe(false);
  });
});

describe('OpenList Settings Validation and Payloads', () => {
  it('validates and normalizes HTTP(S) OpenList base URLs strictly', () => {
    expect(isValidHttpUrl('http://192.168.1.50:5244')).toBe(true);
    expect(isValidHttpUrl('https://openlist.example.com/sub/')).toBe(true);
    expect(isValidHttpUrl('  http://localhost:5244  ')).toBe(true);
    expect(isValidHttpUrl('')).toBe(false);
    expect(isValidHttpUrl('   ')).toBe(false);
    expect(isValidHttpUrl('ftp://192.168.1.50:5244')).toBe(false);
    expect(isValidHttpUrl('javascript:alert(1)')).toBe(false);
    expect(isValidHttpUrl('192.168.1.50:5244')).toBe(false);
    expect(isValidHttpUrl('http://')).toBe(false);
    expect(isValidHttpUrl('http://openlist.local\n/evil')).toBe(false);

    expect(normalizeOpenListBaseUrl('  http://192.168.1.50:5244///  ')).toBe(
      'http://192.168.1.50:5244',
    );
    expect(normalizeOpenListBaseUrl('   ')).toBeNull();
  });

  it('validates OpenList save drafts and test drafts before network requests', () => {
    expect(
      validateOpenListDraft({
        openlistEnabled: true,
        openlistUrl: '   ',
        tokenInput: '',
        clearToken: false,
        openlistDownloadMode: 'proxy',
      }),
    ).toContain('OpenList Base URL is required');

    expect(
      validateOpenListDraft({
        openlistEnabled: false,
        openlistUrl: '   ',
        tokenInput: '',
        clearToken: false,
        openlistDownloadMode: 'proxy',
      }),
    ).toBeNull();

    expect(
      validateOpenListDraft({
        openlistEnabled: false,
        openlistUrl: 'ftp://nas.local:5244',
        tokenInput: '',
        clearToken: false,
        openlistDownloadMode: 'proxy',
      }),
    ).toContain('http:// or https://');

    expect(
      validateOpenListDraft({
        openlistEnabled: true,
        openlistUrl: 'http://192.168.1.50:5244',
        tokenInput: 't'.repeat(513),
        clearToken: false,
        openlistDownloadMode: 'proxy',
      }),
    ).toContain('512 characters');

    expect(
      validateOpenListDraft({
        openlistEnabled: true,
        openlistUrl: 'http://192.168.1.50:5244',
        tokenInput: 't'.repeat(513),
        clearToken: true,
        openlistDownloadMode: 'direct',
      }),
    ).toBeNull();

    expect(
      validateOpenListDraft({
        openlistEnabled: true,
        openlistUrl: 'https://openlist.example.com',
        tokenInput: 'valid-token',
        clearToken: false,
        openlistDownloadMode: 'invalid' as 'proxy',
      }),
    ).toContain('download mode');

    expect(
      validateTestOpenListDraft({
        openlistUrl: '   ',
        tokenInput: '',
        clearToken: false,
      }),
    ).toContain('Enter an OpenList Base URL');

    expect(
      validateTestOpenListDraft({
        openlistUrl: 'not-a-url',
        tokenInput: '',
        clearToken: false,
      }),
    ).toContain('http:// or https://');

    expect(
      validateTestOpenListDraft({
        openlistUrl: 'http://192.168.1.50:5244',
        tokenInput: 't'.repeat(513),
        clearToken: false,
      }),
    ).toContain('512 characters');

    expect(
      validateTestOpenListDraft({
        openlistUrl: 'http://192.168.1.50:5244',
        tokenInput: '',
        clearToken: false,
      }),
    ).toBeNull();
  });

  it('builds write-only OpenList PUT /api/settings payloads preserving blank tokens and enforcing clearOpenlistToken exclusivity', () => {
    const unchangedToken = buildOpenListUpdatePayload({
      openlistEnabled: true,
      openlistUrl: '  http://192.168.1.50:5244/  ',
      tokenInput: '   ',
      clearToken: false,
      openlistDownloadMode: 'proxy',
    });
    expect(unchangedToken).toEqual({
      openlistEnabled: true,
      openlistUrl: 'http://192.168.1.50:5244',
      openlistDownloadMode: 'proxy',
    });
    expect('openlistToken' in unchangedToken).toBe(false);
    expect('clearOpenlistToken' in unchangedToken).toBe(false);

    const withNewToken = buildOpenListUpdatePayload({
      openlistEnabled: true,
      openlistUrl: 'https://openlist.example.com/',
      tokenInput: '  alist-static-admin-token  ',
      clearToken: false,
      openlistDownloadMode: 'direct',
    });
    expect(withNewToken).toEqual({
      openlistEnabled: true,
      openlistUrl: 'https://openlist.example.com',
      openlistToken: 'alist-static-admin-token',
      openlistDownloadMode: 'direct',
    });
    expect('clearOpenlistToken' in withNewToken).toBe(false);

    const cleared = buildOpenListUpdatePayload({
      openlistEnabled: false,
      openlistUrl: '   ',
      tokenInput: 'must-not-be-sent',
      clearToken: true,
      openlistDownloadMode: 'proxy',
    });
    expect(cleared).toEqual({
      openlistEnabled: false,
      openlistUrl: null,
      clearOpenlistToken: true,
      openlistDownloadMode: 'proxy',
    });
    expect('openlistToken' in cleared).toBe(false);
  });

  it('builds strict POST /api/settings/test-openlist payloads with draft overrides and no extra keys', () => {
    const withToken = buildTestOpenListPayload({
      openlistUrl: '  http://192.168.1.50:5244/  ',
      tokenInput: '  unsaved-token  ',
      clearToken: false,
    });
    expect(withToken).toEqual({
      openlistUrl: 'http://192.168.1.50:5244',
      openlistToken: 'unsaved-token',
    });
    expect('openlistEnabled' in withToken).toBe(false);
    expect('openlistDownloadMode' in withToken).toBe(false);
    expect('clearOpenlistToken' in withToken).toBe(false);

    const usingSavedToken = buildTestOpenListPayload({
      openlistUrl: 'http://192.168.1.50:5244',
      tokenInput: '   ',
      clearToken: false,
    });
    expect(usingSavedToken).toEqual({
      openlistUrl: 'http://192.168.1.50:5244',
    });
    expect('openlistToken' in usingSavedToken).toBe(false);
    expect('clearOpenlistToken' in usingSavedToken).toBe(false);

    const withClearToken = buildTestOpenListPayload({
      openlistUrl: '   ',
      tokenInput: 'ignored-when-cleared',
      clearToken: true,
    });
    expect(withClearToken).toEqual({
      openlistUrl: null,
      clearOpenlistToken: true,
    });
    expect('openlistToken' in withClearToken).toBe(false);
  });
});
