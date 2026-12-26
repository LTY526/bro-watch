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
  lucideArrowUp,
  lucideCheck,
  lucideChevronRight,
  lucideFolder,
  lucideFolderPlus,
  lucideHardDrive,
  lucideRefreshCw,
  lucideX,
} from '@ng-icons/lucide';
import { HlmAlert, HlmAlertDescription } from '@spartan-ng/helm/alert';
import { HlmButton } from '@spartan-ng/helm/button';
import { HlmInput } from '@spartan-ng/helm/input';
import { ApiError, ApiService } from '../../core/api.service';
import type {
  BrowseMediaResult,
  CreatedMediaDirResult,
  FolderBrowseScope,
  LibraryRootSetting,
  MediaRootInfo,
  MediaRootsResponse,
} from '../../core/models';
import { ToastService } from '../../core/toast.service';
import {
  type FolderBreadcrumbSegment,
  buildFolderBreadcrumbs,
  buildFolderBrowseParams,
  buildFolderRootChoices,
  canConfirmFolderSelection,
  isFolderRootChipActive,
} from './folder-browser.utils';

@Component({
  selector: 'app-folder-browser',
  standalone: true,
  imports: [HlmButton, HlmInput, HlmAlert, HlmAlertDescription, NgIcon],
  viewProviders: [
    provideIcons({
      lucideFolder,
      lucideFolderPlus,
      lucideHardDrive,
      lucideArrowUp,
      lucideChevronRight,
      lucideCheck,
      lucideRefreshCw,
      lucideX,
    }),
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (open()) {
      <div
        class="fixed inset-0 z-[60] flex items-end justify-center bg-black/70 backdrop-blur-xs sm:items-center sm:p-4"
        (click)="close()"
      >
        <div
          class="flex max-h-[88dvh] w-full max-w-xl flex-col overflow-hidden rounded-t-2xl border border-border bg-card pb-safe shadow-2xl sm:rounded-2xl sm:pb-0"
          role="dialog"
          aria-modal="true"
          [attr.aria-label]="title()"
          (click)="$event.stopPropagation()"
        >
          <div class="mx-auto mt-2 h-1 w-10 rounded-full bg-muted-foreground/30 sm:hidden"></div>

          <div class="flex items-center justify-between gap-2 border-b border-border px-5 py-3.5">
            <div class="min-w-0">
              <h2 class="truncate text-base font-semibold text-foreground">{{ title() }}</h2>
              @if (subtitle(); as customSubtitle) {
                <p class="text-xs text-muted-foreground">{{ customSubtitle }}</p>
              } @else if (isFilesystemScope()) {
                <p class="text-xs text-muted-foreground">
                  Browse mounted container folders from <code class="font-mono">/</code> · System directories and <code class="font-mono">.incomplete</code> are hidden
                </p>
              } @else {
                <p class="text-xs text-muted-foreground">
                  Confined to mounted media roots · <code class="font-mono">.incomplete</code> staging directories are hidden
                </p>
              }
            </div>
            <button
              hlmBtn
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Close folder browser"
              (click)="close()"
            >
              <ng-icon name="lucideX" size="16" />
            </button>
          </div>

          <div class="flex-1 space-y-4 overflow-y-auto p-5">
            <!-- Mounted Roots / Quick Location Chips -->
            @if (rootChoices().length > 0) {
              <div class="space-y-1.5">
                <div class="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                  {{ isFilesystemScope() ? 'Quick Locations' : 'Media Roots' }}
                </div>
                <div class="flex flex-wrap gap-1.5">
                  @for (root of rootChoices(); track root.path) {
                    <button
                      hlmBtn
                      type="button"
                      size="sm"
                      class="rounded-full"
                      [variant]="isRootChipActive(root.path) ? 'default' : 'outline'"
                      (click)="browse(root.path)"
                    >
                      <ng-icon name="lucideHardDrive" size="13" />
                      {{ root.label }}
                    </button>
                  }
                </div>
              </div>
            }

            <!-- Breadcrumb Bar -->
            @if (browseResult(); as current) {
              <div class="flex flex-wrap items-center gap-1 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs">
                @for (crumb of breadcrumbs(); track crumb.path; let isLast = $last) {
                  @if (!$first) {
                    <ng-icon name="lucideChevronRight" size="13" class="text-muted-foreground" />
                  }
                  <button
                    type="button"
                    class="rounded px-1.5 py-0.5 font-mono transition-colors hover:bg-muted"
                    [class.font-semibold]="isLast"
                    [class.text-foreground]="isLast"
                    [class.text-muted-foreground]="!isLast"
                    (click)="browse(crumb.path)"
                  >
                    {{ crumb.label }}
                  </button>
                }
              </div>
            }

            @if (errorMessage()) {
              <div hlmAlert variant="destructive">
                <div hlmAlertDescription>{{ errorMessage() }}</div>
              </div>
            }

            <!-- Directory Listing -->
            <div class="overflow-hidden rounded-xl border border-border">
              @if (loading()) {
                <div class="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
                  <ng-icon name="lucideRefreshCw" size="15" class="animate-spin" />
                  Loading folders...
                </div>
              } @else if (browseResult(); as current) {
                <div class="divide-y divide-border">
                  @if (current.parentPath) {
                    <button
                      type="button"
                      class="flex w-full items-center gap-2.5 px-3.5 py-2.5 text-left text-sm text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground"
                      (click)="browse(current.parentPath!)"
                    >
                      <ng-icon name="lucideArrowUp" size="15" />
                      <span class="font-mono text-xs">.. (Parent Directory)</span>
                    </button>
                  }

                  @for (dir of visibleDirectories(); track dir.path) {
                    <button
                      type="button"
                      class="flex w-full items-center gap-2.5 px-3.5 py-2.5 text-left text-sm transition-colors hover:bg-muted/50"
                      (click)="browse(dir.path)"
                    >
                      <ng-icon name="lucideFolder" size="16" class="shrink-0 accent-text" />
                      <span class="min-w-0 flex-1 truncate font-medium text-foreground">{{ dir.name }}</span>
                      <ng-icon name="lucideChevronRight" size="14" class="shrink-0 text-muted-foreground" />
                    </button>
                  } @empty {
                    <div class="px-4 py-6 text-center text-xs text-muted-foreground">
                      @if (isFilesystemScope()) {
                        @if (current.path === '/') {
                          No mount directories found at <code class="font-mono">/</code>. Mount a volume into the container to browse it here.
                        } @else {
                          No subdirectories in this folder. You can select this directory.
                        }
                      } @else {
                        No subdirectories in this folder. You can select this directory or create a new folder below.
                      }
                    </div>
                  }
                </div>
              }
            </div>

            <!-- Inline Create New Folder (roots scope only; mkdir stays confined to effective roots) -->
            @if (!isFilesystemScope() && browseResult(); as current) {
              <div class="space-y-1.5">
                <label for="new-folder-name" class="text-xs font-medium text-muted-foreground">
                  Create subfolder in <code class="font-mono text-foreground">{{ current.path }}</code>
                </label>
                <div class="flex gap-2">
                  <input
                    id="new-folder-name"
                    hlmInput
                    class="flex-1"
                    placeholder="New folder name..."
                    [value]="newFolderName()"
                    (input)="newFolderName.set($any($event.target).value)"
                    (keydown.enter)="createFolder()"
                  />
                  <button
                    hlmBtn
                    type="button"
                    variant="secondary"
                    [disabled]="creating() || newFolderName().trim().length === 0"
                    (click)="createFolder()"
                  >
                    <ng-icon name="lucideFolderPlus" size="15" />
                    {{ creating() ? 'Creating...' : 'New Folder' }}
                  </button>
                </div>
              </div>
            }
          </div>

          <div class="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-card px-5 py-3">
            <div class="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">
              @if (isFilesystemScope() && browseResult()?.path === '/') {
                <span>/ · Select a subfolder</span>
              } @else {
                <span>{{ browseResult()?.path ?? '' }}</span>
              }
            </div>
            <div class="flex shrink-0 gap-2">
              <button hlmBtn type="button" variant="outline" (click)="close()">Cancel</button>
              <button
                hlmBtn
                type="button"
                [disabled]="!canConfirmSelection()"
                (click)="confirmSelection()"
              >
                <ng-icon name="lucideCheck" size="15" />
                Select Folder
              </button>
            </div>
          </div>
        </div>
      </div>
    }
  `,
})
export class FolderBrowserComponent {
  private readonly api = inject(ApiService);
  private readonly toast = inject(ToastService);

  readonly open = input.required<boolean>();
  readonly initialPath = input<string | null>(null);
  readonly presetRoots = input<readonly LibraryRootSetting[]>([]);
  readonly browseScope = input<FolderBrowseScope>('roots');
  readonly title = input<string>('Browse Destination Folder');
  readonly subtitle = input<string | null>(null);

  readonly closed = output<void>();
  readonly selected = output<string>();

  protected readonly roots = signal<MediaRootInfo[]>([]);
  protected readonly browseResult = signal<BrowseMediaResult | null>(null);
  protected readonly loading = signal<boolean>(false);
  protected readonly creating = signal<boolean>(false);
  protected readonly errorMessage = signal<string | null>(null);
  protected readonly newFolderName = signal<string>('');

  protected readonly isFilesystemScope = computed(() => this.browseScope() === 'filesystem');

  protected readonly rootChoices = computed(() =>
    buildFolderRootChoices(this.presetRoots(), this.roots(), this.browseScope()),
  );

  protected readonly visibleDirectories = computed(() =>
    (this.browseResult()?.directories ?? []).filter((d) => d.name !== '.incomplete'),
  );

  protected readonly breadcrumbs = computed<FolderBreadcrumbSegment[]>(() =>
    buildFolderBreadcrumbs(this.browseResult()),
  );

  protected readonly canConfirmSelection = computed(
    () => !this.loading() && canConfirmFolderSelection(this.browseResult(), this.browseScope()),
  );

  constructor() {
    effect(() => {
      if (this.open()) {
        this.newFolderName.set('');
        this.errorMessage.set(null);
        void this.initialize();
      }
    });
  }

  protected isRootChipActive(chipPath: string): boolean {
    return isFolderRootChipActive(this.browseResult(), chipPath, this.browseScope());
  }

  protected close(): void {
    this.closed.emit();
  }

  protected async browse(targetPath?: string): Promise<void> {
    this.loading.set(true);
    this.errorMessage.set(null);
    try {
      const params = buildFolderBrowseParams(targetPath, this.browseScope());
      const result = await this.api.get<BrowseMediaResult>('/api/files/browse', params);
      this.browseResult.set(result);
    } catch (err) {
      this.errorMessage.set(
        err instanceof ApiError ? err.message : 'Unable to browse directory.',
      );
    } finally {
      this.loading.set(false);
    }
  }

  protected async createFolder(): Promise<void> {
    if (this.isFilesystemScope()) return;
    const current = this.browseResult();
    const name = this.newFolderName().trim();
    if (!current || !name || this.creating()) return;

    this.creating.set(true);
    this.errorMessage.set(null);
    try {
      const created = await this.api.post<CreatedMediaDirResult>('/api/files/mkdir', {
        parentPath: current.path,
        name,
      });
      this.newFolderName.set('');
      this.toast.success(`Created folder "${created.name}"`);
      await this.browse(created.path);
    } catch (err) {
      this.errorMessage.set(
        err instanceof ApiError ? err.message : 'Could not create directory.',
      );
    } finally {
      this.creating.set(false);
    }
  }

  protected confirmSelection(): void {
    const current = this.browseResult();
    if (!canConfirmFolderSelection(current, this.browseScope()) || !current) return;
    this.selected.emit(current.path);
    this.closed.emit();
  }

  private async initialize(): Promise<void> {
    this.loading.set(true);
    this.errorMessage.set(null);
    this.browseResult.set(null);
    const scope = this.browseScope();
    try {
      const rootsRes = await this.api.get<MediaRootsResponse>('/api/files/roots');
      this.roots.set(rootsRes.roots);

      const preferred = this.initialPath()?.trim();
      if (preferred) {
        try {
          const result = await this.api.get<BrowseMediaResult>(
            '/api/files/browse',
            buildFolderBrowseParams(preferred, scope),
          );
          this.browseResult.set(result);
          return;
        } catch {
          // Fall back to default root (or "/" in filesystem mode) if initial path does not exist yet
        }
      }

      if (scope === 'filesystem') {
        const result = await this.api.get<BrowseMediaResult>(
          '/api/files/browse',
          buildFolderBrowseParams('/', 'filesystem'),
        );
        this.browseResult.set(result);
        return;
      }

      const fallbackRoot = rootsRes.roots.find((r) => r.exists)?.path ?? rootsRes.roots[0]?.path;
      const result = await this.api.get<BrowseMediaResult>(
        '/api/files/browse',
        buildFolderBrowseParams(fallbackRoot, 'roots'),
      );
      this.browseResult.set(result);
    } catch (err) {
      this.errorMessage.set(
        err instanceof ApiError ? err.message : 'Unable to load media roots.',
      );
    } finally {
      this.loading.set(false);
    }
  }
}
