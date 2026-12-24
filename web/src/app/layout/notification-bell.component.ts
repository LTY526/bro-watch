import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { NgIcon, provideIcons } from '@ng-icons/core';
import { lucideBell } from '@ng-icons/lucide';
import { HlmButton } from '@spartan-ng/helm/button';
import { DownloadsStoreService } from '../core/downloads-store.service';
import { formatUnreadBadgeCount } from '../core/notifications.utils';
import { NotificationInboxComponent } from './notification-inbox.component';

@Component({
  selector: 'app-notification-bell',
  standalone: true,
  imports: [HlmButton, NgIcon, NotificationInboxComponent],
  viewProviders: [provideIcons({ lucideBell })],
  host: {
    class: 'relative inline-flex',
    '(document:keydown.escape)': 'close()',
  },
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <button
      hlmBtn
      type="button"
      variant="ghost"
      size="icon"
      class="relative h-9 w-9"
      [title]="bellTitle()"
      [attr.aria-label]="bellTitle()"
      [attr.aria-expanded]="open()"
      aria-haspopup="dialog"
      (click)="toggle()"
    >
      <ng-icon name="lucideBell" size="17" />
      @if (unreadBadge(); as badgeText) {
        <span
          class="accent-dot absolute -right-0.5 -top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full px-1 font-mono text-[10px] font-bold leading-none text-white dark:text-slate-950"
        >
          {{ badgeText }}
        </span>
      }
    </button>

    @if (open()) {
      @defer (when open()) {
        <app-notification-inbox
          [renderedAt]="renderedAt()"
          (closed)="close()"
          (refreshed)="onRefreshed()"
        />
      }
    }
  `,
})
export class NotificationBellComponent {
  protected readonly store = inject(DownloadsStoreService);

  protected readonly open = signal<boolean>(false);
  protected readonly renderedAt = signal<number>(Date.now());

  protected readonly unreadBadge = computed(() =>
    formatUnreadBadgeCount(this.store.unreadNotificationCount()),
  );

  protected readonly bellTitle = computed(() => {
    const count = this.store.unreadNotificationCount();
    return count > 0 ? `Notifications (${count} unread)` : 'Notifications';
  });

  protected toggle(): void {
    const next = !this.open();
    this.open.set(next);
    if (next) {
      this.renderedAt.set(Date.now());
      void this.store.refreshNotifications();
    }
  }

  protected close(): void {
    if (this.open()) {
      this.open.set(false);
    }
  }

  protected onRefreshed(): void {
    this.renderedAt.set(Date.now());
  }
}
