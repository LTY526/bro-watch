import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { RouterLink } from '@angular/router';
import { NgIcon, provideIcons } from '@ng-icons/core';
import {
  lucideAlertCircle,
  lucideArrowRight,
  lucideArrowUp,
  lucideCheckSquare,
  lucideChevronRight,
  lucideCloud,
  lucideFile,
  lucideFilm,
  lucideFolder,
  lucideGlobe,
  lucideLink,
  lucideRefreshCw,
  lucideSearch,
  lucideSettings,
  lucideSparkles,
  lucideSubtitles,
} from '@ng-icons/lucide';
import { HlmAlert, HlmAlertDescription, HlmAlertTitle } from '@spartan-ng/helm/alert';
import { HlmBadge } from '@spartan-ng/helm/badge';
import { HlmButton } from '@spartan-ng/helm/button';
import { HlmCheckbox } from '@spartan-ng/helm/checkbox';
import { HlmInput } from '@spartan-ng/helm/input';
import { ApiError, ApiService } from '../../core/api.service';
import type {
  FulfillmentProviderDTO,
  OpenListEntryDTO,
  OpenListListResponse,
} from '../../core/models';
import { formatBytes } from '../requests/requests.utils';
import {
  type ExternalSourceCandidate,
  type OpenListBreadcrumb,
  buildOpenListBreadcrumbs,
  buildOpenListCandidates,
  resolveProviderIconName,
} from './external-fulfillment.utils';

