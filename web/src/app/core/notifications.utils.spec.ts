import { describe, expect, it } from 'bun:test';
import type { NotificationDTO, NotificationTargetDTO, RequestDTO } from './models';
import {
  applyNotificationReadInList,
  buildCreateRequestNotifyTargets,
  computeInitialNotifySelection,
  formatRelativeNotificationTime,
  formatUnreadBadgeCount,
  isRequestSubmitBlockedByEmail,
  isTargetEmailSelected,
  mergeFocusedRequestIntoList,
  parseFocusedRequestIdParam,
  resolveNotificationNavigation,
  toggleSelectedTargetEmail,
  upsertNotificationInList,
  validateEmailTargetInput,
} from './notifications.utils';

function makeTarget(overrides: Partial<NotificationTargetDTO> = {}): NotificationTargetDTO {
  return {
    id: 1,
    userId: 2,
    channel: 'email',
    target: 'alex@example.com',
    label: null,
    isDefault: false,
    receiveAdminAlerts: false,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makeNotification(overrides: Partial<NotificationDTO> = {}): NotificationDTO {
  return {
    id: 1,
    userId: 2,
    category: 'request_resolved',
    requestId: 42,
    title: 'Severance is now available',
    body: 'All requested episodes are ready to watch.',
    metadata: {},
    readAt: null,
    createdAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makeRequest(id: number): RequestDTO {
  return {
    id,
    userId: 2,
    mediaType: 'movie',
    imdbId: 'tt15239678',
    title: `Movie #${id}`,
    year: '2024',
    posterUrl: null,
    note: null,
    status: 'pending',
    fulfillmentMode: null,
    fulfillmentNote: null,
    declineReason: null,
    version: 1,
    counts: {
      total: 1,
      available: 0,
      downloading: 0,
      pending: 1,
      failed: 0,
      declined: 0,
      cancelled: 0,
    },
    progress: 0,
    items: [],
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
  };
}

describe('notifications.utils', () => {
  it('validates email targets, normalizes case, blocks duplicates and enforces the 5-target cap', () => {
    const existing = [
      makeTarget({ id: 1, target: 'Alex@Example.com' }),
      makeTarget({ id: 2, target: 'work@example.com' }),
    ];

    expect(validateEmailTargetInput('  NewUser@Example.ORG ', existing)).toEqual({
      ok: true,
      normalizedEmail: 'newuser@example.org',
    });

    expect(validateEmailTargetInput('', existing).ok).toBe(false);
    expect(validateEmailTargetInput('not-an-email', existing).ok).toBe(false);
    expect(validateEmailTargetInput('bad\n@example.com', existing).ok).toBe(false);
    expect(validateEmailTargetInput('alex@example.com', existing).ok).toBe(false);

    const fiveTargets = [1, 2, 3, 4, 5].map((i) =>
      makeTarget({ id: i, target: `user${i}@example.com` }),
    );
    const sixth = validateEmailTargetInput('user6@example.com', fiveTargets, 5);
    expect(sixth.ok).toBe(false);
  });

  it('defaults email notifications ON only when user has at least one default saved email target', () => {
    expect(computeInitialNotifySelection([])).toEqual({
      enabled: false,
      selectedTargets: [],
    });

    const nonDefaultOnly = [
      makeTarget({ id: 1, target: 'one@example.com', isDefault: false }),
      makeTarget({ id: 2, target: 'two@example.com', isDefault: false }),
    ];
    expect(computeInitialNotifySelection(nonDefaultOnly)).toEqual({
      enabled: false,
      selectedTargets: [],
    });

    const withDefaults = [
      makeTarget({ id: 1, target: 'primary@example.com', isDefault: true }),
      makeTarget({ id: 2, target: 'secondary@example.com', isDefault: false }),
      makeTarget({ id: 3, target: 'backup@example.com', isDefault: true }),
    ];
    expect(computeInitialNotifySelection(withDefaults)).toEqual({
      enabled: true,
      selectedTargets: ['primary@example.com', 'backup@example.com'],
    });
  });

  it('toggles selected email chips case-insensitively and builds strict notifyTargets payload', () => {
    const saved = [
      makeTarget({ id: 1, target: 'alex@example.com', isDefault: true }),
      makeTarget({ id: 2, target: 'work@example.com', isDefault: false }),
    ];

    let selected = toggleSelectedTargetEmail(['alex@example.com'], 'work@example.com');
    expect(selected).toEqual(['alex@example.com', 'work@example.com']);
    expect(isTargetEmailSelected(selected, 'WORK@EXAMPLE.COM')).toBe(true);

    selected = toggleSelectedTargetEmail(selected, 'ALEX@EXAMPLE.COM');
    expect(selected).toEqual(['work@example.com']);

    expect(buildCreateRequestNotifyTargets(false, ['alex@example.com'], saved)).toBe(undefined);
    expect(buildCreateRequestNotifyTargets(true, [], saved)).toBe(undefined);
    expect(
      buildCreateRequestNotifyTargets(true, ['unsaved@example.com'], saved),
    ).toBe(undefined);

    expect(
      buildCreateRequestNotifyTargets(
        true,
        ['ALEX@EXAMPLE.COM', 'work@example.com', 'alex@example.com'],
        saved,
      ),
    ).toEqual([
      { channel: 'email', target: 'alex@example.com' },
      { channel: 'email', target: 'work@example.com' },
    ]);

    // Strips notifyTargets completely when outbound email is disabled globally
    expect(
      buildCreateRequestNotifyTargets(true, ['alex@example.com'], saved, false),
    ).toBeUndefined();

    // Submit blocking helper respects emailEnabled=false regardless of target loading or toggle state
    expect(
      isRequestSubmitBlockedByEmail({
        emailEnabled: false,
        loadingTargets: true,
        notifyByEmail: true,
        notifyTargets: undefined,
      }),
    ).toBe(false);
    expect(
      isRequestSubmitBlockedByEmail({
        emailEnabled: true,
        loadingTargets: true,
        notifyByEmail: false,
        notifyTargets: undefined,
      }),
    ).toBe(true);
    expect(
      isRequestSubmitBlockedByEmail({
        emailEnabled: true,
        loadingTargets: false,
        notifyByEmail: true,
        notifyTargets: undefined,
      }),
    ).toBe(true);
    expect(
      isRequestSubmitBlockedByEmail({
        emailEnabled: true,
        loadingTargets: false,
        notifyByEmail: true,
        notifyTargets: [{ channel: 'email', target: 'alex@example.com' }],
      }),
    ).toBe(false);
  });

  it('formats unread badge counts and relative notification timestamps cleanly', () => {
    expect(formatUnreadBadgeCount(0)).toBe('');
    expect(formatUnreadBadgeCount(-3)).toBe('');
    expect(formatUnreadBadgeCount(7)).toBe('7');
    expect(formatUnreadBadgeCount(99)).toBe('99');
    expect(formatUnreadBadgeCount(100)).toBe('99+');

    const now = Date.UTC(2026, 11, 24, 15, 0, 0);
    expect(formatRelativeNotificationTime(now - 10_000, now)).toBe('Just now');
    expect(formatRelativeNotificationTime(now - 5 * 60_000, now)).toBe('5m ago');
    expect(formatRelativeNotificationTime(now - 3 * 3_600_000, now)).toBe('3h ago');
    expect(formatRelativeNotificationTime(now - 26 * 3_600_000, now)).toBe('Yesterday');
    expect(formatRelativeNotificationTime(now - 4 * 86_400_000, now)).toBe('4d ago');
  });

  it('upserts, sorts, deduplicates, and marks notifications read immutably', () => {
    const first = makeNotification({ id: 1, createdAt: 1000, readAt: null });
    const second = makeNotification({ id: 2, createdAt: 2000, readAt: null });
    const third = makeNotification({ id: 3, createdAt: 3000, readAt: null });

    let list = upsertNotificationInList([first], second, 2);
    expect(list.map((n) => n.id)).toEqual([2, 1]);

    list = upsertNotificationInList(list, third, 2);
    expect(list.map((n) => n.id)).toEqual([3, 2]);

    const readSingle = applyNotificationReadInList(list, {
      notificationId: 2,
      all: false,
      readAt: 5000,
    });
    expect(readSingle.find((n) => n.id === 2)?.readAt).toBe(5000);
    expect(readSingle.find((n) => n.id === 3)?.readAt).toBeNull();

    const readAll = applyNotificationReadInList(readSingle, {
      notificationId: null,
      all: true,
      readAt: 6000,
    });
    expect(readAll.find((n) => n.id === 2)?.readAt).toBe(5000);
    expect(readAll.find((n) => n.id === 3)?.readAt).toBe(6000);
  });

  it('resolves notification deep-link targets and parses/merges focused requestId cleanly', () => {
    expect(
      resolveNotificationNavigation({ category: 'request_resolved', requestId: 42 }, false),
    ).toEqual({
      commands: ['/requests'],
      queryParams: { requestId: 42 },
    });

    expect(
      resolveNotificationNavigation({ category: 'download_failed', requestId: null }, true),
    ).toEqual({
      commands: ['/downloads'],
    });

    expect(
      resolveNotificationNavigation({ category: 'request_created', requestId: null }, true),
    ).toEqual({
      commands: ['/requests'],
    });

    expect(parseFocusedRequestIdParam('42')).toBe(42);
    expect(parseFocusedRequestIdParam(' 7 ')).toBe(7);
    expect(parseFocusedRequestIdParam('0')).toBeNull();
    expect(parseFocusedRequestIdParam('-5')).toBeNull();
    expect(parseFocusedRequestIdParam('12.3')).toBeNull();
    expect(parseFocusedRequestIdParam('abc')).toBeNull();
    expect(parseFocusedRequestIdParam(null)).toBeNull();

    const page1 = [makeRequest(10), makeRequest(9)];
    expect(mergeFocusedRequestIntoList(page1, null).map((r) => r.id)).toEqual([10, 9]);
    expect(mergeFocusedRequestIntoList(page1, makeRequest(9)).map((r) => r.id)).toEqual([10, 9]);
    expect(mergeFocusedRequestIntoList(page1, makeRequest(42)).map((r) => r.id)).toEqual([
      42, 10, 9,
    ]);
  });
});
