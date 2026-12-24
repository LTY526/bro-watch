import { ChangeDetectionStrategy, Component, OnInit, computed, inject, signal } from '@angular/core';
import { NgIcon, provideIcons } from '@ng-icons/core';
import {
  lucideAlertCircle,
  lucideCheckCircle2,
  lucideCoins,
  lucideEyeOff,
  lucideFolder,
  lucideFolderPlus,
  lucideGlobe,
  lucideHardDrive,
  lucideInfo,
  lucidePlus,
  lucideRefreshCw,
  lucideRotateCcw,
  lucideServer,
  lucideTag,
  lucideTrash2,
  lucideX,
} from '@ng-icons/lucide';
import { HlmAlert, HlmAlertDescription, HlmAlertTitle } from '@spartan-ng/helm/alert';
import { HlmBadge } from '@spartan-ng/helm/badge';
import { HlmButton } from '@spartan-ng/helm/button';
import { HlmCard } from '@spartan-ng/helm/card';
import { HlmInput } from '@spartan-ng/helm/input';
import { HlmSwitch } from '@spartan-ng/helm/switch';
import { HlmTabs, HlmTabsContent, HlmTabsList, HlmTabsTrigger } from '@spartan-ng/helm/tabs';
import { ApiError, ApiService } from '../../core/api.service';
import {
  COMMON_IANA_TIMEZONES,
  MAX_DAILY_CREDITS,
  MIN_DAILY_CREDITS,
  detectBrowserTimeZone,
  isValidIanaTimeZone,
} from '../../core/credits.utils';
import { DownloadsStoreService } from '../../core/downloads-store.service';
import type {
  JellyfinLibrariesResponse,
  JellyfinLibraryDTO,
  JellyfinTestResult,
  ManifestTestResult,
  MediaRootInfo,
  MediaRootsResponse,
  OutboxJobDTO,
  OutboxListResponse,
  OutboxRetryResponse,
  PublicSettings,
  SettingsResponse,
} from '../../core/models';
import {
  type LibraryRootDraft,
  type SpeedLimitUnit,
  buildCreditsSettingsUpdatePayload,
  buildDownloaderUpdatePayload,
  buildJellyfinUpdatePayload,
  buildStorageUpdatePayload,
  buildStreamAddonUpdatePayload,
  buildTestJellyfinPayload,
  buildTestManifestPayload,
  formatSpeedLimitSetting,
  normalizeExcludedLibraryIds,
  normalizeExcludedTags,
  parseExcludedTagInput,
  parseSpeedLimit,
  slugifyRootId,
  speedLimitToKbps,
} from '../../core/settings-payload';
import { ToastService } from '../../core/toast.service';

type OutboxFilter = 'active' | 'dead' | 'all';

const SPEED_LIMIT_PATTERN = /^(0|[1-9]\d*[KMG]?)$/i;

