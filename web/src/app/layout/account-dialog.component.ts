import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { NgIcon, provideIcons } from '@ng-icons/core';
import {
  lucideAlertCircle,
  lucideCoins,
  lucideInfo,
  lucideLogOut,
  lucideMail,
  lucideMoon,
  lucidePlus,
  lucideRefreshCw,
  lucideShieldAlert,
  lucideSun,
  lucideTrash2,
  lucideX,
} from '@ng-icons/lucide';
import { HlmAlert, HlmAlertDescription } from '@spartan-ng/helm/alert';
import { HlmBadge } from '@spartan-ng/helm/badge';
import { HlmButton } from '@spartan-ng/helm/button';
import { HlmInput } from '@spartan-ng/helm/input';
import { HlmSwitch } from '@spartan-ng/helm/switch';
import { ApiError, ApiService } from '../core/api.service';
import { AuthService } from '../core/auth.service';
import { DownloadsStoreService } from '../core/downloads-store.service';
import type {
  CreateNotificationTargetPayload,
  DeleteNotificationTargetResponse,
  NotificationTargetDTO,
  NotificationTargetResponse,
  NotificationTargetsListResponse,
  UpdateNotificationTargetPayload,
} from '../core/models';
import {
  MAX_NOTIFICATION_TARGETS_PER_CHANNEL,
  validateEmailTargetInput,
} from '../core/notifications.utils';
import { ThemeService } from '../core/theme.service';
import { ToastService } from '../core/toast.service';
import { CreditHistoryDialogComponent } from './credit-history-dialog.component';

type AccountDialogTab = 'emails' | 'credits';

