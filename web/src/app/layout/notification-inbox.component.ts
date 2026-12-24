import { ChangeDetectionStrategy, Component, inject, input, output, signal } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { NgIcon, provideIcons } from '@ng-icons/core';
import {
  lucideAlertCircle,
  lucideBell,
  lucideCheckCheck,
  lucideCheckCircle2,
  lucideInbox,
  lucideRefreshCw,
  lucideX,
} from '@ng-icons/lucide';
import { HlmBadge } from '@spartan-ng/helm/badge';
import { HlmButton } from '@spartan-ng/helm/button';
import { ApiError } from '../core/api.service';
import { AuthService } from '../core/auth.service';
import { DownloadsStoreService } from '../core/downloads-store.service';
import type { NotificationDTO } from '../core/models';
import {
  formatFullNotificationTimestamp,
  formatRelativeNotificationTime,
  resolveNotificationNavigation,
} from '../core/notifications.utils';
import { ToastService } from '../core/toast.service';

@Component({
  selector: 'app-notification-inbox',
  standalone: true,
  imports: [RouterLink, HlmBadge, HlmButton, NgIcon],
  viewProviders: [
    provideIcons({
      lucideBell,
      lucideCheckCheck,
      lucideCheckCircle2,
      lucideAlertCircle,
      lucideInbox,
      lucideRefreshCw,
      lucideX,
    }),
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div
      class="fixed inset-0 z-40 bg-black/60 backdrop-blur-xs sm:bg-transparent sm:backdrop-blur-none"
      (click)="closed.emit()"
    ></div>

    <section
      class="fixed inset-x-0 bottom-0 z-50 flex max-h-[82dvh] flex-col overflow-hidden rounded-t-2xl border-t border-border bg-card pb-safe shadow-2xl sm:absolute sm:inset-auto sm:right-0 sm:top-full sm:mt-2 sm:max-h-[75dvh] sm:w-96 sm:rounded-2xl sm:border sm:pb-0"
      role="dialog"
      aria-modal="true"
      aria-label="Notifications"
      (click)="$event.stopPropagation()"
    >
      <div class="mx-auto mt-2 h-1 w-10 rounded-full bg-muted-foreground/30 sm:hidden"></div>

      <div class="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
        <div class="flex min-w-0 items-center gap-2">
          <h2 class="text-sm font-semibold text-foreground">Notifications</h2>
          @if (store.unreadNotificationCount() > 0) {
            <span
              hlmBadge
              variant="secondary"
              class="accent-tint-bg accent-text font-mono text-[10px]"
            >
              {{ store.unreadNotificationCount() }} unread
            </span>
          }
        </div>

        <div class="flex shrink-0 items-center gap-1">
          @if (store.unreadNotificationCount() > 0) {
            <button
              hlmBtn
              type="button"
              variant="ghost"
              size="xs"
              [disabled]="markingAll()"
              (click)="markAllRead()"
            >
              <ng-icon name="lucideCheckCheck" size="13" />
              Mark all read
            </button>
          }

          <button
            hlmBtn
            type="button"
            variant="ghost"
            size="icon-sm"
            title="Refresh notifications"
            aria-label="Refresh notifications"
            [disabled]="store.loadingNotifications()"
            (click)="refresh()"
          >
            <ng-icon
              name="lucideRefreshCw"
              size="14"
              [class.animate-spin]="store.loadingNotifications()"
            />
          </button>

          <button
            hlmBtn
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="Close notifications"
            (click)="closed.emit()"
          >
            <ng-icon name="lucideX" size="15" />
          </button>
        </div>
      </div>

      <div class="flex-1 overflow-y-auto">
        @if (store.notificationsError(); as err) {
          <div class="border-b border-border bg-destructive/10 px-4 py-2.5 text-xs text-destructive">
            {{ err }}
          </div>
        }

        @if (store.loadingNotifications() && store.notifications().length === 0) {
          <div class="flex items-center justify-center gap-2 px-4 py-10 text-xs text-muted-foreground">
            <ng-icon name="lucideRefreshCw" size="14" class="animate-spin" />
            Loading notifications…
          </div>
        } @else if (store.notifications().length === 0) {
          <div class="px-5 py-10 text-center">
            <div class="mx-auto flex h-10 w-10 items-center justify-center rounded-full bg-muted text-muted-foreground">
              <ng-icon name="lucideBell" size="18" />
            </div>
            <div class="mt-3 text-sm font-medium text-foreground">All caught up</div>
            <p class="mt-1 text-xs text-muted-foreground">
              Request updates and alerts will appear here in real time.
            </p>
          </div>
        } @else {
          <div class="divide-y divide-border">
            @for (item of store.notifications(); track item.id) {
              @let isUnread = item.readAt === null;
              <button
                type="button"
                class="flex w-full items-start gap-3 px-4 py-3 text-left transition-colors hover:bg-muted/60 focus-visible:bg-muted/60 focus-visible:outline-none"
                [class.bg-accent/20]="isUnread"
                (click)="openNotification(item)"
              >
                <span
                  class="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-border"
                  [class]="iconContainerClass(item)"
                >
                  <ng-icon [name]="categoryIcon(item)" size="14" />
                </span>

                <div class="min-w-0 flex-1 space-y-0.5">
                  <div class="flex items-start justify-between gap-2">
                    <span
                      class="break-words text-xs leading-snug text-foreground"
                      [class.font-semibold]="isUnread"
                      [class.font-medium]="!isUnread"
                    >
                      {{ item.title }}
                    </span>
                    @if (isUnread) {
                      <span
                        aria-label="Unread"
                        class="accent-dot mt-1 h-2 w-2 shrink-0 rounded-full"
                      ></span>
                    }
                  </div>
                  <p class="break-words text-xs leading-relaxed text-muted-foreground">
                    {{ item.body }}
                  </p>
                  <div
                    class="pt-0.5 font-mono text-[10.5px] text-muted-foreground/80"
                    [title]="fullTimestamp(item.createdAt)"
                  >
                    {{ relativeTime(item.createdAt) }}
                  </div>
                </div>
              </button>
            }
          </div>
        }
      </div>

      <div class="flex items-center justify-between border-t border-border px-4 py-2.5">
        <span class="text-[11px] text-muted-foreground">
          {{ store.connected() ? 'Live updates active' : 'Offline' }}
        </span>
        <a
          routerLink="/requests"
          class="text-xs font-medium accent-text hover:underline"
          (click)="closed.emit()"
        >
          View requests
        </a>
      </div>
    </section>
  `,
})
export class NotificationInboxComponent {
  protected readonly store = inject(DownloadsStoreService);
  private readonly auth = inject(AuthService);
  private readonly router = inject(Router);
  private readonly toast = inject(ToastService);

  readonly renderedAt = input<number>(Date.now());
  readonly closed = output<void>();
  readonly refreshed = output<void>();

  protected readonly markingAll = signal<boolean>(false);

  protected refresh(): void {
    this.refreshed.emit();
    void this.store.refreshNotifications();
  }

  protected relativeTime(epochMs: number): string {
    return formatRelativeNotificationTime(epochMs, this.renderedAt());
  }

  protected fullTimestamp(epochMs: number): string {
    return formatFullNotificationTimestamp(epochMs);
  }

  protected categoryIcon(item: NotificationDTO): string {
    switch (item.category) {
      case 'request_created':
        return 'lucideInbox';
      case 'download_failed':
        return 'lucideAlertCircle';
      case 'request_resolved':
        return 'lucideCheckCircle2';
    }
  }

  protected iconContainerClass(item: NotificationDTO): string {
    switch (item.category) {
      case 'download_failed':
        return 'bg-destructive/10 text-destructive border-destructive/30';
      case 'request_resolved':
        return 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/25';
      case 'request_created':
        return 'accent-tint-bg accent-text border-transparent';
    }
  }

  protected async markAllRead(): Promise<void> {
    if (this.markingAll()) return;
    this.markingAll.set(true);
    try {
      await this.store.markAllNotificationsRead();
    } catch (err) {
      this.toast.error(
        err instanceof ApiError ? err.message : 'Unable to mark notifications as read.',
      );
    } finally {
      this.markingAll.set(false);
    }
  }

  protected async openNotification(item: NotificationDTO): Promise<void> {
    this.closed.emit();

    if (item.readAt === null) {
      void this.store.markNotificationRead(item.id).catch((err) => {
        this.toast.error(
          err instanceof ApiError ? err.message : 'Unable to mark notification as read.',
        );
      });
    }

    const nav = resolveNotificationNavigation(item, this.auth.isAdmin());
    await this.router.navigate(nav.commands, {
      ...(nav.queryParams ? { queryParams: nav.queryParams } : {}),
    });
  }
}
