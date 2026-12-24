import {
  ChangeDetectionStrategy,
  Component,
  OnDestroy,
  computed,
  effect,
  inject,
  signal,
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import {
  ActivatedRoute,
  NavigationEnd,
  Router,
  RouterLink,
  RouterLinkActive,
  RouterOutlet,
} from '@angular/router';
import { NgIcon, provideIcons } from '@ng-icons/core';
import {
  lucideChevronsLeft,
  lucideChevronsRight,
  lucideCoins,
  lucideDownload,
  lucideInbox,
  lucideLogOut,
  lucideMoon,
  lucideSearch,
  lucideSettings,
  lucideSun,
  lucideUsers,
  lucideX,
} from '@ng-icons/lucide';
import { HlmBadge } from '@spartan-ng/helm/badge';
import { HlmButton } from '@spartan-ng/helm/button';
import { HlmProgress, HlmProgressIndicator } from '@spartan-ng/helm/progress';
import { filter, map, startWith } from 'rxjs';
import { AuthService } from '../core/auth.service';
import { formatCreditBalanceRatio } from '../core/credits.utils';
import { DownloadsStoreService } from '../core/downloads-store.service';
import { QueueStateService } from '../core/queue-state.service';
import { SearchStateService } from '../core/search-state.service';
import { ThemeService } from '../core/theme.service';
import { ToastService } from '../core/toast.service';
import { BrandMarkComponent } from '../shared/brand-mark.component';
import { CreditHistoryDialogComponent } from './credit-history-dialog.component';

interface NavItem {
  path: string;
  label: string;
  icon: string;
  adminOnly?: boolean;
  showQueueBadge?: boolean;
  showPendingRequestsBadge?: boolean;
}

const SIDEBAR_STORAGE_KEY = 'bro-watch:sidebar-collapsed';

@Component({
  selector: 'app-shell',
  standalone: true,
  imports: [
    RouterOutlet,
    RouterLink,
    RouterLinkActive,
    HlmButton,
    HlmBadge,
    HlmProgress,
    HlmProgressIndicator,
    NgIcon,
    BrandMarkComponent,
    CreditHistoryDialogComponent,
  ],
  viewProviders: [
    provideIcons({
      lucideSearch,
      lucideInbox,
      lucideDownload,
      lucideUsers,
      lucideSettings,
      lucideSun,
      lucideMoon,
      lucideLogOut,
      lucideChevronsLeft,
      lucideChevronsRight,
      lucideCoins,
      lucideX,
    }),
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="flex min-h-dvh w-full bg-background text-foreground">
      <!-- Desktop Collapsible Sidebar -->
      <aside
        class="hidden md:flex sticky top-0 h-dvh shrink-0 flex-col border-r border-sidebar-border bg-sidebar pt-safe pb-safe pl-safe transition-[width] duration-200"
        [class]="sidebarCollapsed() ? 'w-16' : 'w-56'"
        aria-label="Primary navigation"
      >
        <div class="border-b border-sidebar-border">
          <div
            class="flex h-14 items-center gap-2.5 px-3.5"
            [class.justify-center]="sidebarCollapsed()"
          >
            <a
              routerLink="/search"
              class="flex items-center gap-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-md"
              title="bro-watch"
            >
              <app-brand-mark [size]="28" />
              @if (!sidebarCollapsed()) {
                <span class="text-sm font-semibold tracking-tight text-sidebar-foreground">bro-watch</span>
              }
            </a>
          </div>
        </div>

        <nav class="flex-1 space-y-4 overflow-y-auto px-2 py-3">
          <div class="space-y-0.5">
            @if (!sidebarCollapsed()) {
              <div class="px-3 pb-1 text-[10.5px] font-medium uppercase tracking-wider text-muted-foreground">
                Discover
              </div>
            }
            @for (item of discoverItems; track item.path) {
              <a
                [routerLink]="item.path"
                routerLinkActive="bg-muted/80 text-foreground font-semibold"
                #rla="routerLinkActive"
                class="relative flex h-9 w-full items-center gap-3 rounded-md px-3 text-sm font-medium text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
                [class.justify-center]="sidebarCollapsed()"
                [class.px-0]="sidebarCollapsed()"
                [title]="item.label"
              >
                @if (rla.isActive) {
                  <span
                    aria-hidden="true"
                    class="accent-mark-border-l absolute inset-y-2 left-0 rounded-full"
                  ></span>
                }
                <ng-icon [name]="item.icon" size="17" class="shrink-0" />
                @if (!sidebarCollapsed()) {
                  <span class="flex-1 truncate">{{ item.label }}</span>
                  @if (item.showPendingRequestsBadge && downloadsStore.pendingRequestCount() > 0) {
                    <span
                      class="accent-tint-bg accent-text inline-flex items-center rounded-full px-1.5 py-0.5 font-mono text-[10px] font-semibold"
                    >
                      {{ downloadsStore.pendingRequestCount() }}
                    </span>
                  }
                }
              </a>
            }
          </div>

          @if (auth.isAdmin()) {
            <div class="space-y-0.5">
              @if (!sidebarCollapsed()) {
                <div class="px-3 pb-1 text-[10.5px] font-medium uppercase tracking-wider text-muted-foreground">
                  Administration
                </div>
              }
              @for (item of adminItems; track item.path) {
                <a
                  [routerLink]="item.path"
                  routerLinkActive="bg-muted/80 text-foreground font-semibold"
                  #rla="routerLinkActive"
                  class="relative flex h-9 w-full items-center gap-3 rounded-md px-3 text-sm font-medium text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
                  [class.justify-center]="sidebarCollapsed()"
                  [class.px-0]="sidebarCollapsed()"
                  [title]="item.label"
                >
                  @if (rla.isActive) {
                    <span
                      aria-hidden="true"
                      class="accent-mark-border-l absolute inset-y-2 left-0 rounded-full"
                    ></span>
                  }
                  <ng-icon [name]="item.icon" size="17" class="shrink-0" />
                  @if (!sidebarCollapsed()) {
                    <span class="flex-1 truncate">{{ item.label }}</span>
                    @if (item.showPendingRequestsBadge && downloadsStore.pendingRequestCount() > 0) {
                    <span
                      class="accent-tint-bg accent-text rounded-full px-1.5 py-0.5 font-mono text-[10px] font-semibold leading-none"
                    >
                      {{ downloadsStore.pendingRequestCount() }}
                    </span>
                  }
                  @if (item.showQueueBadge && queueState.activeCount() > 0) {
                      <span
                        class="inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 font-mono text-[10px] font-semibold"
                        [class]="queueState.isLive() ? 'accent-tint-bg accent-text' : 'bg-muted text-muted-foreground'"
                      >
                        @if (queueState.isLive()) {
                          <span class="accent-dot h-1.5 w-1.5 rounded-full animate-pulse"></span>
                        }
                        {{ queueState.activeCount() }}
                      </span>
                    }
                  }
                </a>
              }
            </div>
          }
        </nav>

        <!-- Sidebar Footer: User, Theme & Collapse -->
        <div class="space-y-1 border-t border-sidebar-border p-2">
          @if (auth.user(); as currentUser) {
            <div
              class="flex items-center gap-2.5 rounded-md px-2 py-1.5"
              [class.justify-center]="sidebarCollapsed()"
            >
              <span
                class="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary text-xs font-bold text-primary-foreground"
                [title]="currentUser.username + ' (' + currentUser.role + ')'"
              >
                {{ userInitial() }}
              </span>
              @if (!sidebarCollapsed()) {
                <div class="min-w-0 flex-1">
                  <div class="truncate text-xs font-semibold text-foreground">{{ currentUser.username }}</div>
                  <div class="font-mono text-[10px] uppercase tracking-wide text-muted-foreground">
                    {{ currentUser.role }}
                  </div>
                </div>
                <button
                  hlmBtn
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  title="Sign out"
                  aria-label="Sign out"
                  (click)="logout()"
                >
                  <ng-icon name="lucideLogOut" size="15" />
                </button>
              }
            </div>
          }

          <button
            type="button"
            class="flex h-9 w-full items-center gap-3 rounded-md px-3 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            [class.justify-center]="sidebarCollapsed()"
            [class.px-0]="sidebarCollapsed()"
            [title]="theme.isDark() ? 'Switch to Light mode' : 'Switch to Dark mode'"
            (click)="theme.toggle()"
          >
            <ng-icon [name]="theme.isDark() ? 'lucideSun' : 'lucideMoon'" size="16" class="shrink-0" />
            @if (!sidebarCollapsed()) {
              <span>{{ theme.isDark() ? 'Light mode' : 'Dark mode' }}</span>
            }
          </button>

          @if (sidebarCollapsed()) {
            <button
              type="button"
              class="flex h-9 w-full items-center justify-center rounded-md text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              title="Sign out"
              aria-label="Sign out"
              (click)="logout()"
            >
              <ng-icon name="lucideLogOut" size="16" class="shrink-0" />
            </button>
          }

          <button
            type="button"
            class="flex h-9 w-full items-center gap-3 rounded-md px-3 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            [class.justify-center]="sidebarCollapsed()"
            [class.px-0]="sidebarCollapsed()"
            [title]="sidebarCollapsed() ? 'Expand sidebar' : 'Collapse sidebar'"
            (click)="toggleSidebar()"
          >
            <ng-icon
              [name]="sidebarCollapsed() ? 'lucideChevronsRight' : 'lucideChevronsLeft'"
              size="16"
              class="shrink-0"
            />
            @if (!sidebarCollapsed()) {
              <span>Collapse</span>
            }
          </button>
        </div>
      </aside>

      <!-- Main Column -->
      <div class="flex min-w-0 flex-1 flex-col">
        <!-- Sticky Topbar + Mobile Scrollable Tab Strip -->
        <header class="sticky top-0 z-30 border-b border-border bg-background pt-safe pl-safe pr-safe md:pl-0">
          <div class="flex h-14 items-center gap-2.5 px-3.5 sm:px-5">
            <a
              routerLink="/search"
              class="flex shrink-0 items-center md:hidden focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-md"
              aria-label="bro-watch home"
            >
              <app-brand-mark [size]="28" />
            </a>

            <div class="min-w-0 flex-1">
              <div class="truncate text-sm font-semibold text-foreground">{{ pageTitle() }}</div>
            </div>

            <div class="flex shrink-0 items-center gap-1.5">
              @if (downloadsStore.creditsEnabled() && downloadsStore.creditSummary(); as credits) {
                <button
                  type="button"
                  class="flex h-8 items-center gap-1.5 rounded-full border px-2.5 font-mono text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  [class]="
                    !credits.unlimited && (credits.balance ?? 0) === 0
                      ? 'border-destructive/40 bg-destructive/10 text-destructive hover:bg-destructive/15'
                      : 'border-border bg-secondary text-foreground hover:bg-muted'
                  "
                  [title]="
                    credits.unlimited
                      ? 'Unlimited request credits — view history'
                      : 'Request credits: ' + creditBalanceRatio() + ' — view history'
                  "
                  aria-label="View request credits history"
                  (click)="creditHistoryOpen.set(true)"
                >
                  <ng-icon name="lucideCoins" size="14" class="shrink-0 accent-text" />
                  @if (credits.unlimited) {
                    <span>∞</span>
                  } @else {
                    <span class="sm:hidden">{{ credits.balance ?? 0 }}</span>
                    <span class="hidden sm:inline">{{ creditBalanceRatio() }}</span>
                  }
                </button>
              }

              @if (auth.isAdmin()) {
                <button
                  hlmBtn
                  type="button"
                  variant="ghost"
                  size="icon"
                  class="relative h-9 w-9"
                  title="Live Downloads Queue"
                  aria-label="Open live downloads queue"
                  (click)="queueState.openSheet()"
                >
                  <ng-icon name="lucideDownload" size="17" />
                  @if (queueState.activeCount() > 0) {
                    <span
                      class="accent-dot absolute right-1.5 top-1.5 h-2 w-2 rounded-full"
                      [class.animate-pulse]="queueState.isLive()"
                    ></span>
                  }
                </button>
              }

              <button
                hlmBtn
                type="button"
                variant="ghost"
                size="icon"
                class="h-9 w-9"
                [title]="theme.isDark() ? 'Switch to Light mode' : 'Switch to Dark mode'"
                aria-label="Toggle color theme"
                (click)="theme.toggle()"
              >
                <ng-icon [name]="theme.isDark() ? 'lucideSun' : 'lucideMoon'" size="17" />
              </button>

              @if (auth.user(); as currentUser) {
                <button
                  type="button"
                  class="flex items-center gap-2 rounded-full border border-border bg-secondary px-2 py-1 text-xs transition-colors hover:bg-muted"
                  [title]="currentUser.username + ' (' + currentUser.role + ')'"
                  (click)="accountSheetOpen.set(true)"
                >
                  <span
                    class="flex h-5 w-5 items-center justify-center rounded-full bg-primary text-[10px] font-bold text-primary-foreground"
                  >
                    {{ userInitial() }}
                  </span>
                  <span class="hidden max-w-28 truncate font-medium sm:inline">{{ currentUser.username }}</span>
                </button>
              }
            </div>
          </div>

          <!-- Mobile Horizontal Scrollable Tab Strip -->
          <nav
            class="flex overflow-x-auto border-t border-border no-scrollbar md:hidden"
            aria-label="Mobile navigation"
          >
            <div class="flex shrink-0 px-2">
              @for (item of mobileNavItems(); track item.path) {
                <a
                  [routerLink]="item.path"
                  routerLinkActive="text-foreground font-semibold"
                  #rla="routerLinkActive"
                  class="relative flex h-11 shrink-0 items-center gap-1.5 px-3 text-xs font-medium whitespace-nowrap text-muted-foreground transition-colors hover:text-foreground"
                >
                  @if (rla.isActive) {
                    <span
                      aria-hidden="true"
                      class="accent-mark-border-b absolute inset-x-2.5 bottom-0 rounded-full"
                    ></span>
                  }
                  <ng-icon [name]="item.icon" size="14" class="shrink-0" />
                  <span>{{ item.label }}</span>
                  @if (item.showPendingRequestsBadge && downloadsStore.pendingRequestCount() > 0) {
                    <span
                      class="accent-tint-bg accent-text rounded-full px-1.5 py-0.5 font-mono text-[10px] font-semibold leading-none"
                    >
                      {{ downloadsStore.pendingRequestCount() }}
                    </span>
                  }
                  @if (item.showQueueBadge && queueState.activeCount() > 0) {
                    <span
                      class="accent-tint-bg accent-text rounded-full px-1.5 py-0.5 font-mono text-[10px] font-semibold leading-none"
                    >
                      {{ queueState.activeCount() }}
                    </span>
                  }
                </a>
              }
            </div>
          </nav>
        </header>

        <!-- Main Routed View -->
        <main
          class="mx-auto w-full max-w-6xl flex-1 pt-4 pb-[calc(1rem+env(safe-area-inset-bottom,0px))] pl-[calc(1rem+env(safe-area-inset-left,0px))] pr-[calc(1rem+env(safe-area-inset-right,0px))] sm:pt-6 sm:pb-[calc(1.5rem+env(safe-area-inset-bottom,0px))] sm:pl-[calc(1.5rem+env(safe-area-inset-left,0px))] sm:pr-[calc(1.5rem+env(safe-area-inset-right,0px))] md:pl-6"
        >
          <router-outlet />
        </main>
      </div>
    </div>

    <!-- Admin Live Queue Slide-Over / Bottom Sheet -->
    @if (auth.isAdmin() && queueState.sheetOpen()) {
      <div
        class="fixed inset-0 z-50 flex items-end bg-black/60 backdrop-blur-xs sm:items-stretch sm:justify-end"
        (click)="queueState.closeSheet()"
      >
        <div
          class="flex max-h-[85dvh] w-full flex-col rounded-t-2xl border-t border-border bg-card pb-safe shadow-2xl sm:h-full sm:max-h-full sm:max-w-md sm:rounded-none sm:border-t-0 sm:border-l sm:pt-safe sm:pr-safe"
          role="dialog"
          aria-modal="true"
          aria-label="Live Downloads Queue"
          (click)="$event.stopPropagation()"
        >
          <div class="mx-auto mt-2 h-1 w-10 rounded-full bg-muted-foreground/30 sm:hidden"></div>
          <div class="flex items-center justify-between border-b border-border px-5 py-3.5">
            <div>
              <h2 class="text-sm font-semibold">Live Downloads</h2>
              <p class="text-xs text-muted-foreground">Active queue summary</p>
            </div>
            <button
              hlmBtn
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Close queue panel"
              (click)="queueState.closeSheet()"
            >
              <ng-icon name="lucideX" size="16" />
            </button>
          </div>

          <div class="flex-1 space-y-3 overflow-y-auto p-5">
            @if (queueState.items().length === 0) {
              <div class="rounded-xl border border-dashed border-border bg-muted/25 px-4 py-8 text-center">
                <div class="text-sm font-medium text-foreground">No active downloads</div>
                <p class="mt-1 text-xs text-muted-foreground">
                  Queued and in-progress transfers will appear here in real time.
                </p>
              </div>
            } @else {
              @for (item of queueState.items(); track item.id) {
                <div class="space-y-2 rounded-xl border border-border bg-muted/30 p-3.5">
                  <div class="flex items-start justify-between gap-2">
                    <div class="min-w-0">
                      <div class="truncate text-sm font-semibold">{{ item.title }}</div>
                      @if (item.subtitle) {
                        <div class="truncate text-xs text-muted-foreground">{{ item.subtitle }}</div>
                      }
                    </div>
                    <span hlmBadge variant="secondary" class="shrink-0 font-mono text-[10px]">
                      {{ item.status.toUpperCase() }}
                    </span>
                  </div>
                  <hlm-progress [value]="item.progressPercent">
                    <hlm-progress-indicator />
                  </hlm-progress>
                  <div class="flex items-center justify-between text-[11px] font-mono text-muted-foreground">
                    <span>{{ item.progressPercent }}%</span>
                    @if (item.speedLabel) {
                      <span>{{ item.speedLabel }}</span>
                    }
                  </div>
                </div>
              }
            }
          </div>

          <div class="border-t border-border px-5 py-3">
            <a
              hlmBtn
              routerLink="/downloads"
              class="w-full"
              (click)="queueState.closeSheet()"
            >
              Open Full Downloads Queue
            </a>
          </div>
        </div>
      </div>
    }

    <!-- Responsive Account Sheet (Bottom Sheet on Mobile, Centered Modal on Desktop) -->
    @if (accountSheetOpen() && auth.user(); as currentUser) {
      <div
        class="fixed inset-0 z-50 flex items-end justify-center bg-black/60 backdrop-blur-xs sm:items-center sm:p-4"
        (click)="accountSheetOpen.set(false)"
      >
        <div
          class="flex w-full max-w-sm flex-col overflow-hidden rounded-t-2xl border border-border bg-card pb-safe shadow-2xl sm:rounded-2xl sm:pb-0"
          role="dialog"
          aria-modal="true"
          aria-label="Account"
          (click)="$event.stopPropagation()"
        >
          <div class="mx-auto mt-2 h-1 w-10 rounded-full bg-muted-foreground/30 sm:hidden"></div>
          <div class="flex items-center justify-between border-b border-border px-5 py-3.5">
            <h2 class="text-sm font-semibold">Account</h2>
            <button
              hlmBtn
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Close account sheet"
              (click)="accountSheetOpen.set(false)"
            >
              <ng-icon name="lucideX" size="16" />
            </button>
          </div>
          <div class="space-y-4 p-5">
            <div class="flex items-center gap-3">
              <span
                class="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-primary text-sm font-bold text-primary-foreground"
              >
                {{ userInitial() }}
              </span>
              <div class="min-w-0 flex-1">
                <div class="truncate text-sm font-semibold">{{ currentUser.username }}</div>
                <div class="mt-0.5">
                  <span
                    hlmBadge
                    [variant]="currentUser.role === 'admin' ? 'default' : 'secondary'"
                    class="font-mono text-[10px]"
                  >
                    {{ currentUser.role.toUpperCase() }}
                  </span>
                </div>
              </div>
            </div>

            @if (downloadsStore.creditsEnabled() && downloadsStore.creditSummary(); as credits) {
              <div class="flex items-center justify-between rounded-xl border border-border bg-muted/35 px-3.5 py-2.5">
                <div>
                  <div class="text-xs font-semibold">Request Credits</div>
                  <div class="font-mono text-[11px] text-muted-foreground">
                    @if (credits.unlimited) {
                      Unlimited (∞)
                    } @else {
                      {{ creditBalanceRatio() }} remaining
                    }
                  </div>
                </div>
                <button
                  hlmBtn
                  type="button"
                  variant="outline"
                  size="sm"
                  (click)="openCreditHistoryFromAccount()"
                >
                  <ng-icon name="lucideCoins" size="14" />
                  History
                </button>
              </div>
            }

            <div class="flex items-center justify-between rounded-xl border border-border bg-muted/35 px-3.5 py-2.5">
              <div>
                <div class="text-xs font-semibold">Appearance</div>
                <div class="text-[11px] text-muted-foreground">
                  {{ theme.isDark() ? 'Midnight Slate (Dark)' : 'Light Mode' }}
                </div>
              </div>
              <button hlmBtn type="button" variant="outline" size="sm" (click)="theme.toggle()">
                <ng-icon [name]="theme.isDark() ? 'lucideSun' : 'lucideMoon'" size="14" />
                {{ theme.isDark() ? 'Light' : 'Dark' }}
              </button>
            </div>
          </div>
          <div class="flex items-center justify-end gap-2 border-t border-border px-5 py-3">
            <button hlmBtn type="button" variant="outline" (click)="accountSheetOpen.set(false)">
              Close
            </button>
            <button hlmBtn type="button" variant="destructive" (click)="logout()">
              <ng-icon name="lucideLogOut" size="14" />
              Sign out
            </button>
          </div>
        </div>
      </div>
    }

    @defer (when creditHistoryOpen()) {
      <app-credit-history-dialog
        [open]="creditHistoryOpen()"
        (closed)="creditHistoryOpen.set(false)"
      />
    }
  `,
})
export class ShellComponent implements OnDestroy {
  protected readonly auth = inject(AuthService);
  protected readonly theme = inject(ThemeService);
  protected readonly queueState = inject(QueueStateService);
  protected readonly downloadsStore = inject(DownloadsStoreService);
  private readonly searchState = inject(SearchStateService);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly toast = inject(ToastService);

  constructor() {
    effect(() => {
      this.downloadsStore.syncForUser(this.auth.user());
    });
    effect(() => {
      if (!this.downloadsStore.creditsEnabled() && this.creditHistoryOpen()) {
        this.creditHistoryOpen.set(false);
      }
    });
  }

  ngOnDestroy(): void {
    this.downloadsStore.disconnect(true);
  }

  protected readonly sidebarCollapsed = signal<boolean>(this.readCollapsedState());
  protected readonly accountSheetOpen = signal<boolean>(false);
  protected readonly creditHistoryOpen = signal<boolean>(false);

  protected readonly creditBalanceRatio = computed(() =>
    formatCreditBalanceRatio(this.downloadsStore.creditSummary()),
  );

  protected readonly discoverItems: readonly NavItem[] = [
    { path: '/search', label: 'Search', icon: 'lucideSearch' },
    {
      path: '/requests',
      label: 'Requests',
      icon: 'lucideInbox',
      showPendingRequestsBadge: true,
    },
  ];

  protected readonly adminItems: readonly NavItem[] = [
    {
      path: '/downloads',
      label: 'Downloads',
      icon: 'lucideDownload',
      adminOnly: true,
      showQueueBadge: true,
    },
    { path: '/users', label: 'Users', icon: 'lucideUsers', adminOnly: true },
    { path: '/settings', label: 'Settings', icon: 'lucideSettings', adminOnly: true },
  ];

  protected readonly mobileNavItems = computed(() =>
    this.auth.isAdmin() ? [...this.discoverItems, ...this.adminItems] : [...this.discoverItems],
  );

  protected readonly userInitial = computed(() => {
    const username = this.auth.user()?.username ?? '';
    return username.length > 0 ? username[0].toUpperCase() : '?';
  });

  protected readonly pageTitle = toSignal(
    this.router.events.pipe(
      filter((event) => event instanceof NavigationEnd),
      startWith(null),
      map(() => this.resolveRouteTitle()),
    ),
    { initialValue: this.resolveRouteTitle() },
  );

  protected toggleSidebar(): void {
    const next = !this.sidebarCollapsed();
    this.sidebarCollapsed.set(next);
    try {
      globalThis.localStorage?.setItem(SIDEBAR_STORAGE_KEY, next ? '1' : '0');
    } catch {
      // Ignore storage write errors
    }
  }

  protected openCreditHistoryFromAccount(): void {
    this.accountSheetOpen.set(false);
    this.creditHistoryOpen.set(true);
  }

  protected async logout(): Promise<void> {
    this.accountSheetOpen.set(false);
    this.creditHistoryOpen.set(false);
    this.downloadsStore.disconnect(true);
    this.queueState.reset();
    this.searchState.clear();
    await this.auth.logout();
    this.toast.info('Signed out');
    await this.router.navigate(['/login'], { replaceUrl: true });
  }

  private resolveRouteTitle(): string {
    let active: ActivatedRoute | null = this.route;
    while (active?.firstChild) {
      active = active.firstChild;
    }
    const title = active?.snapshot?.data?.['title'];
    return typeof title === 'string' && title.length > 0 ? title : 'bro-watch';
  }

  private readCollapsedState(): boolean {
    try {
      return globalThis.localStorage?.getItem(SIDEBAR_STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  }
}