@Component({
  selector: 'app-openlist-browser',
  standalone: true,
  imports: [
    RouterLink,
    HlmAlert,
    HlmAlertTitle,
    HlmAlertDescription,
    HlmBadge,
    HlmButton,
    HlmCheckbox,
    HlmInput,
    NgIcon,
  ],
  viewProviders: [
    provideIcons({
      lucideAlertCircle,
      lucideArrowRight,
      lucideArrowUp,
      lucideCheckSquare,
      lucideChevronRight,
      lucideCloud,
      lucideFile,
      lucideFilm,
      lucideFolder,
      lucideGlobe,
      lucideLink,
      lucideRefreshCw,
      lucideSearch,
      lucideSettings,
      lucideSparkles,
      lucideSubtitles,
    }),
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (!isConfigured()) {
      <div hlmAlert class="border-amber-500/40 bg-amber-500/10">
        <ng-icon [name]="providerIconName()" size="16" class="text-amber-500" />
        <h4 hlmAlertTitle>{{ providerName() }} is not configured</h4>
        <div hlmAlertDescription class="space-y-2.5 text-xs">
          <p>
            Enable {{ providerName() }} and complete its required configuration under
            <strong>Settings → Providers</strong> to browse remote files.
          </p>
          <a hlmBtn routerLink="/settings" size="sm" variant="secondary">
            <ng-icon name="lucideSettings" size="14" />
            Configure {{ providerName() }} in Settings
          </a>
        </div>
      </div>
    } @else {
      <div class="space-y-3">
        <!-- Breadcrumbs & Controls -->
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex min-w-0 flex-1 flex-wrap items-center gap-1 rounded-lg border border-border bg-muted/40 px-2.5 py-1.5 text-xs">
            @for (crumb of breadcrumbs(); track crumb.path; let isLast = $last) {
              @if (!$first) {
                <ng-icon name="lucideChevronRight" size="12" class="text-muted-foreground" />
              }
              <button
                type="button"
                class="rounded px-1.5 py-0.5 font-mono transition-colors hover:bg-muted"
                [class.font-semibold]="isLast"
                [class.text-foreground]="isLast"
                [class.text-muted-foreground]="!isLast"
                (click)="browse(crumb.path, false)"
              >
                {{ crumb.label }}
              </button>
            }
          </div>

          <button
            hlmBtn
            type="button"
            variant="outline"
            size="sm"
            class="h-8"
            [disabled]="loading()"
            (click)="browse(currentPath(), true)"
          >
            <ng-icon name="lucideRefreshCw" size="13" [class.animate-spin]="loading()" />
            Refresh
          </button>
        </div>

        <!-- Filter & Quick Select -->
        <div class="flex flex-wrap items-center gap-2">
          <div class="relative min-w-[180px] flex-1">
            <ng-icon
              name="lucideSearch"
              size="13"
              class="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground"
            />
            <input
              hlmInput
              class="h-8 w-full pl-8 text-xs"
              placeholder="Filter current folder..."
              [value]="filterQuery()"
              (input)="filterQuery.set($any($event.target).value)"
            />
          </div>

          <button
            hlmBtn
            type="button"
            variant="outline"
            size="sm"
            class="h-8 text-xs"
            [disabled]="fileEntries().length === 0"
            (click)="selectByRoles(['video'])"
          >
            Select Videos
          </button>
          <button
            hlmBtn
            type="button"
            variant="outline"
            size="sm"
            class="h-8 text-xs"
            [disabled]="fileEntries().length === 0"
            (click)="selectByRoles(['video', 'subtitle'])"
          >
            Videos &amp; Subs
          </button>
          <button
            hlmBtn
            type="button"
            variant="outline"
            size="sm"
            class="h-8 text-xs"
            [disabled]="fileEntries().length === 0"
            (click)="selectAllVisibleFiles()"
          >
            All Files
          </button>
          @if (selectedCount() > 0) {
            <button
              hlmBtn
              type="button"
              variant="ghost"
              size="sm"
              class="h-8 text-xs"
              (click)="clearSelection()"
            >
              Clear ({{ selectedCount() }})
            </button>
          }
        </div>

        @if (errorMessage()) {
          <div hlmAlert variant="destructive">
            <ng-icon name="lucideAlertCircle" size="15" />
            <div hlmAlertDescription class="text-xs">{{ errorMessage() }}</div>
          </div>
        }

        <!-- Directory & File Listing -->
        <div class="max-h-72 overflow-y-auto rounded-xl border border-border">
          @if (loading()) {
            <div class="flex items-center justify-center gap-2 py-10 text-xs text-muted-foreground">
              <ng-icon name="lucideRefreshCw" size="15" class="animate-spin" />
              Loading {{ providerName() }} directory...
            </div>
          } @else {
            <div class="divide-y divide-border">
              @if (parentPath(); as parent) {
                <button
                  type="button"
                  class="flex w-full items-center gap-2.5 px-3.5 py-2.5 text-left text-xs text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground"
                  (click)="browse(parent, false)"
                >
                  <ng-icon name="lucideArrowUp" size="14" />
                  <span class="font-mono">.. (Parent Directory)</span>
                </button>
              }

              @for (entry of filteredEntries(); track entry.path) {
                @if (entry.isDir) {
                  <button
                    type="button"
                    class="flex w-full items-center gap-2.5 px-3.5 py-2.5 text-left text-sm transition-colors hover:bg-muted/50"
                    (click)="browse(entry.path, false)"
                  >
                    <ng-icon name="lucideFolder" size="15" class="accent-text shrink-0" />
                    <span class="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
                      {{ entry.name }}
                    </span>
                    <ng-icon name="lucideChevronRight" size="14" class="shrink-0 text-muted-foreground" />
                  </button>
                } @else {
                  @let checked = isSelected(entry.path);
                  <div
                    class="flex cursor-pointer items-center gap-2.5 px-3.5 py-2.5 transition-colors"
                    [class]="checked ? 'bg-accent/20' : 'hover:bg-muted/40'"
                    (click)="toggleFileSelection(entry)"
                  >
                    <div (click)="$event.stopPropagation()">
                      <hlm-checkbox
                        [checked]="checked"
                        (checkedChange)="setFileSelection(entry, $event)"
                      />
                    </div>
                    <ng-icon
                      [name]="
                        entry.detectedRole === 'video'
                          ? 'lucideFilm'
                          : entry.detectedRole === 'subtitle'
                            ? 'lucideSubtitles'
                            : 'lucideFile'
                      "
                      size="14"
                      class="shrink-0 text-muted-foreground"
                    />
                    <div class="min-w-0 flex-1">
                      <div class="truncate font-mono text-xs text-foreground">{{ entry.name }}</div>
                      <div class="flex flex-wrap items-center gap-1.5 text-[10.5px] text-muted-foreground">
                        <span>{{ formatSize(entry.sizeBytes) }}</span>
                        @if (entry.extension) {
                          <span class="font-mono">{{ entry.extension }}</span>
                        }
                      </div>
                    </div>
                    <span
                      hlmBadge
                      class="shrink-0 font-mono text-[10px]"
                      [variant]="entry.detectedRole === 'video' ? 'default' : 'secondary'"
                      [class.bg-cyan-500/15]="entry.detectedRole === 'subtitle'"
                      [class.text-cyan-600]="entry.detectedRole === 'subtitle'"
                      [class.dark:text-cyan-400]="entry.detectedRole === 'subtitle'"
                    >
                      {{
                        entry.detectedRole === 'video'
                          ? 'VIDEO'
                          : entry.detectedRole === 'subtitle'
                            ? 'SUBTITLE'
                            : 'EXTRA'
                      }}
                    </span>
                  </div>
                }
              } @empty {
                <div class="px-4 py-8 text-center text-xs text-muted-foreground">
                  No files or folders match in this directory.
                </div>
              }

              @if (hasMoreEntries()) {
                <div class="flex items-center justify-center px-3.5 py-2.5">
                  <button
                    hlmBtn
                    type="button"
                    variant="outline"
                    size="sm"
                    class="h-7 text-xs"
                    [disabled]="loadingMore()"
                    (click)="loadMore()"
                  >
                    <ng-icon name="lucideRefreshCw" size="12" [class.animate-spin]="loadingMore()" />
                    {{ loadingMore() ? 'Loading...' : 'Load More (' + entries().length + ' / ' + totalEntries() + ')' }}
                  </button>
                </div>
              }
            </div>
          }
        </div>

        <!-- Selection Footer -->
        <div class="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-muted/30 px-3.5 py-2.5">
          <div class="text-xs text-muted-foreground">
            @if (selectedCount() > 0) {
              <strong class="text-foreground">{{ selectedCount() }}</strong>
              file{{ selectedCount() === 1 ? '' : 's' }} selected for Episode Mapper
              <span class="hidden sm:inline">({{ providerName() }} stays strictly read-only)</span>
            } @else {
              Select video, subtitle, or extra files from one or more folders to continue.
            }
          </div>
          <button
            hlmBtn
            type="button"
            size="sm"
            [disabled]="selectedCount() === 0"
            (click)="proceed()"
          >
            Map {{ selectedCount() }} File{{ selectedCount() === 1 ? '' : 's' }}
            <ng-icon name="lucideArrowRight" size="14" />
          </button>
        </div>
      </div>
    }
  `,
})
export class OpenListBrowserComponent {
  private readonly api = inject(ApiService);

  readonly provider = input.required<FulfillmentProviderDTO>();

  readonly proceedToMapper = output<ExternalSourceCandidate[]>();

  protected readonly currentPath = signal<string>('/');
  protected readonly parentPath = signal<string | null>(null);
  protected readonly entries = signal<OpenListEntryDTO[]>([]);
  protected readonly totalEntries = signal<number>(0);
  protected readonly currentPage = signal<number>(1);
  protected readonly loading = signal<boolean>(false);
  protected readonly loadingMore = signal<boolean>(false);
  protected readonly errorMessage = signal<string | null>(null);
  protected readonly filterQuery = signal<string>('');
  protected readonly selectedByPath = signal<Map<string, OpenListEntryDTO>>(new Map());

  protected readonly hasMoreEntries = computed(
    () => this.totalEntries() > this.entries().length && this.entries().length > 0,
  );

  private browseSeq = 0;
  private loadMoreSeq = 0;
  private activeProviderId: string | null = null;
  private initializedForKey: string | null = null;

  protected readonly providerName = computed(
    () => this.provider().displayName || this.provider().shortLabel || this.provider().id,
  );

  protected readonly providerIconName = computed(() =>
    resolveProviderIconName(this.provider().icon),
  );

  protected readonly browseEndpoint = computed(
    () => this.provider().endpoints.browse?.trim() || null,
  );

  protected readonly isConfigured = computed(
    () => this.provider().enabled && this.provider().configured && Boolean(this.browseEndpoint()),
  );

  protected readonly breadcrumbs = computed<OpenListBreadcrumb[]>(() =>
    buildOpenListBreadcrumbs(this.currentPath()),
  );

  protected readonly filteredEntries = computed(() => {
    const q = this.filterQuery().trim().toLowerCase();
    const list = this.entries();
    if (!q) return list;
    return list.filter((e) => e.name.toLowerCase().includes(q));
  });

  protected readonly fileEntries = computed(() =>
    this.filteredEntries().filter((e) => !e.isDir),
  );

  protected readonly selectedCount = computed(() => this.selectedByPath().size);

  constructor() {
    effect(() => {
      const currentProvider = this.provider();
      const id = currentProvider.id;
      const configured = this.isConfigured();
      const endpoint = this.browseEndpoint();
      const initKey = configured && endpoint ? `${id}::${endpoint}` : null;

      untracked(() => {
        if (this.activeProviderId !== null && this.activeProviderId !== id) {
          this.resetStateForProviderSwitch();
        }
        this.activeProviderId = id;

        if (initKey && this.initializedForKey !== initKey) {
          this.initializedForKey = initKey;
          void this.browse('/', false);
        } else if (!initKey) {
          this.initializedForKey = null;
        }
      });
    });
  }

  private resetStateForProviderSwitch(): void {
    this.browseSeq += 1;
    this.loadMoreSeq += 1;
    this.currentPath.set('/');
    this.parentPath.set(null);
    this.entries.set([]);
    this.totalEntries.set(0);
    this.currentPage.set(1);
    this.loading.set(false);
    this.loadingMore.set(false);
    this.errorMessage.set(null);
    this.filterQuery.set('');
    this.selectedByPath.set(new Map());
  }

  protected formatSize(bytes: number): string {
    return formatBytes(bytes);
  }

  protected isSelected(path: string): boolean {
    return this.selectedByPath().has(path);
  }

  protected toggleFileSelection(entry: OpenListEntryDTO): void {
    this.setFileSelection(entry, !this.isSelected(entry.path));
  }

  protected setFileSelection(entry: OpenListEntryDTO, checked: boolean): void {
    if (entry.isDir) return;
    this.selectedByPath.update((prev) => {
      const next = new Map(prev);
      if (checked) {
        next.set(entry.path, entry);
      } else {
        next.delete(entry.path);
      }
      return next;
    });
  }

  protected selectByRoles(roles: ReadonlyArray<'video' | 'subtitle' | 'uncategorized'>): void {
    const roleSet = new Set<string>(roles);
    this.selectedByPath.update((prev) => {
      const next = new Map(prev);
      for (const entry of this.fileEntries()) {
        if (roleSet.has(entry.detectedRole)) {
          next.set(entry.path, entry);
        }
      }
      return next;
    });
  }

  protected selectAllVisibleFiles(): void {
    this.selectedByPath.update((prev) => {
      const next = new Map(prev);
      for (const entry of this.fileEntries()) {
        next.set(entry.path, entry);
      }
      return next;
    });
  }

  protected clearSelection(): void {
    this.selectedByPath.set(new Map());
  }

  protected async browse(path: string, refresh: boolean): Promise<void> {
    const endpoint = this.browseEndpoint();
    if (!this.isConfigured() || !endpoint) return;
    const providerIdAtStart = this.provider().id;
    const providerNameAtStart = this.providerName();
    const seq = ++this.browseSeq;
    this.loadMoreSeq += 1;
    const targetPath = path.trim() || '/';
    this.loading.set(true);
    this.loadingMore.set(false);
    this.errorMessage.set(null);

    try {
      const res = await this.api.post<OpenListListResponse>(endpoint, {
        path: targetPath,
        refresh,
        page: 1,
        perPage: 200,
      });
      if (seq !== this.browseSeq || this.provider().id !== providerIdAtStart) return;
      this.currentPath.set(res.path);
      this.parentPath.set(res.parentPath);
      this.entries.set(res.entries);
      this.totalEntries.set(res.total);
      this.currentPage.set(1);
      this.filterQuery.set('');
    } catch (err) {
      if (seq !== this.browseSeq || this.provider().id !== providerIdAtStart) return;
      this.errorMessage.set(
        err instanceof ApiError ? err.message : `Unable to list ${providerNameAtStart} directory.`,
      );
    } finally {
      if (seq === this.browseSeq && this.provider().id === providerIdAtStart) {
        this.loading.set(false);
      }
    }
  }

  protected async loadMore(): Promise<void> {
    const endpoint = this.browseEndpoint();
    if (
      !this.isConfigured() ||
      !endpoint ||
      this.loading() ||
      this.loadingMore() ||
      !this.hasMoreEntries()
    ) {
      return;
    }
    const providerIdAtStart = this.provider().id;
    const providerNameAtStart = this.providerName();
    const seq = this.browseSeq;
    const moreSeq = ++this.loadMoreSeq;
    const nextPage = this.currentPage() + 1;
    this.loadingMore.set(true);
    this.errorMessage.set(null);

    try {
      const res = await this.api.post<OpenListListResponse>(endpoint, {
        path: this.currentPath(),
        refresh: false,
        page: nextPage,
        perPage: 200,
      });
      if (
        seq !== this.browseSeq ||
        moreSeq !== this.loadMoreSeq ||
        this.provider().id !== providerIdAtStart
      ) {
        return;
      }
      this.entries.update((prev) => {
        const seen = new Set(prev.map((e) => e.path));
        const appended = res.entries.filter((e) => !seen.has(e.path));
        return [...prev, ...appended];
      });
      this.totalEntries.set(res.total);
      this.currentPage.set(nextPage);
    } catch (err) {
      if (
        seq !== this.browseSeq ||
        moreSeq !== this.loadMoreSeq ||
        this.provider().id !== providerIdAtStart
      ) {
        return;
      }
      this.errorMessage.set(
        err instanceof ApiError
          ? err.message
          : `Unable to load additional ${providerNameAtStart} entries.`,
      );
    } finally {
      if (moreSeq === this.loadMoreSeq && this.provider().id === providerIdAtStart) {
        this.loadingMore.set(false);
      }
    }
  }

  protected proceed(): void {
    const selected = [...this.selectedByPath().values()];
    if (selected.length === 0) return;
    this.proceedToMapper.emit(buildOpenListCandidates(selected, this.provider().id));
  }
}