@Component({
  selector: 'app-account-dialog',
  standalone: true,
  imports: [
    HlmAlert,
    HlmAlertDescription,
    HlmBadge,
    HlmButton,
    HlmInput,
    HlmSwitch,
    NgIcon,
    CreditHistoryDialogComponent,
  ],
  viewProviders: [
    provideIcons({
      lucideAlertCircle,
      lucideCoins,
      lucideInfo,
      lucideLogOut,
      lucideMail,
      lucideMoon,
      lucidePlus,
      lucideRefreshCw,
      lucideShieldAlert,
      lucideSun,
      lucideTrash2,
      lucideX,
    }),
  ],
  host: {
    '(document:keydown.escape)': 'onEscape()',
  },
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (open() && auth.user(); as currentUser) {
      <div
        class="fixed inset-0 z-50 flex items-end justify-center bg-black/60 backdrop-blur-xs sm:items-center sm:p-4"
        (click)="close()"
      >
        <div
          class="flex max-h-[min(92dvh,calc(100dvh-env(safe-area-inset-top,0px)-1rem))] w-full max-w-xl flex-col overflow-hidden rounded-t-2xl border border-border bg-card pb-safe shadow-2xl sm:max-h-[88vh] sm:rounded-2xl sm:pb-0"
          role="dialog"
          aria-modal="true"
          aria-label="Account"
          (click)="$event.stopPropagation()"
        >
          <div class="mx-auto mt-2 h-1 w-10 rounded-full bg-muted-foreground/30 sm:hidden"></div>

          <div class="flex items-center justify-between gap-3 border-b border-border px-5 py-3.5">
            <div class="flex min-w-0 items-center gap-3">
              <span
                class="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-primary text-xs font-bold text-primary-foreground"
              >
                {{ userInitial() }}
              </span>
              <div class="min-w-0">
                <div class="flex items-center gap-2">
                  <h2 class="truncate text-sm font-semibold text-foreground">
                    {{ currentUser.username }}
                  </h2>
                  <span
                    hlmBadge
                    [variant]="currentUser.role === 'admin' ? 'default' : 'secondary'"
                    class="font-mono text-[10px]"
                  >
                    {{ currentUser.role.toUpperCase() }}
                  </span>
                </div>
                <p class="text-xs text-muted-foreground">Account preferences &amp; notifications</p>
              </div>
            </div>

            <button
              hlmBtn
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Close account dialog"
              (click)="close()"
            >
              <ng-icon name="lucideX" size="16" />
            </button>
          </div>

          @if (downloadsStore.creditsEnabled()) {
            <div class="flex gap-1 border-b border-border bg-muted/25 px-5 py-2" role="tablist">
              <button
                type="button"
                role="tab"
                [attr.aria-selected]="activeTab() === 'emails'"
                class="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors"
                [class]="
                  activeTab() === 'emails'
                    ? 'bg-background text-foreground shadow-xs border border-border'
                    : 'text-muted-foreground hover:text-foreground'
                "
                (click)="activeTab.set('emails')"
              >
                <ng-icon name="lucideMail" size="14" />
                Notification Emails
                <span class="font-mono text-[10px] opacity-75">
                  ({{ targets().length }}/{{ maxPerChannel() }})
                </span>
              </button>

              <button
                type="button"
                role="tab"
                [attr.aria-selected]="activeTab() === 'credits'"
                class="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors"
                [class]="
                  activeTab() === 'credits'
                    ? 'bg-background text-foreground shadow-xs border border-border'
                    : 'text-muted-foreground hover:text-foreground'
                "
                (click)="activeTab.set('credits')"
              >
                <ng-icon name="lucideCoins" size="14" />
                Credit History
              </button>
            </div>
          }

          <div class="flex-1 overflow-y-auto p-5">
            @if (activeTab() === 'emails' || !downloadsStore.creditsEnabled()) {
              <div class="space-y-4">
                <div class="flex items-center justify-between gap-2">
                  <div>
                    <h3 class="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                      Saved Notification Emails
                    </h3>
                    <p class="mt-0.5 text-xs text-muted-foreground">
                      Select any of your saved addresses when requesting media.
                    </p>
                  </div>

                  <div class="flex shrink-0 items-center gap-1.5">
                    <span
                      hlmBadge
                      [variant]="atLimit() ? 'destructive' : 'secondary'"
                      class="font-mono text-[11px]"
                    >
                      {{ targets().length }} / {{ maxPerChannel() }}
                    </span>
                    <button
                      hlmBtn
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      title="Refresh saved emails"
                      aria-label="Refresh saved emails"
                      [disabled]="loading()"
                      (click)="loadTargets()"
                    >
                      <ng-icon name="lucideRefreshCw" size="13" [class.animate-spin]="loading()" />
                    </button>
                  </div>
                </div>

                @if (!emailEnabled()) {
                  <div
                    hlmAlert
                    class="border-amber-500/35 bg-amber-500/10 text-amber-800 dark:text-amber-300"
                  >
                    <ng-icon name="lucideInfo" size="15" class="shrink-0" />
                    <p hlmAlertDescription class="text-xs leading-relaxed text-current">
                      Email notifications are currently disabled by your administrator. Existing saved addresses remain visible and can be deleted, while adding or changing preferences is disabled.
                    </p>
                  </div>
                }

                @if (loadError()) {
                  <div hlmAlert variant="destructive">
                    <ng-icon name="lucideAlertCircle" size="15" />
                    <p hlmAlertDescription class="text-xs">{{ loadError() }}</p>
                  </div>
                }

                @if (loading() && targets().length === 0) {
                  <div class="rounded-xl border border-border bg-muted/20 px-4 py-7 text-center text-xs text-muted-foreground">
                    Loading saved email addresses…
                  </div>
                } @else if (targets().length === 0) {
                  <div class="rounded-xl border border-dashed border-border bg-muted/20 px-4 py-7 text-center">
                    <div class="text-sm font-medium text-foreground">No saved email addresses</div>
                    <p class="mt-1 text-xs text-muted-foreground">
                      @if (emailEnabled()) {
                        Add up to {{ maxPerChannel() }} email addresses below to receive request outcome notifications.
                      } @else {
                        Outbound email notifications are currently disabled by your administrator.
                      }
                    </p>
                  </div>
                } @else {
                  <div class="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
                    @for (item of targets(); track item.id) {
                      <div class="flex flex-col gap-2.5 px-3.5 py-3 sm:flex-row sm:items-center sm:justify-between">
                        <div class="min-w-0 flex-1 space-y-1">
                          <div class="flex flex-wrap items-center gap-1.5">
                            <span class="break-all text-xs font-semibold text-foreground">
                              {{ item.target }}
                            </span>
                            @if (item.label) {
                              <span hlmBadge variant="outline" class="text-[10px]">
                                {{ item.label }}
                              </span>
                            }
                            @if (item.isDefault) {
                              <span
                                hlmBadge
                                variant="secondary"
                                class="accent-tint-bg accent-text font-mono text-[10px]"
                              >
                                DEFAULT
                              </span>
                            }
                            @if (auth.isAdmin() && item.receiveAdminAlerts) {
                              <span
                                hlmBadge
                                variant="secondary"
                                class="bg-amber-500/15 font-mono text-[10px] text-amber-700 dark:text-amber-300"
                              >
                                ADMIN ALERTS
                              </span>
                            }
                          </div>

                          <div class="flex flex-wrap items-center gap-x-4 gap-y-1.5 pt-0.5">
                            <label
                              class="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground"
                              [class.cursor-pointer]="emailEnabled()"
                              [class.opacity-60]="!emailEnabled()"
                            >
                              <hlm-switch
                                [checked]="item.isDefault"
                                [disabled]="!emailEnabled() || busyTargetId() === item.id"
                                (checkedChange)="toggleDefault(item, $event)"
                              />
                              <span>Default</span>
                            </label>

                            @if (auth.isAdmin()) {
                              <label
                                class="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground"
                                [class.cursor-pointer]="emailEnabled()"
                                [class.opacity-60]="!emailEnabled()"
                              >
                                <hlm-switch
                                  [checked]="item.receiveAdminAlerts"
                                  [disabled]="!emailEnabled() || busyTargetId() === item.id"
                                  (checkedChange)="toggleAdminAlerts(item, $event)"
                                />
                                <span class="inline-flex items-center gap-1">
                                  <ng-icon name="lucideShieldAlert" size="12" />
                                  Receive admin alerts
                                </span>
                              </label>
                            }
                          </div>
                        </div>

                        <div class="flex shrink-0 items-center justify-end">
                          <button
                            hlmBtn
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            class="text-muted-foreground hover:text-destructive"
                            title="Delete email target"
                            [attr.aria-label]="'Delete ' + item.target"
                            [disabled]="busyTargetId() === item.id"
                            (click)="deleteTarget(item)"
                          >
                            <ng-icon name="lucideTrash2" size="14" />
                          </button>
                        </div>
                      </div>
                    }
                  </div>
                }

                <div
                  class="space-y-3 rounded-xl border border-border bg-muted/25 p-3.5"
                  [class.opacity-65]="!emailEnabled()"
                >
                  <div class="flex items-center justify-between gap-2">
                    <div class="text-xs font-semibold text-foreground">Add email address</div>
                    @if (!emailEnabled()) {
                      <span hlmBadge variant="outline" class="font-mono text-[10px] text-muted-foreground">
                        DISABLED
                      </span>
                    } @else if (atLimit()) {
                      <span class="font-mono text-[11px] text-destructive">
                        {{ targets().length }} / {{ maxPerChannel() }} limit reached
                      </span>
                    }
                  </div>

                  @if (atLimit() && emailEnabled()) {
                    <p class="text-xs text-muted-foreground">
                      You have reached the maximum of {{ maxPerChannel() }} saved email targets. Delete an existing address to add a new one.
                    </p>
                  } @else {
                    <div class="grid gap-2.5 sm:grid-cols-2">
                      <div class="space-y-1">
                        <label for="account-email-input" class="text-[11px] font-medium text-muted-foreground">
                          Email address
                        </label>
                        <input
                          id="account-email-input"
                          hlmInput
                          type="email"
                          autocomplete="email"
                          placeholder="you@example.com"
                          [disabled]="!emailEnabled() || adding()"
                          [value]="emailInput()"
                          (input)="emailInput.set($any($event.target).value); formError.set(null)"
                          (keydown.enter)="addTarget()"
                        />
                      </div>

                      <div class="space-y-1">
                        <label for="account-email-label" class="text-[11px] font-medium text-muted-foreground">
                          Optional label
                        </label>
                        <input
                          id="account-email-label"
                          hlmInput
                          type="text"
                          maxlength="100"
                          placeholder="e.g. Personal, Work"
                          [disabled]="!emailEnabled() || adding()"
                          [value]="labelInput()"
                          (input)="labelInput.set($any($event.target).value)"
                          (keydown.enter)="addTarget()"
                        />
                      </div>
                    </div>

                    <div class="flex flex-wrap items-center justify-between gap-3">
                      <div class="flex flex-wrap items-center gap-4">
                        <label
                          class="inline-flex items-center gap-2 text-xs text-muted-foreground"
                          [class.cursor-pointer]="emailEnabled()"
                        >
                          <hlm-switch
                            [checked]="newIsDefault()"
                            [disabled]="!emailEnabled() || adding()"
                            (checkedChange)="newIsDefault.set($event)"
                          />
                          <span>Default for requests</span>
                        </label>

                        @if (auth.isAdmin()) {
                          <label
                            class="inline-flex items-center gap-2 text-xs text-muted-foreground"
                            [class.cursor-pointer]="emailEnabled()"
                          >
                            <hlm-switch
                              [checked]="newReceiveAdminAlerts()"
                              [disabled]="!emailEnabled() || adding()"
                              (checkedChange)="newReceiveAdminAlerts.set($event)"
                            />
                            <span>Receive admin alerts</span>
                          </label>
                        }
                      </div>

                      <button
                        hlmBtn
                        type="button"
                        size="sm"
                        [disabled]="!emailEnabled() || adding() || atLimit() || emailInput().trim().length === 0"
                        (click)="addTarget()"
                      >
                        <ng-icon name="lucidePlus" size="14" />
                        {{ adding() ? 'Adding…' : 'Add Email' }}
                      </button>
                    </div>

                    @if (formError()) {
                      <div hlmAlert variant="destructive">
                        <ng-icon name="lucideAlertCircle" size="15" />
                        <p hlmAlertDescription class="text-xs">{{ formError() }}</p>
                      </div>
                    }
                  }
                </div>
              </div>
            } @else if (downloadsStore.creditsEnabled()) {
              <app-credit-history-dialog [embedded]="true" />
            }
          </div>

          <div class="flex flex-wrap items-center justify-between gap-2 border-t border-border px-5 py-3">
            <button hlmBtn type="button" variant="outline" size="sm" (click)="theme.toggle()">
              <ng-icon [name]="theme.isDark() ? 'lucideSun' : 'lucideMoon'" size="14" />
              {{ theme.isDark() ? 'Light mode' : 'Dark mode' }}
            </button>

            <div class="flex items-center gap-2">
              <button hlmBtn type="button" variant="outline" size="sm" (click)="close()">
                Close
              </button>
              <button hlmBtn type="button" variant="destructive" size="sm" (click)="requestLogout()">
                <ng-icon name="lucideLogOut" size="14" />
                Sign out
              </button>
            </div>
          </div>
        </div>
      </div>
    }
  `,
})
export class AccountDialogComponent {
  protected readonly auth = inject(AuthService);
  protected readonly theme = inject(ThemeService);
  protected readonly downloadsStore = inject(DownloadsStoreService);
  private readonly api = inject(ApiService);
  private readonly toast = inject(ToastService);

  readonly open = input<boolean>(false);
  readonly closed = output<void>();
  readonly logoutRequested = output<void>();

  protected readonly emailEnabled = this.downloadsStore.emailEnabled;
  protected readonly activeTab = signal<AccountDialogTab>('emails');
  protected readonly targets = signal<NotificationTargetDTO[]>([]);
  protected readonly maxPerChannel = signal<number>(MAX_NOTIFICATION_TARGETS_PER_CHANNEL);
  protected readonly loading = signal<boolean>(false);
  protected readonly loadError = signal<string | null>(null);
  protected readonly busyTargetId = signal<number | null>(null);

  protected readonly emailInput = signal<string>('');
  protected readonly labelInput = signal<string>('');
  protected readonly newIsDefault = signal<boolean>(true);
  protected readonly newReceiveAdminAlerts = signal<boolean>(false);
  protected readonly adding = signal<boolean>(false);
  protected readonly formError = signal<string | null>(null);

  protected readonly atLimit = computed(() => this.targets().length >= this.maxPerChannel());

  protected readonly userInitial = computed(() => {
    const username = this.auth.user()?.username ?? '';
    return username.length > 0 ? username[0].toUpperCase() : '?';
  });

  private loadSeq = 0;

  constructor() {
    effect(() => {
      if (this.open()) {
        this.formError.set(null);
        void this.loadTargets();
      } else {
        this.loadSeq += 1;
      }
    });

    effect(() => {
      if (!this.downloadsStore.creditsEnabled() && this.activeTab() === 'credits') {
        this.activeTab.set('emails');
      }
    });
  }

  protected onEscape(): void {
    if (this.open() && !this.adding()) {
      this.close();
    }
  }

  protected close(): void {
    if (this.adding()) return;
    this.closed.emit();
  }

  protected requestLogout(): void {
    this.logoutRequested.emit();
  }

  protected async loadTargets(): Promise<void> {
    const seq = ++this.loadSeq;
    this.loading.set(true);
    this.loadError.set(null);
    try {
      const res = await this.api.get<NotificationTargetsListResponse>(
        '/api/me/notification-targets',
        { channel: 'email' },
      );
      if (seq !== this.loadSeq) return;
      if (typeof res.emailEnabled === 'boolean') {
        this.downloadsStore.applyEmailConfigEnabled(res.emailEnabled);
      }
      this.targets.set(res.targets);
      if (typeof res.maxPerChannel === 'number' && res.maxPerChannel > 0) {
        this.maxPerChannel.set(res.maxPerChannel);
      }
    } catch (err) {
      if (seq !== this.loadSeq) return;
      this.loadError.set(
        err instanceof ApiError ? err.message : 'Unable to load saved email addresses.',
      );
    } finally {
      if (seq === this.loadSeq) {
        this.loading.set(false);
      }
    }
  }

  protected async addTarget(): Promise<void> {
    if (!this.emailEnabled() || this.adding() || this.atLimit()) return;

    const validation = validateEmailTargetInput(
      this.emailInput(),
      this.targets(),
      this.maxPerChannel(),
    );
    if (!validation.ok) {
      this.formError.set(validation.error);
      return;
    }

    const trimmedLabel = this.labelInput().trim();
    const payload: CreateNotificationTargetPayload = {
      channel: 'email',
      target: validation.normalizedEmail,
      ...(trimmedLabel.length > 0 ? { label: trimmedLabel } : {}),
      isDefault: this.newIsDefault(),
      ...(this.auth.isAdmin() ? { receiveAdminAlerts: this.newReceiveAdminAlerts() } : {}),
    };

    this.adding.set(true);
    this.formError.set(null);
    try {
      const res = await this.api.post<NotificationTargetResponse>(
        '/api/me/notification-targets',
        payload,
      );
      this.targets.update((list) => [...list, res.target]);
      this.emailInput.set('');
      this.labelInput.set('');
      this.newReceiveAdminAlerts.set(false);
      this.toast.success(`Saved ${res.target.target}`);
    } catch (err) {
      this.formError.set(
        err instanceof ApiError ? err.message : 'Unable to save email address.',
      );
    } finally {
      this.adding.set(false);
    }
  }

  protected async toggleDefault(item: NotificationTargetDTO, checked: boolean): Promise<void> {
    if (!this.emailEnabled()) return;
    await this.patchTarget(item, { isDefault: checked });
  }

  protected async toggleAdminAlerts(item: NotificationTargetDTO, checked: boolean): Promise<void> {
    if (!this.emailEnabled() || !this.auth.isAdmin()) return;
    await this.patchTarget(item, { receiveAdminAlerts: checked });
  }

  protected async deleteTarget(item: NotificationTargetDTO): Promise<void> {
    if (this.busyTargetId() !== null) return;
    this.busyTargetId.set(item.id);
    try {
      await this.api.delete<DeleteNotificationTargetResponse>(
        `/api/me/notification-targets/${item.id}`,
      );
      this.targets.update((list) => list.filter((entry) => entry.id !== item.id));
      this.toast.info(`Removed ${item.target}`);
    } catch (err) {
      this.toast.error(
        err instanceof ApiError ? err.message : 'Unable to delete email target.',
      );
    } finally {
      this.busyTargetId.set(null);
    }
  }

  private async patchTarget(
    item: NotificationTargetDTO,
    payload: UpdateNotificationTargetPayload,
  ): Promise<void> {
    if (this.busyTargetId() !== null) return;
    this.busyTargetId.set(item.id);
    try {
      const res = await this.api.patch<NotificationTargetResponse>(
        `/api/me/notification-targets/${item.id}`,
        payload,
      );
      this.targets.update((list) =>
        list.map((entry) => (entry.id === res.target.id ? res.target : entry)),
      );
    } catch (err) {
      this.toast.error(
        err instanceof ApiError ? err.message : 'Unable to update email target.',
      );
    } finally {
      this.busyTargetId.set(null);
    }
  }
}
