import {
  ChangeDetectionStrategy,
  Component,
  OnDestroy,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { NgIcon, provideIcons } from '@ng-icons/core';
import {
  lucideAlertCircle,
  lucideArrowDown,
  lucideArrowUp,
  lucideCheck,
  lucideGripVertical,
  lucidePlus,
  lucideRefreshCw,
  lucideRotateCcw,
  lucideSlidersHorizontal,
  lucideTrash2,
  lucideX,
} from '@ng-icons/lucide';
import { HlmAlert, HlmAlertDescription, HlmAlertTitle } from '@spartan-ng/helm/alert';
import { HlmBadge } from '@spartan-ng/helm/badge';
import { HlmButton } from '@spartan-ng/helm/button';
import { HlmInput } from '@spartan-ng/helm/input';
import { HlmSwitch } from '@spartan-ng/helm/switch';
import { ApiError, ApiService } from '../../core/api.service';
import type {
  CatalogMediaType,
  CatalogPreferencesResponse,
  DiscoverCatalogDefinition,
  DiscoverCatalogId,
  DiscoverManifestResponse,
  UserCatalogPreferences,
  UserCatalogShelf,
} from '../../core/models';
import { ToastService } from '../../core/toast.service';
import {
  MAX_SHELF_LABEL_LENGTH,
  MAX_USER_CATALOG_SHELVES,
  MIN_USER_CATALOG_SHELVES,
  addCustomShelf,
  areShelvesEqual,
  buildCatalogPreferencesPayload,
  buildManifestGenreOptions,
  cloneCatalogShelves,
  formatDiscoverCatalogLabel,
  hasDuplicateShelf,
  isDefaultShelfId,
  removeShelf,
  reorderShelf,
  resolveShelfTitle,
  toggleShelfEnabled,
} from './discover.utils';

const INTERACTIVE_DRAG_SELECTOR =
  'button, input, select, textarea, a, label, [role="switch"], hlm-switch, brn-switch';

@Component({
  selector: 'app-catalog-customize-dialog',
  standalone: true,
  imports: [
    HlmAlert,
    HlmAlertTitle,
    HlmAlertDescription,
    HlmBadge,
    HlmButton,
    HlmInput,
    HlmSwitch,
    NgIcon,
  ],
  viewProviders: [
    provideIcons({
      lucideSlidersHorizontal,
      lucideArrowUp,
      lucideArrowDown,
      lucideGripVertical,
      lucidePlus,
      lucideTrash2,
      lucideRotateCcw,
      lucideRefreshCw,
      lucideAlertCircle,
      lucideCheck,
      lucideX,
    }),
  ],
  host: {
    '(document:keydown.escape)': 'onEscapeKey()',
  },
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (open()) {
      <div
        class="fixed inset-0 z-50 flex items-end justify-center bg-black/65 backdrop-blur-xs sm:items-center sm:p-4"
        (click)="close()"
      >
        <div
          class="flex max-h-[min(92dvh,calc(100dvh-env(safe-area-inset-top,0px)-1rem))] w-full flex-col overflow-hidden rounded-t-2xl border border-border bg-card pb-safe shadow-2xl sm:max-h-[88vh] sm:max-w-2xl sm:rounded-2xl sm:pb-0"
          role="dialog"
          aria-modal="true"
          aria-label="Customize Discover Shelves"
          (click)="$event.stopPropagation()"
        >
          <div class="mx-auto mt-2 h-1 w-10 rounded-full bg-muted-foreground/30 sm:hidden"></div>

          <!-- Header -->
          <div class="flex items-center justify-between gap-3 border-b border-border px-4 py-3.5 sm:px-5">
            <div class="flex min-w-0 items-center gap-2.5">
              <div class="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-border bg-muted/50 text-foreground">
                <ng-icon name="lucideSlidersHorizontal" size="16" />
              </div>
              <div class="min-w-0">
                <h2 class="truncate text-base font-semibold text-foreground">
                  Customize Discover Shelves
                </h2>
                <p class="truncate text-xs text-muted-foreground">
                  Toggle, reorder, or add Cinemeta recommendation shelves.
                </p>
              </div>
            </div>

            <button
              hlmBtn
              type="button"
              variant="ghost"
              size="icon"
              class="min-h-9 min-w-9 shrink-0"
              aria-label="Close customize dialog"
              [disabled]="busy()"
              (click)="close()"
            >
              <ng-icon name="lucideX" size="16" />
            </button>
          </div>

          <!-- Body -->
          <div class="flex-1 space-y-5 overflow-y-auto p-4 sm:p-5">
            @if (actionError()) {
              <div hlmAlert variant="destructive">
                <ng-icon name="lucideAlertCircle" size="16" />
                <h3 hlmAlertTitle>Could not update preferences</h3>
                <div hlmAlertDescription>{{ actionError() }}</div>
              </div>
            }

            <!-- Existing Shelves Section -->
            <section class="space-y-2.5">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 class="text-sm font-semibold text-foreground">Your Shelves</h3>
                  <p class="text-xs text-muted-foreground">
                    Use switches to show or hide shelves. Reorder with arrows or drag on desktop.
                  </p>
                </div>
                <div class="flex items-center gap-1.5">
                  <span hlmBadge variant="secondary" class="font-mono text-[11px] tabular-nums">
                    {{ enabledCount() }} active
                  </span>
                  <span hlmBadge variant="outline" class="font-mono text-[11px] tabular-nums">
                    {{ draftShelves().length }} / {{ maxShelves }}
                  </span>
                </div>
              </div>

              @if (draftShelves().length === 0) {
                <div class="rounded-xl border border-dashed border-border bg-muted/20 px-4 py-6 text-center text-xs text-muted-foreground">
                  No shelves configured. Add a shelf below or reset to defaults.
                </div>
              } @else {
                <ul class="space-y-2" aria-label="Discover shelves">
                  @for (shelf of draftShelves(); track shelf.id; let idx = $index; let last = $last) {
                    <li
                      class="flex flex-wrap items-center gap-2 rounded-xl border bg-background/60 px-3 py-2.5 transition sm:flex-nowrap sm:gap-3"
                      [class.border-ring]="dragOverIndex() === idx && draggedIndex() !== idx"
                      [class.ring-2]="dragOverIndex() === idx && draggedIndex() !== idx"
                      [class.ring-ring/40]="dragOverIndex() === idx && draggedIndex() !== idx"
                      [class.bg-accent/15]="dragOverIndex() === idx && draggedIndex() !== idx"
                      [class.border-border]="dragOverIndex() !== idx || draggedIndex() === idx"
                      [class.opacity-50]="draggedIndex() === idx"
                      [attr.draggable]="!busy() && draftShelves().length > 1"
                      (dragstart)="onDragStart($event, idx)"
                      (dragover)="onDragOver($event, idx)"
                      (dragleave)="onDragLeave($event, idx)"
                      (drop)="onDrop($event, idx)"
                      (dragend)="onDragEnd()"
                    >
                      <!-- Desktop drag handle -->
                      <span
                        class="hidden shrink-0 items-center text-muted-foreground/70 sm:inline-flex"
                        [class.cursor-grab]="!busy() && draftShelves().length > 1"
                        [class.active:cursor-grabbing]="!busy() && draftShelves().length > 1"
                        title="Drag to reorder"
                        aria-hidden="true"
                      >
                        <ng-icon name="lucideGripVertical" size="16" />
                      </span>

                      <!-- Enable/Disable Switch -->
                      <div class="flex min-h-9 shrink-0 items-center">
                        <hlm-switch
                          [checked]="shelf.enabled"
                          [disabled]="busy()"
                          [aria-label]="'Toggle ' + shelfTitle(shelf)"
                          (checkedChange)="onToggleShelf(shelf.id, $event)"
                        />
                      </div>

                      <!-- Title + Metadata -->
                      <div
                        class="min-w-0 flex-1 transition-opacity"
                        [class.opacity-60]="!shelf.enabled"
                      >
                        <div class="truncate text-sm font-medium text-foreground">
                          {{ shelfTitle(shelf) }}
                        </div>
                        <div class="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                          <span hlmBadge variant="secondary" class="px-1.5 py-0 font-mono text-[10px]">
                            {{ shelf.mediaType === 'movie' ? 'MOVIE' : 'SERIES' }}
                          </span>
                          <span>{{ shelfSubtitle(shelf) }}</span>
                          @if (!isDefaultShelf(shelf.id)) {
                            <span hlmBadge variant="outline" class="px-1.5 py-0 text-[10px]">
                              Custom
                            </span>
                          }
                        </div>
                      </div>

                      <!-- Move Up / Down / Remove Actions -->
                      <div class="ml-auto flex shrink-0 items-center gap-1">
                        <button
                          hlmBtn
                          type="button"
                          variant="outline"
                          size="icon"
                          class="min-h-9 min-w-9"
                          [disabled]="busy() || idx === 0"
                          [attr.aria-label]="'Move ' + shelfTitle(shelf) + ' up'"
                          title="Move up"
                          (click)="moveShelf(idx, idx - 1)"
                        >
                          <ng-icon name="lucideArrowUp" size="14" />
                        </button>
                        <button
                          hlmBtn
                          type="button"
                          variant="outline"
                          size="icon"
                          class="min-h-9 min-w-9"
                          [disabled]="busy() || last"
                          [attr.aria-label]="'Move ' + shelfTitle(shelf) + ' down'"
                          title="Move down"
                          (click)="moveShelf(idx, idx + 1)"
                        >
                          <ng-icon name="lucideArrowDown" size="14" />
                        </button>
                        <button
                          hlmBtn
                          type="button"
                          variant="ghost"
                          size="icon"
                          class="min-h-9 min-w-9 text-muted-foreground hover:text-destructive"
                          [disabled]="busy() || draftShelves().length <= minShelves"
                          [attr.aria-label]="'Remove ' + shelfTitle(shelf)"
                          [title]="
                            draftShelves().length <= minShelves
                              ? 'At least 1 shelf is required'
                              : 'Remove shelf'
                          "
                          (click)="onRemoveShelf(shelf.id)"
                        >
                          <ng-icon name="lucideTrash2" size="14" />
                        </button>
                      </div>
                    </li>
                  }
                </ul>
              }
            </section>

            <!-- Add Custom Shelf Section -->
            <section class="space-y-3 rounded-xl border border-border bg-muted/25 p-4">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 class="text-sm font-semibold text-foreground">Add Custom Shelf</h3>
                  <p class="text-xs text-muted-foreground">
                    Pin a Cinemeta genre or release-year shelf to your Discover page.
                  </p>
                </div>
                @if (isAtShelfCap()) {
                  <span hlmBadge variant="secondary" class="text-[11px]">
                    Max {{ maxShelves }} reached
                  </span>
                }
              </div>

              @if (manifestLoading()) {
                <div class="flex items-center gap-2 py-3 text-xs text-muted-foreground">
                  <ng-icon name="lucideRefreshCw" size="14" class="animate-spin" />
                  <span>Loading Cinemeta catalog options...</span>
                </div>
              } @else if (manifestError()) {
                <!-- D06: Graceful manifest degradation without fake static catalogs -->
                <div class="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-dashed border-border bg-background/60 px-3.5 py-3">
                  <div class="flex min-w-0 items-start gap-2 text-xs text-muted-foreground">
                    <ng-icon name="lucideAlertCircle" size="15" class="mt-0.5 shrink-0" />
                    <span>{{ manifestError() }}</span>
                  </div>
                  <button
                    hlmBtn
                    type="button"
                    variant="outline"
                    size="sm"
                    class="min-h-9 shrink-0"
                    [disabled]="manifestLoading()"
                    (click)="loadManifest(true)"
                  >
                    <ng-icon name="lucideRefreshCw" size="13" />
                    Retry
                  </button>
                </div>
              } @else if (availableMediaTypes().length === 0) {
                <div class="rounded-lg border border-dashed border-border bg-background/60 px-3.5 py-3 text-xs text-muted-foreground">
                  No additional catalog definitions were returned by Cinemeta.
                </div>
              } @else {
                <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <!-- Media Type -->
                  <div class="space-y-1.5">
                    <label
                      for="customize-media-type"
                      class="block text-xs font-medium text-muted-foreground"
                    >
                      Media Type
                    </label>
                    <select
                      id="customize-media-type"
                      class="min-h-9 w-full rounded-lg border border-input bg-background px-3 py-1.5 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring disabled:opacity-50"
                      [disabled]="busy() || isAtShelfCap()"
                      [value]="newMediaType()"
                      (change)="onMediaTypeChange($any($event.target).value)"
                    >
                      @for (mt of availableMediaTypes(); track mt) {
                        <option [value]="mt" [selected]="mt === newMediaType()">
                          {{ mt === 'movie' ? 'Movie' : 'TV Series' }}
                        </option>
                      }
                    </select>
                  </div>

                  <!-- Catalog -->
                  <div class="space-y-1.5">
                    <label
                      for="customize-catalog-id"
                      class="block text-xs font-medium text-muted-foreground"
                    >
                      Catalog
                    </label>
                    <select
                      id="customize-catalog-id"
                      class="min-h-9 w-full rounded-lg border border-input bg-background px-3 py-1.5 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring disabled:opacity-50"
                      [disabled]="busy() || isAtShelfCap() || availableCatalogsForMediaType().length === 0"
                      [value]="newCatalogId()"
                      (change)="onCatalogIdChange($any($event.target).value)"
                    >
                      @for (cat of availableCatalogsForMediaType(); track cat.catalogId) {
                        <option [value]="cat.catalogId" [selected]="cat.catalogId === newCatalogId()">
                          {{ catalogLabel(cat.catalogId) }}
                        </option>
                      }
                    </select>
                  </div>

                  <!-- Genre / Year -->
                  <div class="space-y-1.5">
                    <label
                      for="customize-genre"
                      class="block text-xs font-medium text-muted-foreground"
                    >
                      {{ newCatalogId() === 'year' ? 'Release Year' : 'Genre (optional)' }}
                    </label>
                    <select
                      id="customize-genre"
                      class="min-h-9 w-full rounded-lg border border-input bg-background px-3 py-1.5 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring disabled:opacity-50"
                      [disabled]="busy() || isAtShelfCap() || genreOptions().length === 0"
                      [value]="newGenre()"
                      (change)="onGenreChange($any($event.target).value)"
                    >
                      @for (opt of genreOptions(); track opt.value) {
                        <option [value]="opt.value" [selected]="opt.value === newGenre()">
                          {{ opt.label }}
                        </option>
                      }
                    </select>
                  </div>

                  <!-- Optional Custom Label -->
                  <div class="space-y-1.5">
                    <label
                      for="customize-label"
                      class="block text-xs font-medium text-muted-foreground"
                    >
                      Custom Label (optional)
                    </label>
                    <input
                      id="customize-label"
                      hlmInput
                      type="text"
                      class="min-h-9 w-full"
                      [attr.maxlength]="maxLabelLength"
                      [disabled]="busy() || isAtShelfCap()"
                      [placeholder]="'Default: ' + newShelfPreviewTitle()"
                      [value]="newLabel()"
                      (input)="onLabelInput($any($event.target).value)"
                      (keydown.enter)="onAddCustomShelf()"
                    />
                  </div>
                </div>

                @if (addError()) {
                  <p class="text-xs text-destructive">{{ addError() }}</p>
                } @else if (isAtShelfCap()) {
                  <p class="text-xs text-muted-foreground">
                    You have reached the maximum of {{ maxShelves }} shelves. Remove a shelf to add another.
                  </p>
                } @else if (isDraftDuplicate()) {
                  <p class="text-xs text-muted-foreground">
                    This catalog shelf is already in your list.
                  </p>
                }

                <div class="flex justify-end">
                  <button
                    hlmBtn
                    type="button"
                    variant="secondary"
                    size="sm"
                    class="min-h-9"
                    [disabled]="busy() || !canAddCustomShelf()"
                    (click)="onAddCustomShelf()"
                  >
                    <ng-icon name="lucidePlus" size="14" />
                    Add Shelf
                  </button>
                </div>
              }
            </section>
          </div>

          <!-- Footer -->
          <div class="flex flex-wrap items-center justify-between gap-2 border-t border-border px-4 py-3 sm:px-5">
            <button
              hlmBtn
              type="button"
              variant="ghost"
              size="sm"
              class="min-h-9 text-muted-foreground hover:text-foreground"
              [disabled]="busy()"
              (click)="onResetDefaults()"
            >
              <ng-icon
                name="lucideRotateCcw"
                size="14"
                [class.animate-spin]="resetting()"
              />
              {{ resetting() ? 'Resetting...' : 'Reset to Defaults' }}
            </button>

            <div class="ml-auto flex items-center gap-2">
              <button
                hlmBtn
                type="button"
                variant="outline"
                size="sm"
                class="min-h-9"
                [disabled]="busy()"
                (click)="close()"
              >
                Cancel
              </button>
              <button
                hlmBtn
                type="button"
                size="sm"
                class="min-h-9"
                [disabled]="!canSave()"
                (click)="onSave()"
              >
                <ng-icon name="lucideCheck" size="14" />
                {{ saving() ? 'Saving...' : 'Save Changes' }}
              </button>
            </div>
          </div>
        </div>
      </div>
    }
  `,
})
export class CatalogCustomizeDialogComponent implements OnDestroy {
  private readonly api = inject(ApiService);
  private readonly toast = inject(ToastService);

  readonly open = input.required<boolean>();
  readonly shelves = input.required<readonly UserCatalogShelf[]>();
  readonly isDefault = input<boolean>(false);

  readonly closed = output<void>();
  readonly preferencesChanged = output<UserCatalogPreferences>();

  protected readonly minShelves = MIN_USER_CATALOG_SHELVES;
  protected readonly maxShelves = MAX_USER_CATALOG_SHELVES;
  protected readonly maxLabelLength = MAX_SHELF_LABEL_LENGTH;

  protected readonly draftShelves = signal<UserCatalogShelf[]>([]);
  protected readonly saving = signal<boolean>(false);
  protected readonly resetting = signal<boolean>(false);
  protected readonly actionError = signal<string | null>(null);

  // Lazy manifest state
  protected readonly manifestCatalogs = signal<DiscoverCatalogDefinition[] | null>(null);
  protected readonly manifestLoading = signal<boolean>(false);
  protected readonly manifestError = signal<string | null>(null);

  // Add custom shelf form state
  protected readonly newMediaType = signal<CatalogMediaType>('movie');
  protected readonly newCatalogId = signal<DiscoverCatalogId>('top');
  protected readonly newGenre = signal<string>('');
  protected readonly newLabel = signal<string>('');
  protected readonly addError = signal<string | null>(null);

  // Desktop native HTML5 drag-and-drop state
  protected readonly draggedIndex = signal<number | null>(null);
  protected readonly dragOverIndex = signal<number | null>(null);

  protected readonly busy = computed(() => this.saving() || this.resetting());

  protected readonly enabledCount = computed(
    () => this.draftShelves().filter((shelf) => shelf.enabled).length,
  );

  protected readonly isAtShelfCap = computed(
    () => this.draftShelves().length >= this.maxShelves,
  );

  protected readonly isDirty = computed(
    () => !areShelvesEqual(this.draftShelves(), this.shelves()),
  );

  protected readonly canSave = computed(
    () =>
      !this.busy() &&
      this.isDirty() &&
      this.draftShelves().length >= this.minShelves &&
      this.draftShelves().length <= this.maxShelves,
  );

  protected readonly availableMediaTypes = computed<CatalogMediaType[]>(() => {
    const catalogs = this.manifestCatalogs() ?? [];
    const types: CatalogMediaType[] = [];
    for (const candidate of ['movie', 'series'] as const) {
      if (catalogs.some((cat) => cat.mediaType === candidate)) {
        types.push(candidate);
      }
    }
    return types;
  });

  protected readonly availableCatalogsForMediaType = computed<DiscoverCatalogDefinition[]>(() => {
    const catalogs = this.manifestCatalogs() ?? [];
    const mediaType = this.newMediaType();
    return catalogs.filter((cat) => cat.mediaType === mediaType);
  });

  protected readonly selectedManifestCatalog = computed<DiscoverCatalogDefinition | null>(() => {
    const catalogs = this.availableCatalogsForMediaType();
    const catalogId = this.newCatalogId();
    return catalogs.find((cat) => cat.catalogId === catalogId) ?? catalogs[0] ?? null;
  });

  protected readonly genreOptions = computed(() => {
    const catalog = this.selectedManifestCatalog();
    if (!catalog) return [];
    return buildManifestGenreOptions(catalog);
  });

  protected readonly newShelfPreviewTitle = computed(() => {
    const genre = this.newGenre().trim() || null;
    return resolveShelfTitle({
      mediaType: this.newMediaType(),
      catalogId: this.newCatalogId(),
      genre,
      label: null,
    });
  });

  protected readonly isDraftDuplicate = computed(() => {
    const catalog = this.selectedManifestCatalog();
    if (!catalog) return false;
    const genre = this.newGenre().trim() || null;
    return hasDuplicateShelf(this.draftShelves(), {
      mediaType: this.newMediaType(),
      catalogId: this.newCatalogId(),
      genre,
    });
  });

  protected readonly canAddCustomShelf = computed(() => {
    const catalog = this.selectedManifestCatalog();
    if (!catalog || this.isAtShelfCap() || this.isDraftDuplicate()) {
      return false;
    }
    if (catalog.catalogId === 'year' && this.newGenre().trim().length === 0) {
      return false;
    }
    return true;
  });

  private manifestSeq = 0;
  private destroyed = false;

  constructor() {
    effect(() => {
      const isOpen = this.open();
      if (isOpen) {
        const currentShelves = untracked(() => this.shelves());
        this.draftShelves.set(cloneCatalogShelves(currentShelves));
        this.actionError.set(null);
        this.addError.set(null);
        this.newLabel.set('');
        this.draggedIndex.set(null);
        this.dragOverIndex.set(null);

        const hasCatalogs = untracked(() => this.manifestCatalogs() !== null);
        const isLoading = untracked(() => this.manifestLoading());
        if (!hasCatalogs && !isLoading) {
          void this.loadManifest(false);
        }
      } else {
        this.draggedIndex.set(null);
        this.dragOverIndex.set(null);
      }
    });
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    this.manifestSeq += 1;
  }

  protected onEscapeKey(): void {
    if (!this.open() || this.busy()) return;
    this.close();
  }

  protected close(): void {
    if (this.busy()) return;
    this.actionError.set(null);
    this.addError.set(null);
    this.draggedIndex.set(null);
    this.dragOverIndex.set(null);
    this.closed.emit();
  }

  protected shelfTitle(shelf: UserCatalogShelf): string {
    return resolveShelfTitle(shelf);
  }

  protected shelfSubtitle(shelf: UserCatalogShelf): string {
    const catalogName = formatDiscoverCatalogLabel(shelf.catalogId);
    if (shelf.catalogId === 'year') {
      const genre = shelf.genre?.trim();
      if (!genre || genre.toLowerCase() === 'current') {
        return `${catalogName} · Current Year`;
      }
      return `${catalogName} · ${genre}`;
    }
    const genre = shelf.genre?.trim();
    return genre ? `${catalogName} · ${genre}` : `${catalogName} · All Genres`;
  }

  protected isDefaultShelf(id: string): boolean {
    return isDefaultShelfId(id);
  }

  protected catalogLabel(catalogId: DiscoverCatalogId): string {
    return formatDiscoverCatalogLabel(catalogId);
  }

  protected onToggleShelf(id: string, enabled: boolean): void {
    this.actionError.set(null);
    this.draftShelves.update((shelves) => toggleShelfEnabled(shelves, id, enabled));
  }

  protected moveShelf(fromIndex: number, toIndex: number): void {
    this.actionError.set(null);
    this.draftShelves.update((shelves) => reorderShelf(shelves, fromIndex, toIndex));
  }

  protected onRemoveShelf(id: string): void {
    this.actionError.set(null);
    this.addError.set(null);
    this.draftShelves.update((shelves) => removeShelf(shelves, id, this.minShelves));
  }

  protected onDragStart(event: DragEvent, index: number): void {
    if (this.busy() || this.draftShelves().length <= 1) {
      event.preventDefault();
      return;
    }

    const target = event.target as HTMLElement | null;
    if (target?.closest(INTERACTIVE_DRAG_SELECTOR)) {
      event.preventDefault();
      return;
    }

    this.draggedIndex.set(index);
    this.dragOverIndex.set(index);
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', String(index));
    }
  }

  protected onDragOver(event: DragEvent, index: number): void {
    if (this.draggedIndex() === null || this.busy()) return;
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'move';
    }
    if (this.dragOverIndex() !== index) {
      this.dragOverIndex.set(index);
    }
  }

  protected onDragLeave(event: DragEvent, index: number): void {
    const currentTarget = event.currentTarget as HTMLElement | null;
    const relatedTarget = event.relatedTarget as Node | null;
    if (currentTarget && relatedTarget && currentTarget.contains(relatedTarget)) {
      return;
    }
    if (this.dragOverIndex() === index) {
      this.dragOverIndex.set(null);
    }
  }

  protected onDrop(event: DragEvent, targetIndex: number): void {
    event.preventDefault();
    const fromIndex = this.draggedIndex();
    this.draggedIndex.set(null);
    this.dragOverIndex.set(null);

    if (fromIndex === null || fromIndex === targetIndex || this.busy()) {
      return;
    }
    this.moveShelf(fromIndex, targetIndex);
  }

  protected onDragEnd(): void {
    this.draggedIndex.set(null);
    this.dragOverIndex.set(null);
  }

  protected onMediaTypeChange(raw: string): void {
    const mediaType: CatalogMediaType = raw === 'series' ? 'series' : 'movie';
    this.newMediaType.set(mediaType);
    this.addError.set(null);
    this.syncSelectionWithManifest();
  }

  protected onCatalogIdChange(raw: string): void {
    const catalogId: DiscoverCatalogId =
      raw === 'imdbRating' || raw === 'year' ? raw : 'top';
    this.newCatalogId.set(catalogId);
    this.addError.set(null);
    this.resetGenreForCatalog(catalogId);
  }

  protected onGenreChange(value: string): void {
    this.newGenre.set(value);
    this.addError.set(null);
  }

  protected onLabelInput(value: string): void {
    this.newLabel.set(value);
    this.addError.set(null);
  }

  protected onAddCustomShelf(): void {
    if (this.busy() || !this.selectedManifestCatalog()) return;

    const result = addCustomShelf(
      this.draftShelves(),
      {
        mediaType: this.newMediaType(),
        catalogId: this.newCatalogId(),
        genre: this.newGenre().trim() || null,
        label: this.newLabel(),
        enabled: true,
      },
      this.maxShelves,
    );

    if (!result.ok) {
      this.addError.set(result.error);
      return;
    }

    this.draftShelves.set(result.shelves);
    this.newLabel.set('');
    this.addError.set(null);
    this.actionError.set(null);
  }

  protected async loadManifest(force: boolean): Promise<void> {
    if (!force && this.manifestCatalogs() !== null) return;
    const seq = ++this.manifestSeq;
    this.manifestLoading.set(true);
    this.manifestError.set(null);

    try {
      const res = await this.api.get<DiscoverManifestResponse>('/api/catalog/discover/manifest');
      if (this.destroyed || seq !== this.manifestSeq) return;
      this.manifestCatalogs.set(res.catalogs ?? []);
      this.manifestError.set(null);
      this.syncSelectionWithManifest();
    } catch {
      if (this.destroyed || seq !== this.manifestSeq) return;
      this.manifestCatalogs.set(null);
      this.manifestError.set(
        'Cinemeta catalog options are temporarily unavailable. You can still toggle, reorder, remove, or reset your existing shelves.',
      );
    } finally {
      if (!this.destroyed && seq === this.manifestSeq) {
        this.manifestLoading.set(false);
      }
    }
  }

  protected async onSave(): Promise<void> {
    if (!this.canSave()) return;
    this.saving.set(true);
    this.actionError.set(null);

    try {
      const payload = buildCatalogPreferencesPayload(this.draftShelves());
      const res = await this.api.put<CatalogPreferencesResponse>(
        '/api/catalog/preferences',
        payload,
      );
      if (this.destroyed) return;
      this.toast.success('Catalog preferences saved');
      this.preferencesChanged.emit(res.preferences);
      this.closed.emit();
    } catch (err) {
      if (this.destroyed) return;
      this.actionError.set(
        err instanceof ApiError
          ? err.message
          : 'Failed to save catalog preferences. Please try again.',
      );
    } finally {
      if (!this.destroyed) {
        this.saving.set(false);
      }
    }
  }

  protected async onResetDefaults(): Promise<void> {
    if (this.busy()) return;
    this.resetting.set(true);
    this.actionError.set(null);

    try {
      const res = await this.api.delete<CatalogPreferencesResponse>('/api/catalog/preferences');
      if (this.destroyed) return;
      this.draftShelves.set(cloneCatalogShelves(res.preferences.shelves));
      this.toast.success('Catalog shelves reset to defaults');
      this.preferencesChanged.emit(res.preferences);
      this.closed.emit();
    } catch (err) {
      if (this.destroyed) return;
      this.actionError.set(
        err instanceof ApiError
          ? err.message
          : 'Failed to reset catalog preferences. Please try again.',
      );
    } finally {
      if (!this.destroyed) {
        this.resetting.set(false);
      }
    }
  }

  private syncSelectionWithManifest(): void {
    const mediaTypes = this.availableMediaTypes();
    if (mediaTypes.length === 0) return;

    let activeMediaType = this.newMediaType();
    if (!mediaTypes.includes(activeMediaType)) {
      activeMediaType = mediaTypes[0]!;
      this.newMediaType.set(activeMediaType);
    }

    const catalogs = (this.manifestCatalogs() ?? []).filter(
      (cat) => cat.mediaType === activeMediaType,
    );
    if (catalogs.length === 0) return;

    let activeCatalogId = this.newCatalogId();
    if (!catalogs.some((cat) => cat.catalogId === activeCatalogId)) {
      activeCatalogId = catalogs[0]!.catalogId;
      this.newCatalogId.set(activeCatalogId);
    }

    this.resetGenreForCatalog(activeCatalogId);
  }

  private resetGenreForCatalog(catalogId: DiscoverCatalogId): void {
    if (catalogId === 'year') {
      this.newGenre.set('current');
      return;
    }
    this.newGenre.set('');
  }
}