@Component({
  selector: 'app-settings',
  standalone: true,
  imports: [
    HlmAlert,
    HlmAlertTitle,
    HlmAlertDescription,
    HlmBadge,
    HlmButton,
    HlmCard,
    HlmInput,
    HlmSwitch,
    HlmTabs,
    HlmTabsList,
    HlmTabsTrigger,
    HlmTabsContent,
    NgIcon,
  ],
  viewProviders: [
    provideIcons({
      lucideCheckCircle2,
      lucideAlertCircle,
      lucideCoins,
      lucideGlobe,
      lucideInfo,
      lucidePlus,
      lucideTrash2,
      lucideRefreshCw,
      lucideRotateCcw,
      lucideHardDrive,
      lucideFolder,
      lucideFolderPlus,
      lucideServer,
      lucideEyeOff,
      lucideTag,
      lucideX,
    }),
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="space-y-5">
      <div class="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 class="text-xl font-bold tracking-tight">Settings</h1>
          <p class="mt-0.5 text-sm text-muted-foreground">
            Configure stream addon access, library storage mounts, media server refresh, downloader options, request credits, and background jobs.
          </p>
        </div>
        <button
          hlmBtn
          type="button"
          variant="outline"
          size="sm"
          [disabled]="loading()"
          (click)="loadAll()"
        >
          <ng-icon name="lucideRefreshCw" size="14" [class.animate-spin]="loading()" />
          Reload
        </button>
      </div>

      @if (loadError()) {
        <div hlmAlert variant="destructive">
          <ng-icon name="lucideAlertCircle" size="16" />
          <h2 hlmAlertTitle>Failed to load settings</h2>
          <p hlmAlertDescription>{{ loadError() }}</p>
        </div>
      }

      @if (loading() && !settings()) {
        <section hlmCard class="p-8 text-center text-sm text-muted-foreground">
          Loading configuration…
        </section>
      } @else if (settings(); as s) {
        <hlm-tabs tab="addon" class="space-y-4">
          <div class="overflow-x-auto no-scrollbar pb-1">
            <hlm-tabs-list class="h-10 gap-1 p-1">
              <button type="button" hlmTabsTrigger="addon" class="px-3 text-xs sm:text-sm">
                Stream Addon
              </button>
              <button type="button" hlmTabsTrigger="storage" class="px-3 text-xs sm:text-sm">
                Storage &amp; Naming
              </button>
              <button type="button" hlmTabsTrigger="jellyfin" class="px-3 text-xs sm:text-sm">
                Jellyfin
              </button>
              <button type="button" hlmTabsTrigger="downloader" class="px-3 text-xs sm:text-sm">
                Downloader
              </button>
              <button type="button" hlmTabsTrigger="credits" class="px-3 text-xs sm:text-sm">
                Request Credits
              </button>
              <button type="button" hlmTabsTrigger="outbox" class="px-3 text-xs sm:text-sm">
                Background Jobs
                @if (deadJobCount() > 0) {
                  <span class="ml-1 rounded-full bg-destructive/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-destructive">
                    {{ deadJobCount() }}
                  </span>
                }
              </button>
            </hlm-tabs-list>
          </div>

          <!-- TAB 1: Stream Addon (Manifest) -->
          <section hlmTabsContent="addon" hlmCard class="gap-5 p-5">
            <div class="space-y-1">
              <div class="flex flex-wrap items-center gap-2">
                <h2 class="text-base font-semibold">Stream Addon (Manifest)</h2>
                @if (s.hasAIOStreamsUrl) {
                  <span
                    hlmBadge
                    variant="secondary"
                    class="bg-emerald-500/15 font-mono text-[10px] text-emerald-600 dark:text-emerald-400"
                  >
                    CONFIGURED (WRITE-ONLY)
                  </span>
                } @else {
                  <span hlmBadge variant="secondary" class="font-mono text-[10px]">
                    NOT CONFIGURED
                  </span>
                }
              </div>
              @if (s.hasAIOStreamsUrl) {
                <p class="text-xs text-muted-foreground">
                  Configured:
                  <code class="rounded bg-muted px-1.5 py-0.5 font-mono text-foreground">
                    {{ s.aiostreamsHostHint || 'hidden host' }}
                  </code>
                  — stored manifest URL is write-only and never returned to the browser.
                </p>
              } @else {
                <p class="text-xs text-muted-foreground">
                  Enter an HTTP(S) stream addon manifest URL.
                </p>
              }
            </div>

            <div class="space-y-2">
              <label for="manifest-url-input" class="block text-xs font-medium text-foreground">
                {{ s.hasAIOStreamsUrl ? 'Replace Manifest URL (leave blank to keep stored secret)' : 'Manifest URL' }}
              </label>
              <input
                hlmInput
                id="manifest-url-input"
                type="password"
                autocomplete="off"
                class="w-full font-mono text-xs"
                [placeholder]="
                  s.hasAIOStreamsUrl
                    ? 'Leave blank to keep existing manifest URL'
                    : 'https://addon.example.com/manifest.json'
                "
                [disabled]="clearManifestUrl()"
                [value]="manifestUrlInput()"
                (input)="onManifestUrlInput($event)"
              />

              @if (s.hasAIOStreamsUrl) {
                <label class="inline-flex cursor-pointer items-center gap-2 pt-1 text-xs text-muted-foreground">
                  <input
                    type="checkbox"
                    class="h-4 w-4 rounded border-border accent-cyan-500"
                    [checked]="clearManifestUrl()"
                    (change)="onClearManifestToggle($event)"
                  />
                  <span>Clear stored manifest URL on save</span>
                </label>
              }
            </div>

            <div class="flex items-center justify-between gap-4 rounded-xl border border-border bg-muted/30 px-4 py-3">
              <div>
                <div class="text-sm font-medium">Cached-Only Filter Default</div>
                <p class="text-xs text-muted-foreground">
                  Default the stream source picker to show immediately available cached streams first.
                </p>
              </div>
              <hlm-switch
                aria-label="Toggle default cached-only filter"
                [checked]="cachedOnlyDefault()"
                (checkedChange)="cachedOnlyDefault.set($event)"
              />
            </div>

            @if (manifestTestResult(); as result) {
              @if (result.ok) {
                <div hlmAlert class="border-emerald-500/40 bg-emerald-500/10">
                  <ng-icon name="lucideCheckCircle2" size="16" class="text-emerald-500" />
                  <h3 hlmAlertTitle>Manifest verified</h3>
                  <p hlmAlertDescription class="text-xs">
                    {{ result.addonName || 'Stream Addon' }}
                    @if (result.version) {
                      <span>v{{ result.version }}</span>
                    }
                    @if (result.hostHint) {
                      <span> · {{ result.hostHint }}</span>
                    }
                    @if (result.resources?.length) {
                      <span> · Resources: {{ result.resources!.join(', ') }}</span>
                    }
                  </p>
                </div>
              } @else {
                <div hlmAlert variant="destructive">
                  <ng-icon name="lucideAlertCircle" size="16" />
                  <h3 hlmAlertTitle>Manifest test failed</h3>
                  <p hlmAlertDescription class="text-xs">
                    {{ result.error || 'Unable to verify manifest.' }}
                  </p>
                </div>
              }
            }

            <div class="flex flex-wrap items-center gap-2 pt-1">
              <button
                hlmBtn
                type="button"
                [disabled]="savingAddon()"
                (click)="saveAddonSettings()"
              >
                {{ savingAddon() ? 'Saving…' : 'Save Stream Addon' }}
              </button>
              <button
                hlmBtn
                type="button"
                variant="outline"
                [disabled]="testingManifest() || (!manifestUrlInput().trim() && !s.hasAIOStreamsUrl)"
                (click)="testManifest()"
              >
                {{ testingManifest() ? 'Testing…' : 'Test Manifest' }}
              </button>
              <span class="text-[11px] text-muted-foreground">
                Tests your unsaved input (or the stored secret if blank) without saving.
              </span>
            </div>
          </section>

          <!-- TAB 2: Storage & Naming -->
          <section hlmTabsContent="storage" hlmCard class="gap-5 p-5">
            <div class="flex items-center justify-between gap-4 rounded-xl border border-border bg-muted/30 px-4 py-3">
              <div>
                <div class="text-sm font-semibold">Global Jellyfin Naming</div>
                <p class="text-xs text-muted-foreground">
                  Format downloads as
                  <code class="font-mono text-foreground">Title (Year)/Title (Year).ext</code>
                  and
                  <code class="font-mono text-foreground">Show (Year)/Season XX/Show - SXXEXX.ext</code>
                  (overridable per download).
                </p>
              </div>
              <hlm-switch
                aria-label="Toggle global Jellyfin naming"
                [checked]="jellyfinNamingEnabled()"
                (checkedChange)="jellyfinNamingEnabled.set($event)"
              />
            </div>

            <!-- Detected Container Mount Hints -->
            <div class="space-y-2">
              <div class="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                <ng-icon name="lucideHardDrive" size="14" />
                Detected Container Mounts
              </div>
              @if (detectedRoots().length === 0) {
                <p class="text-xs text-muted-foreground">
                  No media mount paths reported by the server. Configure <code class="font-mono">MEDIA_ROOTS</code> in your container environment.
                </p>
              } @else {
                <div class="grid gap-2 sm:grid-cols-2">
                  @for (root of detectedRoots(); track root.path) {
                    <div class="flex items-center justify-between gap-2 rounded-xl border border-border bg-muted/25 px-3 py-2">
                      <div class="min-w-0">
                        <div class="truncate font-mono text-xs font-medium text-foreground">{{ root.path }}</div>
                        <div class="mt-0.5 flex items-center gap-1.5">
                          <span
                            hlmBadge
                            variant="secondary"
                            class="font-mono text-[10px]"
                            [class]="
                              root.exists && root.writable
                                ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                                : 'bg-amber-500/15 text-amber-600 dark:text-amber-400'
                            "
                          >
                            {{ root.exists && root.writable ? 'WRITABLE' : root.exists ? 'READ-ONLY' : 'MISSING' }}
                          </span>
                        </div>
                      </div>
                      <button
                        hlmBtn
                        type="button"
                        variant="outline"
                        size="xs"
                        [disabled]="hasRootPath(root.path)"
                        (click)="addDetectedRoot(root)"
                      >
                        <ng-icon name="lucideFolderPlus" size="13" />
                        {{ hasRootPath(root.path) ? 'Added' : 'Use' }}
                      </button>
                    </div>
                  }
                </div>
              }
            </div>

            <!-- Multi-Mount Library Roots Editor -->
            <div class="space-y-3">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 class="text-sm font-semibold">Library Root Presets</h2>
                  <p class="text-xs text-muted-foreground">
                    Map each container mount path to its optional Jellyfin path prefix for targeted library refreshes.
                  </p>
                </div>
                <button hlmBtn type="button" variant="outline" size="sm" (click)="addEmptyRoot()">
                  <ng-icon name="lucidePlus" size="14" />
                  Add Library Root
                </button>
              </div>

              @if (storageError()) {
                <div hlmAlert variant="destructive">
                  <ng-icon name="lucideAlertCircle" size="16" />
                  <p hlmAlertDescription class="text-xs">{{ storageError() }}</p>
                </div>
              }

              @if (libraryRoots().length === 0) {
                <div class="rounded-xl border border-dashed border-border bg-muted/20 px-4 py-6 text-center text-xs text-muted-foreground">
                  No library root presets configured yet. Click <strong>Use</strong> on a detected mount or <strong>Add Library Root</strong>.
                </div>
              } @else {
                <div class="space-y-3">
                  @for (row of libraryRoots(); track $index; let i = $index) {
                    <div class="space-y-3 rounded-xl border border-border bg-muted/20 p-3.5">
                      <div class="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                        <div class="space-y-1">
                          <label [for]="'root-label-' + i" class="block text-[11px] font-medium text-muted-foreground">
                            Label
                          </label>
                          <input
                            hlmInput
                            [id]="'root-label-' + i"
                            type="text"
                            placeholder="Movies"
                            class="w-full text-xs"
                            [value]="row.label"
                            (input)="updateRootField(i, 'label', asInputValue($event))"
                          />
                        </div>
                        <div class="space-y-1">
                          <label [for]="'root-id-' + i" class="block text-[11px] font-medium text-muted-foreground">
                            ID (unique)
                          </label>
                          <input
                            hlmInput
                            [id]="'root-id-' + i"
                            type="text"
                            placeholder="movies"
                            class="w-full font-mono text-xs"
                            [value]="row.id"
                            (input)="updateRootField(i, 'id', asInputValue($event))"
                          />
                        </div>
                        <div class="space-y-1">
                          <label [for]="'root-container-' + i" class="block text-[11px] font-medium text-muted-foreground">
                            Container Path
                          </label>
                          <input
                            hlmInput
                            [id]="'root-container-' + i"
                            type="text"
                            placeholder="/media/movies"
                            class="w-full font-mono text-xs"
                            [value]="row.containerPath"
                            (input)="updateRootField(i, 'containerPath', asInputValue($event))"
                          />
                        </div>
                        <div class="space-y-1">
                          <label [for]="'root-jellyfin-' + i" class="block text-[11px] font-medium text-muted-foreground">
                            Jellyfin Path (optional)
                          </label>
                          <input
                            hlmInput
                            [id]="'root-jellyfin-' + i"
                            type="text"
                            placeholder="/data/movies"
                            class="w-full font-mono text-xs"
                            [value]="row.jellyfinPath"
                            (input)="updateRootField(i, 'jellyfinPath', asInputValue($event))"
                          />
                        </div>
                      </div>
                      <div class="flex justify-end">
                        <button
                          hlmBtn
                          type="button"
                          variant="ghost"
                          size="xs"
                          class="text-destructive hover:text-destructive"
                          (click)="removeRoot(i)"
                        >
                          <ng-icon name="lucideTrash2" size="13" />
                          Remove
                        </button>
                      </div>
                    </div>
                  }
                </div>
              }
            </div>

            <div class="pt-1">
              <button
                hlmBtn
                type="button"
                [disabled]="savingStorage()"
                (click)="saveStorageSettings()"
              >
                {{ savingStorage() ? 'Saving…' : 'Save Storage & Naming' }}
              </button>
            </div>
          </section>

          <!-- TAB 3: Jellyfin -->
          <section hlmTabsContent="jellyfin" hlmCard class="gap-5 p-5">
            <div class="flex items-center justify-between gap-4 rounded-xl border border-border bg-muted/30 px-4 py-3">
              <div>
                <div class="text-sm font-semibold">Auto Library Refresh</div>
                <p class="text-xs text-muted-foreground">
                  Coalesce completed downloads into targeted Jellyfin library scans via background jobs.
                </p>
              </div>
              <hlm-switch
                aria-label="Toggle Jellyfin auto library refresh"
                [checked]="jellyfinEnabled()"
                (checkedChange)="jellyfinEnabled.set($event)"
              />
            </div>

            <div class="space-y-1.5">
              <label for="jellyfin-url" class="block text-xs font-medium text-foreground">
                Jellyfin Server URL
              </label>
              <input
                hlmInput
                id="jellyfin-url"
                type="url"
                placeholder="http://192.168.1.10:8096"
                class="w-full font-mono text-xs"
                [value]="jellyfinUrl()"
                (input)="jellyfinUrl.set(asInputValue($event)); jellyfinTestResult.set(null); librariesError.set(null)"
              />
            </div>

            <div class="space-y-2">
              <div class="flex flex-wrap items-center gap-2">
                <label for="jellyfin-api-key" class="text-xs font-medium text-foreground">
                  Jellyfin API Key
                </label>
                @if (s.hasJellyfinApiKey) {
                  <span
                    hlmBadge
                    variant="secondary"
                    class="bg-emerald-500/15 font-mono text-[10px] text-emerald-600 dark:text-emerald-400"
                  >
                    CONFIGURED (WRITE-ONLY)
                  </span>
                } @else {
                  <span hlmBadge variant="secondary" class="font-mono text-[10px]">
                    NOT SET
                  </span>
                }
              </div>
              <input
                hlmInput
                id="jellyfin-api-key"
                type="password"
                autocomplete="off"
                class="w-full font-mono text-xs"
                [placeholder]="
                  s.hasJellyfinApiKey
                    ? 'Leave blank to keep stored API key'
                    : 'Paste Jellyfin API key'
                "
                [disabled]="clearJellyfinKey()"
                [value]="jellyfinApiKeyInput()"
                (input)="onJellyfinKeyInput($event)"
              />

              @if (s.hasJellyfinApiKey) {
                <label class="inline-flex cursor-pointer items-center gap-2 pt-1 text-xs text-muted-foreground">
                  <input
                    type="checkbox"
                    class="h-4 w-4 rounded border-border accent-cyan-500"
                    [checked]="clearJellyfinKey()"
                    (change)="onClearJellyfinKeyToggle($event)"
                  />
                  <span>Clear stored Jellyfin API key on save</span>
                </label>
              }
            </div>

            <div class="flex items-start gap-2.5 rounded-xl border border-border bg-muted/30 px-3.5 py-3 text-xs text-muted-foreground">
              <ng-icon name="lucideInfo" size="15" class="mt-0.5 shrink-0 text-muted-foreground" />
              <div class="space-y-0.5">
                <div class="font-medium text-foreground">Tip: Auto library refresh path mapping</div>
                <p>
                  This is an informational note (not an error): if your Jellyfin container mounts media at a different path than <code class="font-mono text-foreground">bro-watch</code>, set each Library Root's optional <strong>Jellyfin Path</strong> under <em>Storage &amp; Naming</em> so automatic library refresh notifications target the exact path Jellyfin sees.
                </p>
              </div>
            </div>

            <!-- Availability Visibility (Hide Existing Media) -->
            <div class="space-y-4 rounded-xl border border-border bg-muted/20 p-4">
              <div class="space-y-1">
                <div class="flex items-center gap-2">
                  <ng-icon name="lucideEyeOff" size="15" class="text-muted-foreground" />
                  <h3 class="text-sm font-semibold">Availability Visibility (Hide Existing Media)</h3>
                </div>
                <p class="text-xs text-muted-foreground">
                  Exclude specific Jellyfin libraries or item tags from <code class="font-mono text-foreground">In Jellyfin</code> badges and normal-user duplicate skipping. Hidden titles can still be requested normally.
                </p>
              </div>

              <!-- Hidden Jellyfin Libraries -->
              <div class="space-y-2.5">
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div class="text-xs font-semibold text-foreground">Hidden Jellyfin Libraries</div>
                    <p class="text-[11px] text-muted-foreground">
                      Check any library to hide its movies and shows from availability checks.
                    </p>
                  </div>
                  <button
                    hlmBtn
                    type="button"
                    variant="outline"
                    size="sm"
                    [disabled]="loadingLibraries()"
                    (click)="loadJellyfinLibraries()"
                  >
                    <ng-icon
                      name="lucideRefreshCw"
                      size="13"
                      [class.animate-spin]="loadingLibraries()"
                    />
                    {{ loadingLibraries() ? 'Loading…' : 'Load Libraries' }}
                  </button>
                </div>

                @if (librariesError()) {
                  <div hlmAlert variant="destructive">
                    <ng-icon name="lucideAlertCircle" size="15" />
                    <p hlmAlertDescription class="text-xs">{{ librariesError() }}</p>
                  </div>
                }

                @if (librariesLoaded()) {
                  @if (jellyfinLibraries().length === 0) {
                    <div class="rounded-lg border border-dashed border-border bg-background/50 px-3 py-3 text-xs text-muted-foreground">
                      No Jellyfin libraries were returned by the server.
                    </div>
                  } @else {
                    <div class="grid gap-2 sm:grid-cols-2">
                      @for (lib of jellyfinLibraries(); track lib.id) {
                        <label
                          class="flex cursor-pointer items-start gap-2.5 rounded-lg border border-border bg-background/60 px-3 py-2.5 transition-colors hover:bg-muted/40"
                        >
                          <input
                            type="checkbox"
                            class="mt-0.5 h-4 w-4 rounded border-border accent-cyan-500"
                            [checked]="isLibraryExcluded(lib.id)"
                            (change)="toggleExcludedLibrary(lib.id, $event)"
                          />
                          <div class="min-w-0 flex-1 space-y-0.5">
                            <div class="flex flex-wrap items-center gap-1.5">
                              <ng-icon name="lucideFolder" size="13" class="shrink-0 text-muted-foreground" />
                              <span class="truncate text-xs font-medium text-foreground">{{ lib.name }}</span>
                              @if (lib.collectionType) {
                                <span hlmBadge variant="secondary" class="font-mono text-[10px]">
                                  {{ lib.collectionType }}
                                </span>
                              }
                            </div>
                            @if (lib.locations.length > 0) {
                              <div class="truncate font-mono text-[11px] text-muted-foreground">
                                {{ lib.locations.join(', ') }}
                              </div>
                            }
                            <div class="truncate font-mono text-[10px] text-muted-foreground/80">
                              ID: {{ lib.id }}
                            </div>
                          </div>
                        </label>
                      }
                    </div>
                  }
                }

                @if (unmatchedExcludedLibraryIds().length > 0) {
                  <div class="space-y-1.5">
                    <div class="text-[11px] font-medium text-muted-foreground">
                      {{
                        librariesLoaded()
                          ? 'Saved excluded library IDs not present on server:'
                          : 'Saved excluded library IDs (click Load Libraries to view names):'
                      }}
                    </div>
                    <div class="flex flex-wrap gap-1.5">
                      @for (libId of unmatchedExcludedLibraryIds(); track libId) {
                        <span
                          hlmBadge
                          variant="secondary"
                          class="inline-flex items-center gap-1.5 py-1 pl-2.5 pr-1.5 font-mono text-[11px]"
                        >
                          <span>{{ libId }}</span>
                          <button
                            type="button"
                            class="rounded-sm p-0.5 text-muted-foreground transition-colors hover:bg-destructive/15 hover:text-destructive"
                            [attr.aria-label]="'Remove excluded library ID ' + libId"
                            (click)="removeExcludedLibraryId(libId)"
                          >
                            <ng-icon name="lucideX" size="12" />
                          </button>
                        </span>
                      }
                    </div>
                  </div>
                }
              </div>

              <!-- Hidden Jellyfin Tags -->
              <div class="space-y-2.5 border-t border-border/60 pt-3.5">
                <div>
                  <label for="jellyfin-excluded-tag-input" class="block text-xs font-semibold text-foreground">
                    Hidden Jellyfin Tags
                  </label>
                  <p class="text-[11px] text-muted-foreground">
                    Movies, shows, or episodes matching any tag below (case-insensitive) are hidden from availability checks.
                  </p>
                </div>

                <div class="flex flex-wrap items-center gap-2">
                  <input
                    hlmInput
                    id="jellyfin-excluded-tag-input"
                    type="text"
                    autocomplete="off"
                    placeholder="e.g. private, hidden"
                    class="min-w-[200px] flex-1 font-mono text-xs"
                    [value]="excludedTagInput()"
                    (input)="onExcludedTagInput($event)"
                    (keydown)="onExcludedTagKeydown($event)"
                  />
                  <button
                    hlmBtn
                    type="button"
                    variant="outline"
                    size="sm"
                    [disabled]="excludedTagInput().trim().length === 0"
                    (click)="addExcludedTagsFromInput()"
                  >
                    <ng-icon name="lucidePlus" size="13" />
                    Add
                  </button>
                </div>

                @if (jellyfinExcludedTags().length === 0) {
                  <p class="text-[11px] text-muted-foreground">
                    No hidden tags configured. Press Enter or comma to add tags.
                  </p>
                } @else {
                  <div class="flex flex-wrap gap-1.5">
                    @for (tag of jellyfinExcludedTags(); track tag) {
                      <span
                        hlmBadge
                        variant="secondary"
                        class="inline-flex items-center gap-1.5 py-1 pl-2.5 pr-1.5 font-mono text-[11px]"
                      >
                        <ng-icon name="lucideTag" size="11" class="text-muted-foreground" />
                        <span>{{ tag }}</span>
                        <button
                          type="button"
                          class="rounded-sm p-0.5 text-muted-foreground transition-colors hover:bg-destructive/15 hover:text-destructive"
                          [attr.aria-label]="'Remove hidden tag ' + tag"
                          (click)="removeExcludedTag(tag)"
                        >
                          <ng-icon name="lucideX" size="12" />
                        </button>
                      </span>
                    }
                  </div>
                }
              </div>
            </div>

            @if (jellyfinTestResult(); as result) {
              @if (result.ok) {
                <div hlmAlert class="border-emerald-500/40 bg-emerald-500/10">
                  <ng-icon name="lucideServer" size="16" class="text-emerald-500" />
                  <h3 hlmAlertTitle>Connected to Jellyfin</h3>
                  <p hlmAlertDescription class="text-xs">
                    {{ result.serverName || 'Jellyfin Server' }}
                    @if (result.version) {
                      <span> · Version {{ result.version }}</span>
                    }
                  </p>
                </div>
              } @else {
                <div hlmAlert variant="destructive">
                  <ng-icon name="lucideAlertCircle" size="16" />
                  <h3 hlmAlertTitle>Jellyfin connection failed</h3>
                  <p hlmAlertDescription class="text-xs">
                    {{ result.error || 'Could not reach Jellyfin server.' }}
                  </p>
                </div>
              }
            }

            <div class="flex flex-wrap items-center gap-2 pt-1">
              <button
                hlmBtn
                type="button"
                [disabled]="savingJellyfin()"
                (click)="saveJellyfinSettings()"
              >
                {{ savingJellyfin() ? 'Saving…' : 'Save Jellyfin Settings' }}
              </button>
              <button
                hlmBtn
                type="button"
                variant="outline"
                [disabled]="testingJellyfin()"
                (click)="testJellyfin()"
              >
                {{ testingJellyfin() ? 'Testing…' : 'Test Connection' }}
              </button>
              <span class="text-[11px] text-muted-foreground">
                Tests your unsaved URL/key or stored credentials without saving.
              </span>
            </div>
          </section>

          <!-- TAB 4: Downloader -->
          <section hlmTabsContent="downloader" hlmCard class="gap-5 p-5">
            <div>
              <h2 class="text-base font-semibold">Downloader Engine</h2>
              <p class="text-xs text-muted-foreground">
                Tune concurrent transfer limits, per-file connection splitting, and bandwidth throttling.
              </p>
            </div>

            @if (downloaderError()) {
              <div hlmAlert variant="destructive">
                <ng-icon name="lucideAlertCircle" size="16" />
                <p hlmAlertDescription class="text-xs">{{ downloaderError() }}</p>
              </div>
            }

            <div class="grid gap-4 sm:grid-cols-2">
              <div class="space-y-1.5">
                <label for="dl-concurrent" class="block text-xs font-medium text-foreground">
                  Max Concurrent Downloads (1–16)
                </label>
                <input
                  hlmInput
                  id="dl-concurrent"
                  type="number"
                  min="1"
                  max="16"
                  class="w-full"
                  [value]="maxConcurrentDownloads()"
                  (input)="maxConcurrentDownloads.set(asNumber($event, 3)); downloaderError.set(null)"
                />
              </div>

              <div class="space-y-1.5">
                <label for="dl-split" class="block text-xs font-medium text-foreground">
                  Connections per File / Split (1–16)
                </label>
                <input
                  hlmInput
                  id="dl-split"
                  type="number"
                  min="1"
                  max="16"
                  class="w-full"
                  [value]="downloadSplit()"
                  (input)="downloadSplit.set(asNumber($event, 16)); downloaderError.set(null)"
                />
              </div>
            </div>

            <!-- Speed Limits (Sliders + Optional Number Inputs) -->
            <div class="space-y-4 rounded-xl border border-border bg-muted/20 p-4">
              <div class="space-y-0.5">
                <h3 class="text-sm font-semibold text-foreground">Bandwidth Limits</h3>
                <p class="text-xs text-muted-foreground">
                  Changes apply immediately to ongoing and queued downloads. Set to <code class="font-mono text-foreground">0</code> for unlimited.
                </p>
              </div>

              <!-- Individual Max Speed -->
              <div class="space-y-2">
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <label for="dl-per-file-speed-input" class="text-xs font-medium text-foreground">
                    Individual Max Speed (per download)
                  </label>
                  <span
                    hlmBadge
                    variant="secondary"
                    class="font-mono text-[10.5px]"
                    [class.accent-tint-bg]="perFileSpeedValue() > 0"
                    [class.accent-text]="perFileSpeedValue() > 0"
                  >
                    {{ formatSpeedBadge(perFileSpeedValue(), perFileSpeedUnit()) }}
                  </span>
                </div>

                <div class="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:gap-3">
                  <div class="flex-1 space-y-1">
                    <input
                      id="dl-per-file-speed-slider"
                      type="range"
                      min="0"
                      [max]="sliderMaxForUnit(perFileSpeedUnit())"
                      [step]="sliderStepForUnit(perFileSpeedUnit())"
                      aria-label="Individual max download speed slider"
                      class="h-2 w-full cursor-pointer appearance-none rounded-lg bg-muted accent-cyan-500"
                      [value]="Math.min(perFileSpeedValue(), sliderMaxForUnit(perFileSpeedUnit()))"
                      (input)="onPerFileSpeedInput(asNonNegInt($event))"
                    />
                    <div class="flex justify-between font-mono text-[10px] text-muted-foreground">
                      <span>Unlimited</span>
                      @if (perFileSpeedUnit() === 'M') {
                        <span>25</span>
                        <span>50</span>
                        <span>75</span>
                        <span>100+ MB/s</span>
                      } @else {
                        <span>256</span>
                        <span>512</span>
                        <span>768</span>
                        <span>1024+ KB/s</span>
                      }
                    </div>
                  </div>

                  <div class="flex shrink-0 items-center gap-1.5">
                    <input
                      hlmInput
                      id="dl-per-file-speed-input"
                      type="number"
                      min="0"
                      max="100000"
                      placeholder="0"
                      aria-label="Individual max download speed value"
                      class="w-24 font-mono text-xs text-right"
                      [value]="perFileSpeedValue()"
                      (input)="onPerFileSpeedInput(asNonNegInt($event))"
                    />
                    <select
                      aria-label="Individual max speed unit"
                      class="h-9 rounded-md border border-input bg-background px-2 font-mono text-xs text-foreground"
                      [value]="perFileSpeedUnit()"
                      (change)="onPerFileSpeedUnitChange($any($event.target).value)"
                    >
                      <option value="M">MB/s</option>
                      <option value="K">KB/s</option>
                    </select>
                  </div>
                </div>
              </div>

              <!-- Total Max Speed -->
              <div class="space-y-2 border-t border-border/60 pt-3.5">
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <label for="dl-total-speed-input" class="text-xs font-medium text-foreground">
                    Total Max Speed (all downloads combined)
                  </label>
                  <span
                    hlmBadge
                    variant="secondary"
                    class="font-mono text-[10.5px]"
                    [class.accent-tint-bg]="totalSpeedValue() > 0"
                    [class.accent-text]="totalSpeedValue() > 0"
                  >
                    {{ formatSpeedBadge(totalSpeedValue(), totalSpeedUnit()) }}
                  </span>
                </div>

                <div class="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:gap-3">
                  <div class="flex-1 space-y-1">
                    <input
                      id="dl-total-speed-slider"
                      type="range"
                      min="0"
                      [max]="sliderMaxForUnit(totalSpeedUnit())"
                      [step]="sliderStepForUnit(totalSpeedUnit())"
                      aria-label="Total max download speed slider"
                      class="h-2 w-full cursor-pointer appearance-none rounded-lg bg-muted accent-cyan-500"
                      [value]="Math.min(totalSpeedValue(), sliderMaxForUnit(totalSpeedUnit()))"
                      (input)="onTotalSpeedInput(asNonNegInt($event))"
                    />
                    <div class="flex justify-between font-mono text-[10px] text-muted-foreground">
                      <span>Unlimited</span>
                      @if (totalSpeedUnit() === 'M') {
                        <span>25</span>
                        <span>50</span>
                        <span>75</span>
                        <span>100+ MB/s</span>
                      } @else {
                        <span>256</span>
                        <span>512</span>
                        <span>768</span>
                        <span>1024+ KB/s</span>
                      }
                    </div>
                  </div>

                  <div class="flex shrink-0 items-center gap-1.5">
                    <input
                      hlmInput
                      id="dl-total-speed-input"
                      type="number"
                      min="0"
                      max="100000"
                      placeholder="0"
                      aria-label="Total max download speed value"
                      class="w-24 font-mono text-xs text-right"
                      [value]="totalSpeedValue()"
                      (input)="onTotalSpeedInput(asNonNegInt($event))"
                    />
                    <select
                      aria-label="Total max speed unit"
                      class="h-9 rounded-md border border-input bg-background px-2 font-mono text-xs text-foreground"
                      [value]="totalSpeedUnit()"
                      (change)="onTotalSpeedUnitChange($any($event.target).value)"
                    >
                      <option value="M">MB/s</option>
                      <option value="K">KB/s</option>
                    </select>
                  </div>
                </div>
              </div>

              @if (perFileExceedsTotal()) {
                <div class="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11.5px] text-amber-700 dark:text-amber-300">
                  <ng-icon name="lucideInfo" size="14" class="mt-0.5 shrink-0" />
                  <span>
                    Individual max speed is higher than Total max speed — active downloads will still be capped at the Total max speed.
                  </span>
                </div>
              }
            </div>

            <div class="pt-1">
              <button
                hlmBtn
                type="button"
                [disabled]="savingDownloader()"
                (click)="saveDownloaderSettings()"
              >
                {{ savingDownloader() ? 'Saving…' : 'Save Downloader Settings' }}
              </button>
            </div>
          </section>

          <section hlmTabsContent="credits" hlmCard class="gap-5 p-5">
            <div class="space-y-1">
              <div class="flex flex-wrap items-center gap-2">
                <ng-icon name="lucideCoins" size="17" class="accent-text" />
                <h2 class="text-base font-semibold">Request Credits &amp; Timezone</h2>
                <span
                  hlmBadge
                  variant="secondary"
                  class="font-mono text-[10px]"
                  [class]="
                    creditsEnabled()
                      ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                      : ''
                  "
                >
                  {{ creditsEnabled() ? 'ENABLED' : 'DISABLED' }}
                </span>
              </div>
              <p class="text-xs text-muted-foreground">
                Control daily request allowances for normal users and the timezone used for daily midnight resets.
              </p>
            </div>

            <div class="flex items-center justify-between gap-4 rounded-xl border border-border bg-muted/30 px-4 py-3">
              <div>
                <div class="text-sm font-semibold">Enable Request Credits</div>
                <p class="text-xs text-muted-foreground">
                  Normal users spend 1 credit per request while administrators remain unlimited (∞).
                  Disabling hides credit indicators across all open sessions without deleting existing balances or history.
                </p>
              </div>
              <hlm-switch
                aria-label="Enable request credits"
                [checked]="creditsEnabled()"
                (checkedChange)="creditsEnabled.set($event); creditsError.set(null)"
              />
            </div>

            @if (creditsError()) {
              <div hlmAlert variant="destructive">
                <ng-icon name="lucideAlertCircle" size="16" />
                <p hlmAlertDescription class="text-xs">{{ creditsError() }}</p>
              </div>
            }

            <div class="grid gap-4 sm:grid-cols-2">
              <div class="space-y-1.5">
                <label for="credits-default-daily" class="block text-xs font-medium text-foreground">
                  Default Daily Credits ({{ minDailyCredits }}–{{ maxDailyCredits }})
                </label>
                <input
                  hlmInput
                  id="credits-default-daily"
                  type="number"
                  [min]="minDailyCredits"
                  [max]="maxDailyCredits"
                  step="1"
                  class="w-full font-mono text-xs"
                  [value]="defaultDailyCreditsInput()"
                  (input)="defaultDailyCreditsInput.set(asInputValue($event)); creditsError.set(null)"
                />
                <p class="text-[11px] text-muted-foreground">
                  Users without a per-user override top up to this amount each new calendar day. Mid-day increases take effect tomorrow.
                </p>
              </div>

              <div class="space-y-1.5">
                <div class="flex items-center justify-between gap-2">
                  <label for="credits-server-timezone" class="block text-xs font-medium text-foreground">
                    Server Timezone (IANA)
                  </label>
                  <button
                    hlmBtn
                    type="button"
                    variant="ghost"
                    size="xs"
                    (click)="useBrowserTimezone()"
                  >
                    <ng-icon name="lucideGlobe" size="12" />
                    Use Browser Timezone
                  </button>
                </div>
                <input
                  hlmInput
                  id="credits-server-timezone"
                  type="text"
                  list="iana-timezones"
                  autocomplete="off"
                  placeholder="UTC"
                  class="w-full font-mono text-xs"
                  [value]="serverTimezone()"
                  (input)="serverTimezone.set(asInputValue($event)); creditsError.set(null)"
                />
                <datalist id="iana-timezones">
                  @for (tz of commonTimezones; track tz) {
                    <option [value]="tz"></option>
                  }
                </datalist>
                <p class="text-[11px] text-muted-foreground">
                  Daily credit refills reset at local midnight in this timezone (DST-safe).
                </p>
              </div>
            </div>

            <div class="pt-1">
              <button
                hlmBtn
                type="button"
                [disabled]="savingCredits()"
                (click)="saveCreditsSettings()"
              >
                {{ savingCredits() ? 'Saving…' : 'Save Credits & Timezone' }}
              </button>
            </div>
          </section>

          <section hlmTabsContent="outbox" hlmCard class="gap-4 p-5">
            <div class="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 class="text-base font-semibold">Background Jobs (Outbox)</h2>
                <p class="text-xs text-muted-foreground">
                  Durable side-effect jobs with automatic backoff and manual dead-letter retry.
                </p>
              </div>
              <div class="flex flex-wrap items-center gap-1.5">
                <button
                  hlmBtn
                  type="button"
                  size="xs"
                  [variant]="outboxFilter() === 'active' ? 'default' : 'outline'"
                  (click)="setOutboxFilter('active')"
                >
                  Pending / Failed / Dead
                </button>
                <button
                  hlmBtn
                  type="button"
                  size="xs"
                  [variant]="outboxFilter() === 'dead' ? 'default' : 'outline'"
                  (click)="setOutboxFilter('dead')"
                >
                  Dead Only
                </button>
                <button
                  hlmBtn
                  type="button"
                  size="xs"
                  [variant]="outboxFilter() === 'all' ? 'default' : 'outline'"
                  (click)="setOutboxFilter('all')"
                >
                  All
                </button>
                <button
                  hlmBtn
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  title="Refresh jobs"
                  aria-label="Refresh background jobs"
                  [disabled]="loadingOutbox()"
                  (click)="loadOutbox()"
                >
                  <ng-icon name="lucideRefreshCw" size="13" [class.animate-spin]="loadingOutbox()" />
                </button>
              </div>
            </div>

            @if (outboxError()) {
              <div hlmAlert variant="destructive">
                <ng-icon name="lucideAlertCircle" size="16" />
                <p hlmAlertDescription class="text-xs">{{ outboxError() }}</p>
              </div>
            }

            @if (outboxJobs().length === 0) {
              <div class="rounded-xl border border-dashed border-border bg-muted/20 px-4 py-8 text-center text-xs text-muted-foreground">
                No background jobs match the selected filter.
              </div>
            } @else {
              <div class="space-y-2.5">
                @for (job of outboxJobs(); track job.id) {
                  <div class="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-border bg-muted/25 px-4 py-3">
                    <div class="min-w-0 flex-1 space-y-1">
                      <div class="flex flex-wrap items-center gap-2">
                        <span class="font-mono text-xs font-semibold text-foreground">
                          #{{ job.id }} · {{ job.eventType }}
                        </span>
                        <span
                          hlmBadge
                          [variant]="job.status === 'dead' || job.status === 'failed' ? 'destructive' : 'secondary'"
                          class="font-mono text-[10px]"
                        >
                          {{ job.status.toUpperCase() }}
                        </span>
                        <span class="font-mono text-[11px] text-muted-foreground">
                          Attempts: {{ job.attempts }} / {{ job.maxAttempts }}
                        </span>
                      </div>

                      @if (job.dedupeKey) {
                        <div class="truncate font-mono text-[11px] text-muted-foreground">
                          Key: {{ job.dedupeKey }}
                        </div>
                      }

                      @if (job.lastError) {
                        <div class="rounded-md border border-destructive/30 bg-destructive/5 px-2.5 py-1.5 font-mono text-xs text-destructive break-words">
                          {{ job.lastError }}
                        </div>
                      }
                    </div>

                    @if (canRetryJob(job)) {
                      <button
                        hlmBtn
                        type="button"
                        size="sm"
                        [disabled]="retryingJobId() === job.id"
                        (click)="retryJob(job)"
                      >
                        <ng-icon name="lucideRotateCcw" size="13" />
                        {{ retryingJobId() === job.id ? 'Retrying…' : 'Retry' }}
                      </button>
                    }
                  </div>
                }
              </div>
            }
          </section>
        </hlm-tabs>
      }
    </div>
  `,
})
export class SettingsComponent implements OnInit {
  private readonly api = inject(ApiService);
  private readonly downloadsStore = inject(DownloadsStoreService);
  private readonly toast = inject(ToastService);

  protected readonly commonTimezones = COMMON_IANA_TIMEZONES;
  protected readonly minDailyCredits = MIN_DAILY_CREDITS;
  protected readonly maxDailyCredits = MAX_DAILY_CREDITS;

  protected readonly settings = signal<PublicSettings | null>(null);
  protected readonly detectedRoots = signal<MediaRootInfo[]>([]);
  protected readonly loading = signal<boolean>(false);
  protected readonly loadError = signal<string | null>(null);

  // Stream Addon form state (write-only secret)
  protected readonly manifestUrlInput = signal<string>('');
  protected readonly clearManifestUrl = signal<boolean>(false);
  protected readonly cachedOnlyDefault = signal<boolean>(true);
  protected readonly savingAddon = signal<boolean>(false);
  protected readonly testingManifest = signal<boolean>(false);
  protected readonly manifestTestResult = signal<ManifestTestResult | null>(null);

  // Storage & Naming state
  protected readonly jellyfinNamingEnabled = signal<boolean>(true);
  protected readonly libraryRoots = signal<LibraryRootDraft[]>([]);
  protected readonly storageError = signal<string | null>(null);
  protected readonly savingStorage = signal<boolean>(false);

  // Jellyfin form state (write-only API key)
  protected readonly jellyfinEnabled = signal<boolean>(false);
  protected readonly jellyfinUrl = signal<string>('');
  protected readonly jellyfinApiKeyInput = signal<string>('');
  protected readonly clearJellyfinKey = signal<boolean>(false);
  protected readonly jellyfinExcludedLibraryIds = signal<string[]>([]);
  protected readonly jellyfinExcludedTags = signal<string[]>([]);
  protected readonly excludedTagInput = signal<string>('');
  protected readonly jellyfinLibraries = signal<JellyfinLibraryDTO[]>([]);
  protected readonly librariesLoaded = signal<boolean>(false);
  protected readonly loadingLibraries = signal<boolean>(false);
  protected readonly librariesError = signal<string | null>(null);
  protected readonly savingJellyfin = signal<boolean>(false);
  protected readonly testingJellyfin = signal<boolean>(false);
  protected readonly jellyfinTestResult = signal<JellyfinTestResult | null>(null);

  protected readonly unmatchedExcludedLibraryIds = computed(() => {
    const loadedIds = new Set(this.jellyfinLibraries().map((lib) => lib.id));
    return this.jellyfinExcludedLibraryIds().filter((id) => !loadedIds.has(id));
  });

  protected readonly Math = Math;

  // Downloader form state
  protected readonly maxConcurrentDownloads = signal<number>(3);
  protected readonly downloadSplit = signal<number>(16);
  protected readonly totalSpeedValue = signal<number>(0);
  protected readonly totalSpeedUnit = signal<SpeedLimitUnit>('M');
  protected readonly perFileSpeedValue = signal<number>(0);
  protected readonly perFileSpeedUnit = signal<SpeedLimitUnit>('M');
  protected readonly downloaderError = signal<string | null>(null);
  protected readonly savingDownloader = signal<boolean>(false);

  protected readonly perFileExceedsTotal = computed(() => {
    const perFileKbps = speedLimitToKbps(this.perFileSpeedValue(), this.perFileSpeedUnit());
    const totalKbps = speedLimitToKbps(this.totalSpeedValue(), this.totalSpeedUnit());
    return perFileKbps > 0 && totalKbps > 0 && perFileKbps > totalKbps;
  });

  protected readonly creditsEnabled = signal<boolean>(true);
  protected readonly defaultDailyCreditsInput = signal<string>('5');
  protected readonly serverTimezone = signal<string>('UTC');
  protected readonly creditsError = signal<string | null>(null);
  protected readonly savingCredits = signal<boolean>(false);

  // Outbox state
  protected readonly outboxJobs = signal<OutboxJobDTO[]>([]);
  protected readonly outboxFilter = signal<OutboxFilter>('active');
  protected readonly loadingOutbox = signal<boolean>(false);
  protected readonly outboxError = signal<string | null>(null);
  protected readonly retryingJobId = signal<number | null>(null);

  protected readonly deadJobCount = computed(
    () => this.outboxJobs().filter((j) => j.status === 'dead' || j.status === 'failed').length,
  );

  ngOnInit(): void {
    void this.loadAll();
  }

  protected async loadAll(): Promise<void> {
    this.loading.set(true);
    this.loadError.set(null);

    try {
      const [settingsRes, rootsRes] = await Promise.all([
        this.api.get<SettingsResponse>('/api/settings'),
        this.api.get<MediaRootsResponse>('/api/files/roots').catch(() => ({ roots: [] })),
      ]);

      this.hydrateFromPublicSettings(settingsRes.settings);
      this.detectedRoots.set(rootsRes.roots);
      await this.loadOutbox();
    } catch (err) {
      this.loadError.set(err instanceof ApiError ? err.message : 'Unable to load settings.');
    } finally {
      this.loading.set(false);
    }
  }

  protected onManifestUrlInput(event: Event): void {
    const val = this.asInputValue(event);
    this.manifestUrlInput.set(val);
    if (val.trim().length > 0) {
      this.clearManifestUrl.set(false);
    }
    this.manifestTestResult.set(null);
  }

  protected onClearManifestToggle(event: Event): void {
    const checked = (event.target as HTMLInputElement).checked;
    this.clearManifestUrl.set(checked);
    if (checked) {
      this.manifestUrlInput.set('');
    }
  }

  protected async saveAddonSettings(): Promise<void> {
    this.savingAddon.set(true);
    try {
      const payload = buildStreamAddonUpdatePayload({
        manifestUrlInput: this.manifestUrlInput(),
        clearManifestUrl: this.clearManifestUrl(),
        cachedOnlyDefault: this.cachedOnlyDefault(),
      });
      const res = await this.api.put<SettingsResponse>('/api/settings', payload);
      this.hydrateFromPublicSettings(res.settings);
      this.toast.success('Stream addon settings saved');
    } catch (err) {
      this.toast.error(err instanceof ApiError ? err.message : 'Failed to save stream addon settings');
    } finally {
      this.savingAddon.set(false);
    }
  }

  protected async testManifest(): Promise<void> {
    this.testingManifest.set(true);
    this.manifestTestResult.set(null);
    try {
      const payload = buildTestManifestPayload(this.manifestUrlInput());
      const res = await this.api.post<ManifestTestResult>('/api/settings/test-aiostreams', payload);
      this.manifestTestResult.set(res);
    } catch (err) {
      this.manifestTestResult.set({
        ok: false,
        error: err instanceof ApiError ? err.message : 'Manifest test request failed.',
      });
    } finally {
      this.testingManifest.set(false);
    }
  }

  protected hasRootPath(containerPath: string): boolean {
    return this.libraryRoots().some((r) => r.containerPath.trim() === containerPath.trim());
  }

  protected addDetectedRoot(root: MediaRootInfo): void {
    const segment = root.path.split('/').filter(Boolean).at(-1) ?? 'Media';
    const label = segment.charAt(0).toUpperCase() + segment.slice(1);
    const id = slugifyRootId(
      label,
      this.libraryRoots().map((r) => r.id),
    );
    this.libraryRoots.update((list) => [
      ...list,
      { id, label, containerPath: root.path, jellyfinPath: '' },
    ]);
    this.storageError.set(null);
  }

  protected addEmptyRoot(): void {
    const id = slugifyRootId(
      'library',
      this.libraryRoots().map((r) => r.id),
    );
    this.libraryRoots.update((list) => [
      ...list,
      { id, label: '', containerPath: '', jellyfinPath: '' },
    ]);
    this.storageError.set(null);
  }

  protected removeRoot(index: number): void {
    this.libraryRoots.update((list) => list.filter((_, i) => i !== index));
    this.storageError.set(null);
  }

  protected updateRootField(
    index: number,
    field: keyof LibraryRootDraft,
    value: string,
  ): void {
    this.libraryRoots.update((list) =>
      list.map((item, i) => (i === index ? { ...item, [field]: value } : item)),
    );
    this.storageError.set(null);
  }

  protected async saveStorageSettings(): Promise<void> {
    this.storageError.set(null);
    const rows = this.libraryRoots();
    const seenIds = new Set<string>();

    for (const row of rows) {
      const id = row.id.trim();
      const label = row.label.trim();
      const containerPath = row.containerPath.trim();
      if (!id || !label || !containerPath) {
        this.storageError.set('Every library root must have an ID, label, and container path.');
        return;
      }
      if (seenIds.has(id)) {
        this.storageError.set(`Duplicate library root ID "${id}". IDs must be unique.`);
        return;
      }
      seenIds.add(id);
    }

    this.savingStorage.set(true);
    try {
      const payload = buildStorageUpdatePayload({
        jellyfinNamingEnabled: this.jellyfinNamingEnabled(),
        libraryRoots: rows,
      });
      const res = await this.api.put<SettingsResponse>('/api/settings', payload);
      this.hydrateFromPublicSettings(res.settings);
      this.toast.success('Storage and naming settings saved');
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : 'Failed to save storage settings.';
      this.storageError.set(msg);
      this.toast.error(msg);
    } finally {
      this.savingStorage.set(false);
    }
  }

  protected onJellyfinKeyInput(event: Event): void {
    const val = this.asInputValue(event);
    this.jellyfinApiKeyInput.set(val);
    if (val.trim().length > 0) {
      this.clearJellyfinKey.set(false);
    }
    this.jellyfinTestResult.set(null);
    this.librariesError.set(null);
  }

  protected onClearJellyfinKeyToggle(event: Event): void {
    const checked = (event.target as HTMLInputElement).checked;
    this.clearJellyfinKey.set(checked);
    if (checked) {
      this.jellyfinApiKeyInput.set('');
    }
  }

  protected isLibraryExcluded(libraryId: string): boolean {
    return this.jellyfinExcludedLibraryIds().includes(libraryId);
  }

  protected toggleExcludedLibrary(libraryId: string, event: Event): void {
    const checked = (event.target as HTMLInputElement).checked;
    this.jellyfinExcludedLibraryIds.update((list) =>
      checked
        ? normalizeExcludedLibraryIds([...list, libraryId])
        : list.filter((id) => id !== libraryId),
    );
  }

  protected removeExcludedLibraryId(libraryId: string): void {
    this.jellyfinExcludedLibraryIds.update((list) => list.filter((id) => id !== libraryId));
  }

  protected async loadJellyfinLibraries(): Promise<void> {
    this.loadingLibraries.set(true);
    this.librariesError.set(null);
    try {
      const payload = buildTestJellyfinPayload(this.jellyfinUrl(), this.jellyfinApiKeyInput());
      const res = await this.api.post<JellyfinLibrariesResponse>('/api/jellyfin/libraries', payload);
      this.jellyfinLibraries.set(res.libraries);
      this.librariesLoaded.set(true);
    } catch (err) {
      this.librariesError.set(
        err instanceof ApiError ? err.message : 'Failed to load Jellyfin libraries.',
      );
    } finally {
      this.loadingLibraries.set(false);
    }
  }

  protected onExcludedTagInput(event: Event): void {
    const val = this.asInputValue(event);
    if (val.includes(',')) {
      const parts = val.split(',');
      const trailing = parts.pop() ?? '';
      const toAdd = parseExcludedTagInput(parts.join(','));
      if (toAdd.length > 0) {
        this.jellyfinExcludedTags.update((list) => normalizeExcludedTags([...list, ...toAdd]));
      }
      this.excludedTagInput.set(trailing);
      return;
    }
    this.excludedTagInput.set(val);
  }

  protected onExcludedTagKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter' || event.key === ',') {
      event.preventDefault();
      this.addExcludedTagsFromInput();
    }
  }

  protected addExcludedTagsFromInput(): void {
    const parsed = parseExcludedTagInput(this.excludedTagInput());
    if (parsed.length > 0) {
      this.jellyfinExcludedTags.update((list) => normalizeExcludedTags([...list, ...parsed]));
    }
    this.excludedTagInput.set('');
  }

  protected removeExcludedTag(tag: string): void {
    this.jellyfinExcludedTags.update((list) => list.filter((item) => item !== tag));
  }

  protected async saveJellyfinSettings(): Promise<void> {
    if (this.excludedTagInput().trim().length > 0) {
      this.addExcludedTagsFromInput();
    }
    this.savingJellyfin.set(true);
    try {
      const payload = buildJellyfinUpdatePayload({
        jellyfinEnabled: this.jellyfinEnabled(),
        jellyfinUrl: this.jellyfinUrl(),
        apiKeyInput: this.jellyfinApiKeyInput(),
        clearApiKey: this.clearJellyfinKey(),
        jellyfinExcludedLibraryIds: this.jellyfinExcludedLibraryIds(),
        jellyfinExcludedTags: this.jellyfinExcludedTags(),
      });
      const res = await this.api.put<SettingsResponse>('/api/settings', payload);
      this.hydrateFromPublicSettings(res.settings);
      this.toast.success('Jellyfin settings saved');
    } catch (err) {
      this.toast.error(err instanceof ApiError ? err.message : 'Failed to save Jellyfin settings');
    } finally {
      this.savingJellyfin.set(false);
    }
  }

  protected async testJellyfin(): Promise<void> {
    this.testingJellyfin.set(true);
    this.jellyfinTestResult.set(null);
    try {
      const payload = buildTestJellyfinPayload(this.jellyfinUrl(), this.jellyfinApiKeyInput());
      const res = await this.api.post<JellyfinTestResult>('/api/settings/test-jellyfin', payload);
      this.jellyfinTestResult.set(res);
    } catch (err) {
      this.jellyfinTestResult.set({
        ok: false,
        error: err instanceof ApiError ? err.message : 'Jellyfin connection test failed.',
      });
    } finally {
      this.testingJellyfin.set(false);
    }
  }

  protected sliderMaxForUnit(unit: SpeedLimitUnit): number {
    return unit === 'M' ? 100 : 1024;
  }

  protected sliderStepForUnit(unit: SpeedLimitUnit): number {
    return unit === 'M' ? 1 : 16;
  }

  protected formatSpeedBadge(value: number, unit: SpeedLimitUnit): string {
    if (!Number.isFinite(value) || value <= 0) return 'UNLIMITED';
    return `${value} ${unit === 'M' ? 'MB/s' : 'KB/s'}`;
  }

  protected onTotalSpeedInput(val: number): void {
    this.totalSpeedValue.set(val);
    this.downloaderError.set(null);
  }

  protected onTotalSpeedUnitChange(unit: string): void {
    this.totalSpeedUnit.set(unit === 'K' ? 'K' : 'M');
    this.downloaderError.set(null);
  }

  protected onPerFileSpeedInput(val: number): void {
    this.perFileSpeedValue.set(val);
    this.downloaderError.set(null);
  }

  protected onPerFileSpeedUnitChange(unit: string): void {
    this.perFileSpeedUnit.set(unit === 'K' ? 'K' : 'M');
    this.downloaderError.set(null);
  }

  protected async saveDownloaderSettings(): Promise<void> {
    this.downloaderError.set(null);
    const maxConcurrent = this.maxConcurrentDownloads();
    const split = this.downloadSplit();
    const totalSpeed = formatSpeedLimitSetting(this.totalSpeedValue(), this.totalSpeedUnit());
    const perFileSpeed = formatSpeedLimitSetting(
      this.perFileSpeedValue(),
      this.perFileSpeedUnit(),
    );

    if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 16) {
      this.downloaderError.set('Max concurrent downloads must be an integer between 1 and 16.');
      return;
    }
    if (!Number.isInteger(split) || split < 1 || split > 16) {
      this.downloaderError.set('Connections per file (split) must be an integer between 1 and 16.');
      return;
    }
    if (!SPEED_LIMIT_PATTERN.test(totalSpeed) || !SPEED_LIMIT_PATTERN.test(perFileSpeed)) {
      this.downloaderError.set('Speed limits must be 0 (unlimited) or a positive whole number.');
      return;
    }

    this.savingDownloader.set(true);
    try {
      const payload = buildDownloaderUpdatePayload({
        maxConcurrentDownloads: maxConcurrent,
        downloadSplit: split,
        downloadSpeedLimit: totalSpeed,
        downloadPerFileSpeedLimit: perFileSpeed,
      });
      const res = await this.api.put<SettingsResponse>('/api/settings', payload);
      this.hydrateFromPublicSettings(res.settings);
      this.toast.success('Downloader settings saved');
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : 'Failed to save downloader settings.';
      this.downloaderError.set(msg);
      this.toast.error(msg);
    } finally {
      this.savingDownloader.set(false);
    }
  }

  protected useBrowserTimezone(): void {
    this.serverTimezone.set(detectBrowserTimeZone());
    this.creditsError.set(null);
  }

  protected async saveCreditsSettings(): Promise<void> {
    this.creditsError.set(null);

    const rawDaily = this.defaultDailyCreditsInput().trim();
    if (!/^\d+$/.test(rawDaily)) {
      this.creditsError.set(
        `Default daily credits must be a whole number between ${MIN_DAILY_CREDITS} and ${MAX_DAILY_CREDITS}.`,
      );
      return;
    }
    const parsedDaily = Number(rawDaily);
    if (
      !Number.isSafeInteger(parsedDaily) ||
      parsedDaily < MIN_DAILY_CREDITS ||
      parsedDaily > MAX_DAILY_CREDITS
    ) {
      this.creditsError.set(
        `Default daily credits must be between ${MIN_DAILY_CREDITS} and ${MAX_DAILY_CREDITS}.`,
      );
      return;
    }

    const tz = this.serverTimezone().trim();
    if (!isValidIanaTimeZone(tz)) {
      this.creditsError.set(
        'Server timezone must be a valid IANA timezone (for example "UTC", "America/New_York", or "Asia/Singapore").',
      );
      return;
    }

    this.savingCredits.set(true);
    try {
      const payload = buildCreditsSettingsUpdatePayload({
        creditsEnabled: this.creditsEnabled(),
        defaultDailyCredits: parsedDaily,
        serverTimezone: tz,
      });
      const res = await this.api.put<SettingsResponse>('/api/settings', payload);
      this.hydrateFromPublicSettings(res.settings);
      void this.downloadsStore.refreshCredits();
      this.toast.success('Request credits and timezone settings saved');
    } catch (err) {
      const msg =
        err instanceof ApiError
          ? err.message
          : 'Failed to save request credits and timezone settings.';
      this.creditsError.set(msg);
      this.toast.error(msg);
    } finally {
      this.savingCredits.set(false);
    }
  }

  protected setOutboxFilter(filter: OutboxFilter): void {
    this.outboxFilter.set(filter);
    void this.loadOutbox();
  }

  protected async loadOutbox(): Promise<void> {
    this.loadingOutbox.set(true);
    this.outboxError.set(null);
    try {
      const statusParam =
        this.outboxFilter() === 'dead'
          ? 'dead'
          : this.outboxFilter() === 'all'
            ? 'pending,running,completed,failed,dead'
            : 'pending,failed,dead';
      const res = await this.api.get<OutboxListResponse>('/api/outbox', { status: statusParam });
      this.outboxJobs.set(res.jobs);
    } catch (err) {
      this.outboxError.set(
        err instanceof ApiError ? err.message : 'Failed to load background jobs.',
      );
    } finally {
      this.loadingOutbox.set(false);
    }
  }

  protected canRetryJob(job: OutboxJobDTO): boolean {
    return job.status === 'failed' || job.status === 'dead';
  }

  protected async retryJob(job: OutboxJobDTO): Promise<void> {
    this.retryingJobId.set(job.id);
    this.outboxError.set(null);
    try {
      const res = await this.api.post<OutboxRetryResponse>(`/api/outbox/${job.id}/retry`);
      this.outboxJobs.update((list) => list.map((item) => (item.id === res.job.id ? res.job : item)));
      this.toast.success(`Re-queued job #${job.id}`);
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : `Failed to retry job #${job.id}.`;
      this.outboxError.set(msg);
      this.toast.error(msg);
    } finally {
      this.retryingJobId.set(null);
    }
  }

  protected asInputValue(event: Event): string {
    return (event.target as HTMLInputElement).value;
  }

  protected asNumber(event: Event, fallback: number): number {
    const raw = (event.target as HTMLInputElement).value;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) ? parsed : fallback;
  }

  protected asNonNegInt(event: Event): number {
    const raw = (event.target as HTMLInputElement).value.trim();
    if (!raw) return 0;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed > 0 ? Math.min(100_000, parsed) : 0;
  }

  private hydrateFromPublicSettings(s: PublicSettings): void {
    this.settings.set(s);
    // Write-only inputs are always reset to blank after loading or saving
    this.manifestUrlInput.set('');
    this.clearManifestUrl.set(false);
    this.cachedOnlyDefault.set(s.cachedOnlyDefault);

    this.jellyfinNamingEnabled.set(s.jellyfinNamingEnabled);
    this.libraryRoots.set(
      s.libraryRoots.map((root) => ({
        id: root.id,
        label: root.label,
        containerPath: root.containerPath,
        jellyfinPath: root.jellyfinPath ?? '',
      })),
    );

    this.jellyfinEnabled.set(s.jellyfinEnabled);
    this.jellyfinUrl.set(s.jellyfinUrl ?? '');
    this.jellyfinApiKeyInput.set('');
    this.clearJellyfinKey.set(false);
    this.jellyfinExcludedLibraryIds.set(normalizeExcludedLibraryIds(s.jellyfinExcludedLibraryIds ?? []));
    this.jellyfinExcludedTags.set(normalizeExcludedTags(s.jellyfinExcludedTags ?? []));
    this.excludedTagInput.set('');

    this.maxConcurrentDownloads.set(s.maxConcurrentDownloads);
    this.downloadSplit.set(s.downloadSplit);
    const parsedTotal = parseSpeedLimit(s.downloadSpeedLimit);
    this.totalSpeedValue.set(parsedTotal.value);
    this.totalSpeedUnit.set(parsedTotal.unit);
    const parsedPerFile = parseSpeedLimit(s.downloadPerFileSpeedLimit);
    this.perFileSpeedValue.set(parsedPerFile.value);
    this.perFileSpeedUnit.set(parsedPerFile.unit);

    this.creditsEnabled.set(s.creditsEnabled ?? true);
    this.defaultDailyCreditsInput.set(String(s.defaultDailyCredits ?? 5));
    this.serverTimezone.set(s.serverTimezone || 'UTC');
    this.creditsError.set(null);
  }
}
