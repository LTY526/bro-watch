import type {
  NotificationDTO,
  NotificationTargetDTO,
  RequestDTO,
  RequestNotificationTargetDTO,
} from './models';

export const MAX_NOTIFICATION_TARGETS_PER_CHANNEL = 5;
export const MAX_INBOX_NOTIFICATIONS = 20;

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface InitialNotifySelection {
  enabled: boolean;
  selectedTargets: string[];
}

export function normalizeEmailTarget(raw: string): string {
  return raw.trim().toLowerCase();
}

export function validateEmailTargetInput(
  rawEmail: string,
  existingTargets: readonly Pick<NotificationTargetDTO, 'channel' | 'target'>[],
  maxPerChannel = MAX_NOTIFICATION_TARGETS_PER_CHANNEL,
): { ok: true; normalizedEmail: string } | { ok: false; error: string } {
  const emailTargets = existingTargets.filter((item) => item.channel === 'email');
  if (emailTargets.length >= maxPerChannel) {
    return {
      ok: false,
      error: `You can save at most ${maxPerChannel} email addresses.`,
    };
  }

  const trimmed = rawEmail.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: 'Enter an email address.' };
  }
  if (trimmed.length > 254 || /[\r\n]/.test(trimmed) || !EMAIL_PATTERN.test(trimmed)) {
    return { ok: false, error: 'Enter a valid email address.' };
  }

  const normalizedEmail = trimmed.toLowerCase();
  const isDuplicate = emailTargets.some(
    (item) => normalizeEmailTarget(item.target) === normalizedEmail,
  );
  if (isDuplicate) {
    return { ok: false, error: 'That email address is already saved.' };
  }

  return { ok: true, normalizedEmail };
}

export function computeInitialNotifySelection(
  targets: readonly NotificationTargetDTO[],
): InitialNotifySelection {
  const defaultEmails = targets
    .filter((item) => item.channel === 'email' && item.isDefault)
    .map((item) => item.target);

  return {
    enabled: defaultEmails.length > 0,
    selectedTargets: defaultEmails,
  };
}

export function isTargetEmailSelected(
  selectedEmails: readonly string[],
  targetEmail: string,
): boolean {
  const needle = normalizeEmailTarget(targetEmail);
  return selectedEmails.some((item) => normalizeEmailTarget(item) === needle);
}

export function toggleSelectedTargetEmail(
  selectedEmails: readonly string[],
  targetEmail: string,
): string[] {
  const needle = normalizeEmailTarget(targetEmail);
  const exists = selectedEmails.some((item) => normalizeEmailTarget(item) === needle);
  if (exists) {
    return selectedEmails.filter((item) => normalizeEmailTarget(item) !== needle);
  }
  return [...selectedEmails, targetEmail];
}

export function buildCreateRequestNotifyTargets(
  enabled: boolean,
  selectedEmails: readonly string[],
  savedTargets: readonly NotificationTargetDTO[],
  emailEnabled = true,
): RequestNotificationTargetDTO[] | undefined {
  if (!emailEnabled || !enabled || selectedEmails.length === 0) {
    return undefined;
  }

  const savedEmailMap = new Map<string, string>();
  for (const item of savedTargets) {
    if (item.channel !== 'email') continue;
    savedEmailMap.set(normalizeEmailTarget(item.target), item.target);
  }

  const seen = new Set<string>();
  const result: RequestNotificationTargetDTO[] = [];
  for (const raw of selectedEmails) {
    const key = normalizeEmailTarget(raw);
    if (seen.has(key)) continue;
    const canonical = savedEmailMap.get(key);
    if (!canonical) continue;
    seen.add(key);
    result.push({ channel: 'email', target: canonical });
  }

  return result.length > 0 ? result : undefined;
}

export function isRequestSubmitBlockedByEmail(options: {
  emailEnabled: boolean;
  loadingTargets: boolean;
  notifyByEmail: boolean;
  notifyTargets: readonly RequestNotificationTargetDTO[] | undefined;
}): boolean {
  if (!options.emailEnabled) {
    return false;
  }
  if (options.loadingTargets) {
    return true;
  }
  return (
    options.notifyByEmail &&
    (!options.notifyTargets || options.notifyTargets.length === 0)
  );
}

export function formatUnreadBadgeCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '';
  const safe = Math.floor(count);
  return safe > 99 ? '99+' : String(safe);
}

export function formatRelativeNotificationTime(
  epochMs: number,
  nowMs = Date.now(),
): string {
  if (!Number.isFinite(epochMs) || epochMs <= 0) return '';
  const diffSec = Math.floor((nowMs - epochMs) / 1000);
  if (diffSec < 45) return 'Just now';

  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;

  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;

  const diffDays = Math.floor(diffHr / 24);
  if (diffDays === 1) return 'Yesterday';
  if (diffDays < 7) return `${diffDays}d ago`;

  try {
    const sameYear = new Date(epochMs).getFullYear() === new Date(nowMs).getFullYear();
    return new Intl.DateTimeFormat(undefined, {
      month: 'short',
      day: 'numeric',
      ...(sameYear ? {} : { year: 'numeric' }),
    }).format(new Date(epochMs));
  } catch {
    return new Date(epochMs).toISOString().slice(0, 10);
  }
}

export function formatFullNotificationTimestamp(epochMs: number): string {
  if (!Number.isFinite(epochMs) || epochMs <= 0) return '';
  try {
    return new Intl.DateTimeFormat(undefined, {
      dateStyle: 'medium',
      timeStyle: 'medium',
    }).format(new Date(epochMs));
  } catch {
    return new Date(epochMs).toISOString();
  }
}

export function upsertNotificationInList(
  list: readonly NotificationDTO[],
  incoming: NotificationDTO,
  maxItems = MAX_INBOX_NOTIFICATIONS,
): NotificationDTO[] {
  const filtered = list.filter((item) => item.id !== incoming.id);
  const next = [incoming, ...filtered];
  next.sort((a, b) => {
    if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
    return b.id - a.id;
  });
  return next.slice(0, Math.max(1, maxItems));
}

export function applyNotificationReadInList(
  list: readonly NotificationDTO[],
  options: { notificationId: number | null; all: boolean; readAt: number },
): NotificationDTO[] {
  if (options.all) {
    return list.map((item) =>
      item.readAt === null ? { ...item, readAt: options.readAt } : item,
    );
  }
  if (options.notificationId === null) {
    return [...list];
  }
  return list.map((item) =>
    item.id === options.notificationId && item.readAt === null
      ? { ...item, readAt: options.readAt }
      : item,
  );
}

export function resolveNotificationNavigation(
  notification: Pick<NotificationDTO, 'category' | 'requestId'>,
  isAdmin: boolean,
): { commands: string[]; queryParams?: Record<string, string | number> } {
  if (typeof notification.requestId === 'number' && notification.requestId > 0) {
    return {
      commands: ['/requests'],
      queryParams: { requestId: notification.requestId },
    };
  }
  if (notification.category === 'download_failed' && isAdmin) {
    return { commands: ['/downloads'] };
  }
  return { commands: ['/requests'] };
}

export function parseFocusedRequestIdParam(
  raw: string | null | undefined,
): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

export function mergeFocusedRequestIntoList(
  pageRequests: readonly RequestDTO[],
  focusedRequest: RequestDTO | null,
): RequestDTO[] {
  if (!focusedRequest) {
    return [...pageRequests];
  }
  if (pageRequests.some((item) => item.id === focusedRequest.id)) {
    return [...pageRequests];
  }
  return [focusedRequest, ...pageRequests];
}
