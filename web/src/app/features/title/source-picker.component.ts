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
import { RouterLink } from '@angular/router';
import { NgIcon, provideIcons } from '@ng-icons/core';
import {
  lucideAlertCircle,
  lucideAlertTriangle,
  lucideCheck,
  lucideCheckCircle2,
  lucideChevronDown,
  lucideChevronUp,
  lucideCloud,
  lucideDownload,
  lucideFolder,
  lucideGlobe,
  lucideLanguages,
  lucideLink,
  lucideRefreshCw,
  lucideSearch,
  lucideSettings,
  lucideShieldCheck,
  lucideSparkles,
  lucideStar,
  lucideSubtitles,
  lucideVolume2,
  lucideX,
} from '@ng-icons/lucide';
import { HlmAlert, HlmAlertDescription, HlmAlertTitle } from '@spartan-ng/helm/alert';
import { HlmBadge } from '@spartan-ng/helm/badge';
import { HlmButton } from '@spartan-ng/helm/button';
import { HlmCheckbox } from '@spartan-ng/helm/checkbox';
import { HlmInput } from '@spartan-ng/helm/input';
import { HlmSwitch } from '@spartan-ng/helm/switch';
import { ApiError, ApiService, createIdempotencyKey } from '../../core/api.service';
import { AuthService } from '../../core/auth.service';
import { DownloadsStoreService } from '../../core/downloads-store.service';
import type {
  BatchDownloadResponse,
  BatchMatchResponse,
  BatchSubtitleMatchResponse,
  CatalogMediaType,
  CollisionPolicy,
  DownloadResponse,
  FulfillAction,
  FulfillRequestResponse,
  FulfillmentProviderDTO,
  LastDestinationResponse,
  LibraryRootSetting,
  MediaRootInfo,
  MediaRootsResponse,
  ParsedStreamDTO,
  PreviewPathResponse,
  ProvidersResponse,
  PublicSettings,
  SettingsResponse,
  SourcePickerPreferencesResponse,
  SourcePickerResolution,
  StandaloneExternalSubtitlesResponse,
  StreamsResponse,
  SubtitleCandidateDTO,
  SubtitleQuotaInfo,
  SubtitleSearchResponse,
  SubtitleWarningDTO,
  UpdateSourcePickerPreferencesPayload,
} from '../../core/models';
import { sortProvidersByOrder } from '../../core/provider-settings.utils';
import { ToastService } from '../../core/toast.service';
import { formatBytes, formatEpisodeCode } from '../requests/requests.utils';
import { DirectUrlsInputComponent } from './direct-urls-input.component';
import { ExternalEpisodeMapperComponent } from './external-episode-mapper.component';
import {
  type ExternalMapperSubmissionPlan,
  type ExternalSourceCandidate,
  MAX_DIRECT_DOWNLOAD_BATCH,
  MAX_STANDALONE_SUBTITLE_BATCH,
  chunkArray,
  resolveProviderIconName,
} from './external-fulfillment.utils';
import { FolderBrowserComponent } from './folder-browser.component';
import { OpenListBrowserComponent } from './openlist-browser.component';
import {
  type BatchEpisodeSelection,
  type BatchReviewRow,
  SOURCE_PICKER_BATCH_SIZE,
  SOURCE_PICKER_RESOLUTIONS,
  type SourcePickerPreferenceField,
  type StreamSortOrder,
  applyAlternativeSelection,
  buildDirectDownloadPayloads,
  buildFulfillRequestPayload,
  createBatchReviewRows,
  extractFileExtension,
  filterAndSortStreams,
  formatBatchDirectDownloadToast,
  formatSingleDirectDownloadToast,
  formatStreamAudioSummary,
  formatStreamMetadataSummary,
  formatUnsupportedReason,
  groupSelectionsBySeason,
  nextStreamBatchLimit,
  readLocalSourcePickerPreferences,
  requiresUncachedConfirmation,
  resolveSourcePickerPreferencesMerge,
  shouldShowAlternativeSelector,
  sliceVisibleStreams,
  writeLocalSourcePickerPreferences,
} from './source-picker.utils';

import {
  type BatchSubtitleEpisodeDescriptor,
  type BatchSubtitleRow,
  MAX_ATTACHED_SUBTITLES_PER_DOWNLOAD,
  buildBatchSubtitleMatchPayload,
  buildBatchSubtitleSelectionsMap,
  buildSubtitleSearchPayload,
  candidateSelectionKey,
  countBatchSelectedSubtitles,
  createBatchSubtitleRows,
  evaluateSubtitleQuotaGuard,
  formatSubtitleLanguageCode,
  formatSubtitleWarningsSummary,
  getAlternativesForLanguage,
  getSubtitleLanguageName,
  resolveAvailableLanguageChoices,
  resolveInitialSubtitleLanguages,
  swapBatchSubtitleSelection,
  toSubtitleSelectionInputs,
  toggleSubtitleCandidateSelection,
  toggleSubtitleLanguageSelection,
  validateBatchSubtitleMatchInput,
  validateSubtitleSearchInput,
} from './subtitle-picker.utils';

export interface SourcePickerContext {
  mediaType: CatalogMediaType;
  imdbId: string;
  title: string;
  year: string | null;
  posterUrl: string | null;
  episodes: BatchEpisodeSelection[];
  requestId?: number | null;
  expectedVersion?: number | null;
}

@Component({
  selector: 'app-source-picker',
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
    HlmSwitch,
    NgIcon,
    FolderBrowserComponent,
    OpenListBrowserComponent,
    DirectUrlsInputComponent,
    ExternalEpisodeMapperComponent,
  ],
  viewProviders: [
    provideIcons({
      lucideAlertTriangle,
      lucideAlertCircle,
      lucideCheck,
      lucideCheckCircle2,
      lucideChevronDown,
      lucideChevronUp,
      lucideCloud,
      lucideDownload,
      lucideFolder,
      lucideGlobe,
      lucideLanguages,
      lucideLink,
      lucideRefreshCw,
      lucideSearch,
      lucideSettings,
      lucideShieldCheck,
      lucideSparkles,
      lucideStar,
      lucideSubtitles,
      lucideVolume2,
      lucideX,
    }),
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (context(); as ctx) {
      <div
        class="fixed inset-0 z-50 flex items-end justify-center bg-black/65 backdrop-blur-xs sm:items-center sm:p-4"
        (click)="close()"
      >
        <div
          class="flex max-h-[min(92dvh,calc(100dvh-env(safe-area-inset-top,0px)-1rem))] w-full flex-col overflow-hidden rounded-t-2xl border border-border bg-card pb-safe shadow-2xl sm:max-h-[88vh] sm:max-w-4xl sm:rounded-2xl sm:pb-0"
          role="dialog"
          aria-modal="true"
          aria-label="Stream Source Picker"
          (click)="$event.stopPropagation()"
        >
          <div class="mx-auto mt-2 h-1 w-10 rounded-full bg-muted-foreground/30 sm:hidden"></div>

          <!-- Header -->
          <div class="flex items-center justify-between gap-3 border-b border-border px-5 py-3.5">
            <div class="flex min-w-0 items-center gap-3">
              @if (ctx.posterUrl) {
                <img
                  [src]="ctx.posterUrl"
                  [alt]="ctx.title"
                  class="h-11 w-8 shrink-0 rounded-md border border-border object-cover"
                  (error)="$any($event.target).style.display = 'none'"
                />
              }
              <div class="min-w-0">
                <h2 class="truncate text-base font-bold text-foreground">
                  @if (step() === 'review') {
                    Per-Season Batch Review
                  } @else {
                    Stream Source Picker
                  }
                </h2>
                <p class="truncate text-xs text-muted-foreground">
                  {{ ctx.title }}
                  @if (ctx.year) { ({{ ctx.year }}) }
                  @if (ctx.requestId) { · Fulfilling Request #{{ ctx.requestId }} }
                </p>
              </div>
            </div>

            <button
              hlmBtn
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Close source picker"
              (click)="close()"
            >
              <ng-icon name="lucideX" size="16" />
            </button>
          </div>

          <!-- Body -->
          <div class="flex-1 space-y-4 overflow-y-auto p-5">
            @if (loadingProviders()) {
              <div class="flex items-center justify-center gap-2 rounded-xl border border-border bg-muted/20 py-10 text-xs text-muted-foreground">
                <ng-icon name="lucideRefreshCw" size="16" class="animate-spin" />
                Loading fulfillment providers...
              </div>
            } @else if (providersError()) {
              <div hlmAlert variant="destructive">
                <ng-icon name="lucideAlertCircle" size="16" />
                <h4 hlmAlertTitle>Could not load fulfillment providers</h4>
                <div hlmAlertDescription class="space-y-2.5 text-xs">
                  <p>{{ providersError() }}</p>
                  <button
                    hlmBtn
                    type="button"
                    size="sm"
                    variant="outline"
                    (click)="reloadProviders()"
                  >
                    <ng-icon name="lucideRefreshCw" size="13" />
                    Retry
                  </button>
                </div>
              </div>
            } @else if (availableProviders().length === 0) {
              <!-- 0-Provider Empty State (D02, V15) -->
              <div hlmAlert class="border-amber-500/40 bg-amber-500/10">
                <ng-icon name="lucideAlertTriangle" size="16" class="text-amber-500" />
                <h4 hlmAlertTitle>No fulfillment providers available</h4>
                <div hlmAlertDescription class="space-y-3 text-xs">
                  <p>
                    No fulfillment providers are currently enabled and configured. Enable and configure at least one provider under
                    <strong>Admin → Settings → Providers</strong> to search streams, browse remote drives, or paste direct URLs.
                  </p>
                  <div>
                    <a
                      hlmBtn
                      routerLink="/settings"
                      size="sm"
                      variant="secondary"
                      (click)="close()"
                    >
                      <ng-icon name="lucideSettings" size="14" />
                      Open Settings → Providers
                    </a>
                  </div>
                  @if (ctx.requestId) {
                    <div class="space-y-2 rounded-lg border border-border bg-card/80 p-3">
                      <p class="text-[11px] font-medium text-foreground">
                        Request #{{ ctx.requestId }} fallback actions
                      </p>
                      <input
                        hlmInput
                        class="h-8 text-xs"
                        placeholder="Optional fulfillment note or rejection reason..."
                        [value]="fallbackReason()"
                        (input)="fallbackReason.set($any($event.target).value)"
                      />
                      <div class="flex flex-wrap gap-2">
                        <button
                          hlmBtn
                          type="button"
                          size="sm"
                          variant="secondary"
                          [disabled]="submitting()"
                          (click)="applyZeroSourceExternal()"
                        >
                          Mark Fulfilled Externally
                        </button>
                        <button
                          hlmBtn
                          type="button"
                          size="sm"
                          variant="destructive"
                          [disabled]="submitting()"
                          (click)="applyZeroSourceReject()"
                        >
                          Reject with Reason
                        </button>
                      </div>
                    </div>
                  }
                </div>
              </div>
              @if (submitError()) {
                <div hlmAlert variant="destructive">
                  <ng-icon name="lucideAlertCircle" size="16" />
                  <div hlmAlertDescription class="text-xs">{{ submitError() }}</div>
                </div>
              }
            } @else {
            <!-- Dynamic Multi-Source Fulfillment Switcher (D02, D12) -->
            <div
              class="flex items-center gap-1.5 overflow-x-auto rounded-xl border border-border bg-muted/35 p-1.5 no-scrollbar"
              role="tablist"
              aria-label="Fulfillment source"
            >
              @for (provider of availableProviders(); track provider.id) {
                <button
                  hlmBtn
                  type="button"
                  role="tab"
                  size="sm"
                  class="h-8 shrink-0 whitespace-nowrap"
                  [attr.aria-selected]="activeProvider()?.id === provider.id"
                  [variant]="activeProvider()?.id === provider.id ? 'default' : 'ghost'"
                  [disabled]="submitting()"
                  (click)="selectProviderTab(provider.id)"
                >
                  <ng-icon [name]="providerIcon(provider)" size="13" />
                  {{ provider.shortLabel || provider.displayName }}
                </button>
              }
            </div>

            @if (activeProvider(); as currentProvider) {
            @if (currentProvider.uiKind !== 'stream_search') {
              @if (externalCandidates(); as cands) {
                <app-external-episode-mapper
                  [context]="ctx"
                  [candidates]="cands"
                  [destinationDir]="destinationDir()"
                  [rememberedDestinationDir]="rememberedDestinationDir()"
                  [useJellyfinNaming]="useJellyfinNaming()"
                  [smartNaming]="smartNaming()"
                  [collisionPolicy]="collisionPolicy()"
                  [rootPresets]="rootPresets()"
                  [preferredSubtitleLanguages]="settings()?.subtitlePreferredLanguages ?? []"
                  [submitting]="submitting()"
                  [submitError]="submitError()"
                  (back)="clearExternalCandidates()"
                  (destinationDirChange)="selectDestinationDir($event)"
                  (useJellyfinNamingChange)="onNamingToggle($event)"
                  (smartNamingChange)="onSmartNamingToggle($event)"
                  (collisionPolicyChange)="setCollisionPolicy($event)"
                  (openFolderBrowser)="folderBrowserOpen.set(true)"
                  (submitPlan)="submitExternalPlan($event)"
                />
              } @else if (currentProvider.uiKind === 'remote_browser') {
                <app-openlist-browser
                  [provider]="currentProvider"
                  (proceedToMapper)="onExternalFilesSelected($event)"
                />
              } @else {
                <app-direct-urls-input
                  [provider]="currentProvider"
                  [mediaType]="ctx.mediaType"
                  (proceedToMapper)="onExternalFilesSelected($event)"
                />
              }
            } @else {
            <!-- Season Selector Bar (Multi-Season Batch Mode) -->
            @if (isMultiEpisode() && seasonGroups().length > 1) {
              <div class="flex flex-wrap items-center gap-1.5 rounded-xl border border-border bg-muted/35 p-2.5">
                <span class="px-1.5 text-xs font-medium text-muted-foreground">Seasons:</span>
                @for (grp of seasonGroups(); track grp.season) {
                  @let matchedCount = matchedCountForSeason(grp.season);
                  <button
                    hlmBtn
                    type="button"
                    size="sm"
                    class="rounded-full"
                    [variant]="activeSeason() === grp.season ? 'default' : 'outline'"
                    (click)="switchSeason(grp.season)"
                  >
                    {{ grp.season === 0 ? 'Season 00' : 'Season ' + grp.season }}
                    ({{ matchedCount }}/{{ grp.episodes.length }})
                  </button>
                }
              </div>
            }

            @if (step() === 'anchor') {
              <!-- Anchor Episode Selector (Multi-Episode Season) -->
              @if (isMultiEpisode() && currentSeasonEpisodes().length > 1) {
                <div class="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-muted/40 px-3.5 py-2.5 text-xs">
                  <span>
                    Batch mode:
                    <strong>{{ currentSeasonEpisodes().length }} episodes</strong>
                    in {{ activeSeason() === 0 ? 'Season 00 (Specials)' : 'Season ' + activeSeason() }}
                  </span>
                  <label class="flex items-center gap-2 text-muted-foreground">
                    Anchor episode:
                    <select
                      class="rounded-md border border-input bg-background px-2 py-1 text-xs text-foreground"
                      [value]="currentAnchorEpisode()"
                      (change)="changeAnchorEpisode(+$any($event.target).value)"
                    >
                      @for (ep of currentSeasonEpisodes(); track ep.episode) {
                        <option [value]="ep.episode">
                          {{ formatEp(ep.season, ep.episode) }}
                          @if (ep.episodeTitle) { — {{ ep.episodeTitle }} }
                        </option>
                      }
                    </select>
                  </label>
                </div>
              }

              <!-- Filter & Sort Bar -->
              <div class="flex flex-wrap items-center gap-2.5">
                <div class="relative w-full sm:w-52">
                  <ng-icon
                    name="lucideSearch"
                    size="14"
                    class="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground"
                  />
                  <input
                    hlmInput
                    class="h-8 w-full pl-8 text-xs"
                    placeholder="Filter release, group, language, audio, subs..."
                    [value]="streamQuery()"
                    (input)="onStreamQueryChange($any($event.target).value)"
                  />
                </div>

                <label class="flex cursor-pointer items-center gap-2 text-xs font-medium text-muted-foreground">
                  <hlm-switch [checked]="cachedOnly()" (checkedChange)="onCachedOnlyChange($event)" />
                  Cached only
                </label>

                <div class="flex max-w-full gap-1 overflow-x-auto no-scrollbar">
                  @for (res of resolutionChoices; track res) {
                    <button
                      hlmBtn
                      type="button"
                      size="sm"
                      class="h-7 shrink-0 rounded-full px-2.5 text-xs"
                      [variant]="resFilter() === res ? 'default' : 'outline'"
                      (click)="onResFilterChange(res)"
                    >
                      {{ res === 'all' ? 'All Res' : res }}
                    </button>
                  }
                </div>

                <select
                  aria-label="Sort streams"
                  class="ml-auto h-8 rounded-md border border-input bg-background px-2 text-xs text-foreground"
                  [value]="sortOrder()"
                  (change)="onSortOrderChange($any($event.target).value)"
                >
                  <option value="addon">Addon Order</option>
                  <option value="size_desc">Size (Largest)</option>
                  <option value="size_asc">Size (Smallest)</option>
                </select>

                <button
                  hlmBtn
                  type="button"
                  variant="ghost"
                  size="sm"
                  class="h-8"
                  [disabled]="loadingStreams()"
                  (click)="loadAnchorStreams()"
                >
                  <ng-icon name="lucideRefreshCw" size="13" [class.animate-spin]="loadingStreams()" />
                  Refresh
                </button>
              </div>

              @if (streamsError()) {
                <div hlmAlert variant="destructive">
                  <ng-icon name="lucideAlertCircle" size="16" />
                  <h4 hlmAlertTitle>Could not load streams</h4>
                  <div hlmAlertDescription>{{ streamsError() }}</div>
                </div>
              }

              <!-- Stream Results -->
              @if (loadingStreams()) {
                <div class="flex items-center justify-center gap-2 rounded-xl border border-border bg-muted/20 py-10 text-xs text-muted-foreground">
                  <ng-icon name="lucideRefreshCw" size="16" class="animate-spin" />
                  Querying Stream Addon for available HTTP streams...
                </div>
              } @else if (playableStreamCount() === 0) {
                <div hlmAlert class="border-amber-500/40 bg-amber-500/10">
                  <ng-icon name="lucideAlertTriangle" size="16" class="text-amber-500" />
                  <h4 hlmAlertTitle>No playable HTTP streams found</h4>
                  <div hlmAlertDescription class="space-y-3">
                    <p>
                      The Stream Addon returned 0 playable HTTP streams for {{ ctx.title }}
                      @if (ctx.mediaType === 'series' && currentAnchorEpisode() !== null) {
                        ({{ formatEp(activeSeason(), currentAnchorEpisode()!) }})
                      }.
                    </p>
                    @if (ctx.requestId) {
                      <div class="space-y-2 rounded-lg border border-border bg-card/80 p-3">
                        <input
                          hlmInput
                          class="h-8 text-xs"
                          placeholder="Optional fulfillment note or rejection reason..."
                          [value]="fallbackReason()"
                          (input)="fallbackReason.set($any($event.target).value)"
                        />
                        <div class="flex flex-wrap gap-2">
                          <button
                            hlmBtn
                            type="button"
                            size="sm"
                            variant="secondary"
                            [disabled]="submitting()"
                            (click)="applyZeroSourceExternal()"
                          >
                            Mark Fulfilled Externally
                          </button>
                          <button
                            hlmBtn
                            type="button"
                            size="sm"
                            variant="destructive"
                            [disabled]="submitting()"
                            (click)="applyZeroSourceReject()"
                          >
                            Reject with Reason
                          </button>
                        </div>
                      </div>
                    }
                  </div>
                </div>

                <!-- Still display unsupported/error rows if addon returned informational items -->
                @if (allStreams().length > 0) {
                  <div class="space-y-2">
                    @for (stream of allStreams(); track stream.id) {
                      <div class="rounded-xl border border-border bg-muted/25 p-3 opacity-75">
                        <div class="flex flex-wrap items-center gap-1.5">
                          <span hlmBadge variant="destructive" class="font-mono text-[10px]">
                            {{ stream.unsupportedReason === 'error_row' ? 'ERROR' : 'UNSUPPORTED' }}
                          </span>
                          @if (stream.addonName) {
                            <span hlmBadge variant="outline" class="font-mono text-[10px]">
                              {{ stream.addonName }}
                            </span>
                          }
                        </div>
                        <div class="mt-1.5 break-words text-xs font-medium text-foreground">
                          {{ stream.rawName || stream.filename || 'Stream entry' }}
                        </div>
                        @if (stream.rawDescription) {
                          <pre class="mt-1 whitespace-pre-wrap break-words font-mono text-[11px] text-muted-foreground">{{ stream.rawDescription }}</pre>
                        }
                        <div class="mt-1 text-xs text-destructive">
                          {{ formatUnsupported(stream.unsupportedReason) }}
                        </div>
                      </div>
                    }
                  </div>
                }
              } @else {
                <div class="max-h-72 space-y-2 overflow-y-auto pr-0.5">
                  @for (stream of visibleStreams(); track stream.id) {
                    <div
                      class="rounded-xl border p-3 transition"
                      [class]="
                        !stream.playable
                          ? 'cursor-not-allowed border-border bg-muted/25 opacity-65'
                          : selectedStreamId() === stream.id
                            ? 'cursor-pointer border-ring bg-accent/25 ring-1 ring-ring/50'
                            : 'cursor-pointer border-border bg-muted/20 hover:border-ring/50'
                      "
                      (click)="selectStream(stream)"
                    >
                      <div class="flex flex-wrap items-center justify-between gap-2">
                        <div class="flex flex-wrap items-center gap-1.5">
                          @if (stream.resolution) {
                            <span hlmBadge class="font-mono text-[10px]">{{ stream.resolution }}</span>
                          }
                          @if (stream.codec) {
                            <span hlmBadge variant="secondary" class="font-mono text-[10px]">{{ stream.codec }}</span>
                          }
                          @for (hdrTag of stream.hdr; track hdrTag) {
                            <span hlmBadge variant="secondary" class="font-mono text-[10px]">{{ hdrTag }}</span>
                          }
                          @if (stream.sizeBytes) {
                            <span hlmBadge variant="outline" class="font-mono text-[10px]">
                              {{ formatFileSize(stream.sizeBytes) }}
                            </span>
                          }

                          @if (!stream.playable) {
                            <span hlmBadge variant="destructive" class="font-mono text-[10px]">
                              {{ stream.unsupportedReason === 'error_row' ? 'ERROR' : 'UNSUPPORTED' }}
                            </span>
                          } @else if (stream.cacheStatus === 'cached') {
                            <span
                              hlmBadge
                              variant="secondary"
                              class="bg-emerald-500/15 font-mono text-[10px] text-emerald-600 dark:text-emerald-400"
                            >
                              CACHED
                            </span>
                          } @else if (stream.cacheStatus === 'uncached') {
                            <span
                              hlmBadge
                              variant="secondary"
                              class="bg-amber-500/15 font-mono text-[10px] text-amber-600 dark:text-amber-400"
                            >
                              UNCACHED
                            </span>
                          } @else {
                            <span hlmBadge variant="outline" class="font-mono text-[10px]">UNKNOWN</span>
                          }

                          @if (stream.releaseGroup) {
                            <span hlmBadge variant="outline" class="font-mono text-[10px]">
                              {{ stream.releaseGroup }}
                            </span>
                          }
                        </div>

                        <button
                          hlmBtn
                          type="button"
                          variant="ghost"
                          size="sm"
                          class="h-6 px-2 text-[11px]"
                          (click)="$event.stopPropagation(); toggleRawDetails(stream.id)"
                        >
                          {{ rawOpenId() === stream.id ? 'Hide Raw' : 'Raw Info' }}
                        </button>
                      </div>

                      <div class="mt-1.5 break-all font-mono text-xs text-foreground">
                        {{ stream.filename || stream.rawName || 'Unnamed stream' }}
                      </div>

                      @let audioLabel = formatAudioSummary(stream);
                      @let langList = stream.languages ?? [];
                      @let subList = stream.subtitles ?? [];
                      @if (audioLabel || langList.length > 0 || subList.length > 0 || stream.addonName) {
                        <div class="mt-2 flex flex-wrap items-center gap-1.5 text-[11px]">
                          @if (audioLabel) {
                            <span
                              class="inline-flex items-center gap-1 rounded-md border border-border/80 bg-background/70 px-2 py-0.5 font-mono text-[10.5px] text-foreground/90"
                              title="Audio codec & channels"
                            >
                              <ng-icon name="lucideVolume2" size="11" class="shrink-0 text-sky-500" />
                              <span>{{ audioLabel }}</span>
                            </span>
                          }
                          @if (langList.length > 0) {
                            <span
                              class="inline-flex items-center gap-1 rounded-md border border-border/80 bg-background/70 px-2 py-0.5 text-[10.5px] text-foreground/90"
                              title="Audio languages"
                            >
                              <ng-icon name="lucideLanguages" size="11" class="shrink-0 text-indigo-500" />
                              <span>{{ langList.join(', ') }}</span>
                            </span>
                          }
                          @if (subList.length > 0) {
                            <span
                              class="inline-flex items-center gap-1 rounded-md border border-border/80 bg-background/70 px-2 py-0.5 text-[10.5px] text-foreground/90"
                              title="Subtitles"
                            >
                              <ng-icon name="lucideSubtitles" size="11" class="shrink-0 text-emerald-500" />
                              <span>{{ subList.join(', ') }}</span>
                            </span>
                          }
                          @if (stream.addonName) {
                            <span
                              class="inline-flex items-center rounded-md border border-border/60 bg-muted/50 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
                            >
                              {{ stream.addonName }}
                            </span>
                          }
                        </div>
                      }

                      @if (!stream.playable) {
                        <div class="mt-1 text-xs text-destructive">
                          {{ formatUnsupported(stream.unsupportedReason) }}
                        </div>
                      }

                      @if (rawOpenId() === stream.id) {
                        <div class="mt-2 space-y-1 rounded-lg border border-border bg-background p-2.5 font-mono text-[11px] text-muted-foreground">
                          <div class="font-semibold text-foreground">{{ stream.rawName }}</div>
                          @if (stream.rawDescription) {
                            <pre class="whitespace-pre-wrap break-words">{{ stream.rawDescription }}</pre>
                          }
                        </div>
                      }
                    </div>
                  } @empty {
                    <div class="rounded-xl border border-dashed border-border py-6 text-center text-xs text-muted-foreground">
                      No streams match the current filters.
                      @if (cachedOnly()) {
                        Try turning off <strong>Cached only</strong> to inspect uncached or unknown streams.
                      }
                    </div>
                  }

                  @if (streamBatch().hasMore) {
                    <div class="flex flex-col items-center gap-1 pt-2">
                      <button
                        hlmBtn
                        type="button"
                        variant="outline"
                        size="sm"
                        class="w-full sm:w-auto"
                        (click)="showMoreStreams()"
                      >
                        Show more streams ({{ streamBatch().remainingCount }} remaining)
                      </button>
                      <span class="text-[11px] text-muted-foreground tabular-nums">
                        Showing {{ streamBatch().visibleCount }} of {{ streamBatch().totalCount }} streams
                      </span>
                    </div>
                  }
                </div>
              }

              <!-- Explicit Uncached Confirmation Gate (D06) -->
              @if (anchorRequiresUncachedGate()) {
                <div hlmAlert class="border-amber-500/40 bg-amber-500/10">
                  <ng-icon name="lucideAlertTriangle" size="16" class="text-amber-500" />
                  <h4 hlmAlertTitle>Uncached Stream Confirmation Required</h4>
                  <div hlmAlertDescription>
                    <label class="mt-1 flex cursor-pointer items-start gap-2.5 text-xs">
                      <hlm-checkbox
                        [checked]="allowUncached()"
                        (checkedChange)="allowUncached.set($event)"
                      />
                      <span>
                        Confirm queueing this uncached HTTP stream. Pre-move media validation will still verify container headers and file size before moving to Jellyfin.
                      </span>
                    </label>
                  </div>
                </div>
              }
            } @else {
              <!-- Step 2: Editable Per-Season Batch Review Table -->
              <div class="space-y-3">
                <div class="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                  <span>
                    Review matched episodes across selected seasons and choose each episode's disposition.
                    @if (ctx.requestId) {
                      Unmatched episodes default to <strong>Keep Pending</strong> and all dispositions submit in one atomic request.
                    }
                  </span>
                </div>

                <div class="divide-y divide-border overflow-hidden rounded-xl border border-border">
                  @for (row of allBatchRows(); track row.season + ':' + row.episode) {
                    <div class="space-y-2 px-3.5 py-3">
                      <div class="flex flex-wrap items-start justify-between gap-3">
                        <div class="min-w-[180px] flex-1">
                          <div class="flex flex-wrap items-center gap-1.5">
                            <span class="font-mono text-xs font-semibold text-muted-foreground">
                              {{ formatEp(row.season, row.episode) }}
                            </span>
                            <span class="text-sm font-medium text-foreground">{{ row.episodeTitle }}</span>
                            <span
                              hlmBadge
                              [variant]="row.confidence === 'none' ? 'destructive' : 'secondary'"
                              class="font-mono text-[10px]"
                              [class.bg-emerald-500/15]="row.confidence === 'high'"
                              [class.text-emerald-600]="row.confidence === 'high'"
                              [class.dark:text-emerald-400]="row.confidence === 'high'"
                            >
                              {{
                                row.confidence === 'high'
                                  ? 'HIGH · SAME RELEASE'
                                  : row.confidence === 'medium'
                                    ? 'MEDIUM · SIMILAR'
                                    : 'NO MATCH'
                              }}
                            </span>
                            @if (row.selectedStream?.cacheStatus === 'uncached') {
                              <span
                                hlmBadge
                                variant="secondary"
                                class="bg-amber-500/15 font-mono text-[10px] text-amber-600 dark:text-amber-400"
                              >
                                UNCACHED
                              </span>
                            }
                            @let epSubCodes = batchEpisodeSubtitleCodes(row.season, row.episode);
                            @if (row.action === 'download' && epSubCodes.length > 0) {
                              <span
                                hlmBadge
                                variant="secondary"
                                class="gap-1 bg-cyan-500/15 font-mono text-[10px] text-cyan-600 dark:text-cyan-400"
                              >
                                <ng-icon name="lucideSubtitles" size="10" />
                                SUB: {{ epSubCodes.join(', ') }}
                              </span>
                            }
                          </div>

                          @if (row.selectedStream; as sel) {
                            <div class="mt-1 break-all font-mono text-[11px] text-muted-foreground">
                              {{ sel.filename || sel.rawName }}
                              @if (sel.sizeBytes) { · {{ formatFileSize(sel.sizeBytes) }} }
                            </div>
                            @let metaSummary = formatMetadataSummary(sel);
                            @if (metaSummary) {
                              <div class="mt-1 text-[11px] text-muted-foreground">
                                {{ metaSummary }}
                              </div>
                            }
                          } @else if (row.error) {
                            <div class="mt-1 text-xs text-destructive">{{ row.error }}</div>
                          }
                        </div>

                        <div class="flex flex-wrap items-center gap-1.5">
                          @if (showAlternativeSelect(row)) {
                            <select
                              aria-label="Swap candidate stream"
                              class="h-8 max-w-[220px] rounded-md border border-input bg-background px-2 text-xs text-foreground"
                              [value]="row.selectedStream?.id ?? ''"
                              (change)="swapRowStream(row.season, row.episode, $any($event.target).value)"
                            >
                              @if (!row.selectedStream) {
                                <option value="">Choose candidate stream...</option>
                              }
                              @for (alt of row.alternatives; track alt.id) {
                                <option [value]="alt.id">
                                  {{ alt.resolution || '?' }} · {{ alt.releaseGroup || alt.addonName || 'Stream' }} · {{ formatFileSize(alt.sizeBytes) }} ({{ alt.cacheStatus }})
                                </option>
                              }
                            </select>
                          } @else if (!row.selectedStream) {
                            <button
                              hlmBtn
                              type="button"
                              variant="outline"
                              size="sm"
                              class="h-8 text-xs"
                              [disabled]="row.loadingStreams"
                              (click)="fetchStreamsForRow(row.season, row.episode)"
                            >
                              <ng-icon name="lucideRefreshCw" size="12" [class.animate-spin]="row.loadingStreams" />
                              Fetch Streams
                            </button>
                          }

                          <select
                            aria-label="Episode disposition"
                            class="h-8 rounded-md border border-input bg-background px-2.5 text-xs text-foreground"
                            [value]="row.action"
                            (change)="updateRowDisposition(row.season, row.episode, $any($event.target).value)"
                          >
                            @if (row.selectedStream) {
                              <option value="download">Download</option>
                            }
                            <option value="pending">Keep Pending</option>
                            @if (ctx.requestId) {
                              <option value="external">Fulfill Externally</option>
                              <option value="decline">Reject with Reason</option>
                            }
                          </select>
                        </div>
                      </div>

                      @if (row.action === 'decline') {
                        <input
                          hlmInput
                          class="h-8 text-xs"
                          placeholder="Rejection reason shown to requester (required)..."
                          [value]="row.reason"
                          (input)="updateRowField(row.season, row.episode, 'reason', $any($event.target).value)"
                        />
                      }

                      @if (row.action === 'external') {
                        <input
                          hlmInput
                          class="h-8 text-xs"
                          placeholder="Optional note (e.g. Added manually to Jellyfin)..."
                          [value]="row.note"
                          (input)="updateRowField(row.season, row.episode, 'note', $any($event.target).value)"
                        />
                      }
                    </div>
                  }
                </div>

                @if (batchHasUncachedDownload()) {
                  <div hlmAlert class="border-amber-500/40 bg-amber-500/10">
                    <ng-icon name="lucideAlertTriangle" size="16" class="text-amber-500" />
                    <h4 hlmAlertTitle>Uncached Streams in Batch</h4>
                    <div hlmAlertDescription>
                      <label class="mt-1 flex cursor-pointer items-start gap-2.5 text-xs">
                        <hlm-checkbox
                          [checked]="allowUncached()"
                          (checkedChange)="allowUncached.set($event)"
                        />
                        <span>Confirm queueing uncached HTTP streams selected in this batch.</span>
                      </label>
                    </div>
                  </div>
                }

                @if (ctx.requestId && batchExternalCount() > 0) {
                  <label class="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                    <hlm-switch
                      [checked]="triggerJellyfinRefresh()"
                      (checkedChange)="triggerJellyfinRefresh.set($event)"
                    />
                    Trigger Jellyfin library refresh for externally fulfilled items
                  </label>
                }
              </div>
            }

            <!-- Destination Mount, Folder Browser, Naming & Live Path Preview -->
            <div class="space-y-3 border-t border-border pt-4">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="flex flex-wrap items-center gap-2">
                  <span class="text-sm font-semibold text-foreground">Destination &amp; Naming</span>
                  @if (rememberedDestinationDir() && destinationDir() === rememberedDestinationDir()) {
                    <span
                      hlmBadge
                      variant="secondary"
                      class="bg-cyan-500/15 font-mono text-[10px] text-cyan-600 dark:text-cyan-400"
                    >
                      REMEMBERED PATH
                    </span>
                  }
                  @if (pathPreview()?.detectedNaming; as detected) {
                    <span
                      hlmBadge
                      variant="secondary"
                      class="bg-emerald-500/15 font-mono text-[10px] text-emerald-600 dark:text-emerald-400"
                      [title]="detected.summary"
                    >
                      MATCHED FORMAT
                    </span>
                  }
                </div>
                <div class="flex flex-wrap items-center gap-3">
                  @if (ctx.mediaType === 'series') {
                    <label
                      class="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground"
                      title="Detect show folder, season folder, and episode filename pattern from existing episodes"
                    >
                      <hlm-switch
                        [checked]="smartNaming()"
                        (checkedChange)="onSmartNamingToggle($event)"
                      />
                      Match existing
                    </label>
                  }
                  <label class="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                    <hlm-switch
                      [checked]="useJellyfinNaming()"
                      (checkedChange)="onNamingToggle($event)"
                    />
                    Jellyfin naming
                  </label>
                </div>
              </div>

              <div class="flex flex-wrap items-center gap-1.5">
                @for (root of rootPresets(); track root.containerPath) {
                  <button
                    hlmBtn
                    type="button"
                    size="sm"
                    class="rounded-full"
                    [variant]="destinationDir() === root.containerPath ? 'default' : 'outline'"
                    (click)="selectDestinationDir(root.containerPath)"
                  >
                    {{ root.label }} ({{ root.containerPath }})
                  </button>
                }
                <button
                  hlmBtn
                  type="button"
                  variant="secondary"
                  size="sm"
                  (click)="folderBrowserOpen.set(true)"
                >
                  <ng-icon name="lucideFolder" size="14" />
                  Browse Folder
                </button>
              </div>

              @if (destinationDir()) {
                <div class="space-y-1.5">
                  <div class="break-all rounded-lg border border-border bg-muted/45 px-3 py-2 font-mono text-xs text-foreground">
                    @if (previewLoading()) {
                      <span class="text-muted-foreground">Calculating destination path...</span>
                    } @else if (pathPreview(); as preview) {
                      <span class="accent-text">→</span> {{ preview.resolvedPath }}
                    } @else {
                      <span class="accent-text">→</span> {{ destinationDir() }}
                    }
                  </div>
                  @if (pathPreview()?.detectedNaming; as detected) {
                    <div class="text-[11px] text-emerald-600 dark:text-emerald-400">
                      Matched existing naming from {{ detected.sampleCount }} file{{ detected.sampleCount === 1 ? '' : 's' }} ({{ detected.sampleFilename }})
                    </div>
                  }
                  @if (collisionPolicy() !== 'error') {
                    <div class="flex items-center justify-between text-[11px] text-muted-foreground">
                      <span>
                        Collision policy: <strong class="font-mono text-foreground">{{ collisionPolicy().toUpperCase() }}</strong>
                      </span>
                      <button
                        type="button"
                        class="underline hover:text-foreground"
                        (click)="setCollisionPolicy('error')"
                      >
                        Reset to No-Clobber
                      </button>
                    </div>
                  }
                </div>
              } @else {
                <div hlmAlert class="border-amber-500/40 bg-amber-500/10">
                  <ng-icon name="lucideAlertTriangle" size="16" class="text-amber-500" />
                  <div hlmAlertDescription>
                    Select a Library Root preset or click <strong>Browse Folder</strong> to choose a destination directory.
                  </div>
                </div>
              }

              @if (pathPreview()?.collision && collisionPolicy() === 'error') {
                <div hlmAlert variant="destructive">
                  <ng-icon name="lucideAlertTriangle" size="16" />
                  <h4 hlmAlertTitle>Destination file already exists</h4>
                  <div hlmAlertDescription class="space-y-2">
                    <p>No-clobber protection detected an existing file at this path. Choose how to proceed:</p>
                    <div class="flex flex-wrap gap-1.5">
                      <button hlmBtn type="button" size="sm" variant="outline" (click)="setCollisionPolicy('suffix')">
                        Keep Both (Suffix)
                      </button>
                      <button hlmBtn type="button" size="sm" variant="destructive" (click)="setCollisionPolicy('overwrite')">
                        Overwrite Existing
                      </button>
                      <button hlmBtn type="button" size="sm" variant="outline" (click)="folderBrowserOpen.set(true)">
                        Pick Another Folder
                      </button>
                    </div>
                  </div>
                </div>
              }

              @if (submitError()) {
                <div hlmAlert variant="destructive">
                  <ng-icon name="lucideAlertCircle" size="16" />
                  <div hlmAlertDescription>{{ submitError() }}</div>
                </div>
              }
            </div>

            <!-- Optional Collapsible Subtitle Section (Step 1 Single OR Step 2 Batch Review) -->
            @if (!isMultiEpisode() || step() === 'review') {
              <div class="rounded-xl border border-border bg-muted/20">
                <button
                  type="button"
                  class="flex w-full items-center justify-between gap-2 px-4 py-3 text-left transition hover:bg-muted/40"
                  [attr.aria-expanded]="subtitlesPanelOpen()"
                  (click)="toggleSubtitlesPanel()"
                >
                  <div class="flex min-w-0 flex-wrap items-center gap-2">
                    <ng-icon name="lucideSubtitles" size="15" class="accent-text shrink-0" />
                    <span class="text-sm font-semibold text-foreground">
                      Also find subtitles (optional)
                    </span>
                    @if (!isMultiEpisode() && selectedSingleSubtitles().length > 0) {
                      <span
                        hlmBadge
                        variant="secondary"
                        class="bg-emerald-500/15 font-mono text-[10px] text-emerald-600 dark:text-emerald-400"
                      >
                        {{ selectedSingleSubtitles().length }} SELECTED
                      </span>
                    } @else if (step() === 'review' && batchSubtitleEnabled() && selectedBatchSubtitleCount() > 0) {
                      <span
                        hlmBadge
                        variant="secondary"
                        class="bg-emerald-500/15 font-mono text-[10px] text-emerald-600 dark:text-emerald-400"
                      >
                        {{ selectedBatchSubtitleCount() }} MATCHED
                      </span>
                    }
                  </div>
                  <ng-icon
                    [name]="subtitlesPanelOpen() ? 'lucideChevronUp' : 'lucideChevronDown'"
                    size="15"
                    class="shrink-0 text-muted-foreground"
                  />
                </button>

                @if (subtitlesPanelOpen()) {
                  <div class="space-y-3 border-t border-border/70 p-4">
                    @if (!hasOpensubtitlesConfigured()) {
                      <div hlmAlert class="border-amber-500/40 bg-amber-500/10">
                        <ng-icon name="lucideAlertTriangle" size="15" class="text-amber-500" />
                        <p hlmAlertDescription class="text-xs">
                          OpenSubtitles is not configured yet. Add your OpenSubtitles API key under <strong>Settings → Subtitles</strong> to attach subtitles during downloads.
                        </p>
                      </div>
                    } @else if (!isMultiEpisode()) {
                      <!-- Step 1: Movie or Single-Episode Subtitle Search -->
                      <p class="text-xs text-muted-foreground">
                        Selected subtitles are fetched immediately and staged alongside your download, then moved as
                        <code class="font-mono text-foreground">&lt;videoStem&gt;.&lt;lang&gt;.&lt;ext&gt;</code>
                        when the video finishes (collisions use <code class="font-mono text-foreground">.2.&lt;lang&gt;.&lt;ext&gt;</code>).
                      </p>

                      <div class="flex flex-wrap items-center gap-2">
                        <div class="relative min-w-[200px] flex-1">
                          <ng-icon
                            name="lucideSearch"
                            size="13"
                            class="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground"
                          />
                          <input
                            hlmInput
                            aria-label="Subtitle search term"
                            class="h-8 w-full pl-8 text-xs"
                            placeholder="Optional search term (blank uses IMDb ID)…"
                            [value]="subSearchQuery()"
                            (input)="subSearchQuery.set($any($event.target).value); subSearchError.set(null)"
                            (keydown.enter)="searchSingleSubtitles()"
                          />
                        </div>

                        <label class="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                          <hlm-switch
                            aria-label="Match IMDb ID for subtitles"
                            [checked]="subMatchImdb()"
                            (checkedChange)="subMatchImdb.set($event); subSearchError.set(null)"
                          />
                          Match IMDb ID
                        </label>

                        <button
                          hlmBtn
                          type="button"
                          size="sm"
                          class="h-8"
                          [disabled]="subSearching()"
                          (click)="searchSingleSubtitles()"
                        >
                          <ng-icon name="lucideSearch" size="13" />
                          {{ subSearching() ? 'Searching…' : 'Search' }}
                        </button>
                      </div>

                      <div class="flex flex-wrap items-center gap-1.5">
                        <span class="inline-flex items-center gap-1 text-[11px] font-medium text-muted-foreground">
                          <ng-icon name="lucideLanguages" size="12" />
                          Languages:
                        </span>
                        @for (lang of subLanguageChoices(); track lang) {
                          @let active = subSelectedLanguages().includes(lang);
                          <button
                            hlmBtn
                            type="button"
                            size="xs"
                            class="h-6 rounded-full px-2.5 font-mono text-[11px]"
                            [variant]="active ? 'default' : 'outline'"
                            [title]="subLanguageName(lang)"
                            (click)="toggleSubLanguage(lang)"
                          >
                            {{ formatSubLang(lang) }}
                          </button>
                        }
                      </div>

                      @if (subSearchError()) {
                        <div hlmAlert variant="destructive">
                          <ng-icon name="lucideAlertCircle" size="15" />
                          <p hlmAlertDescription class="text-xs">{{ subSearchError() }}</p>
                        </div>
                      }

                      @if (subSearching()) {
                        <div class="flex items-center justify-center gap-2 rounded-lg border border-border bg-background/60 py-6 text-xs text-muted-foreground">
                          <ng-icon name="lucideRefreshCw" size="14" class="animate-spin" />
                          Searching OpenSubtitles…
                        </div>
                      } @else if (subHasSearched()) {
                        @if (subSearchResults().length === 0) {
                          <div class="rounded-lg border border-dashed border-border bg-background/50 px-3 py-5 text-center text-xs text-muted-foreground">
                            No subtitles matched. Try editing the search term or turning off <strong>Match IMDb ID</strong>.
                          </div>
                        } @else {
                          <div class="max-h-56 space-y-1.5 overflow-y-auto pr-0.5">
                            @for (cand of subSearchResults(); track subCandidateKey(cand)) {
                              @let picked = isSingleSubSelected(cand);
                              <div
                                class="flex cursor-pointer items-start gap-2.5 rounded-lg border p-2.5 transition"
                                [class]="
                                  picked
                                    ? 'border-ring bg-accent/25 ring-1 ring-ring/50'
                                    : 'border-border bg-background/60 hover:border-ring/50'
                                "
                                (click)="toggleSingleSubtitle(cand)"
                              >
                                <div class="pt-0.5" (click)="$event.stopPropagation()">
                                  <hlm-checkbox
                                    [checked]="picked"
                                    (checkedChange)="toggleSingleSubtitle(cand)"
                                  />
                                </div>
                                <div class="min-w-0 flex-1 space-y-1">
                                  <div class="flex flex-wrap items-center gap-1">
                                    <span hlmBadge class="font-mono text-[10px]">{{ formatSubLang(cand.language) }}</span>
                                    <span hlmBadge variant="secondary" class="font-mono text-[10px]">
                                      {{ cand.extension.replace('.', '').toUpperCase() }}
                                    </span>
                                    @if (cand.bestMatch) {
                                      <span
                                        hlmBadge
                                        variant="secondary"
                                        class="gap-1 bg-emerald-500/15 font-mono text-[10px] text-emerald-600 dark:text-emerald-400"
                                      >
                                        <ng-icon name="lucideSparkles" size="10" />
                                        BEST MATCH
                                      </span>
                                    }
                                    @if (cand.fromTrusted) {
                                      <span
                                        hlmBadge
                                        variant="secondary"
                                        class="gap-1 bg-cyan-500/15 font-mono text-[10px] text-cyan-600 dark:text-cyan-400"
                                      >
                                        <ng-icon name="lucideShieldCheck" size="10" />
                                        TRUSTED
                                      </span>
                                    }
                                    @if (cand.hearingImpaired) {
                                      <span hlmBadge variant="outline" class="font-mono text-[10px]">HI</span>
                                    }
                                    @if (cand.aiTranslated) {
                                      <span
                                        hlmBadge
                                        variant="secondary"
                                        class="bg-amber-500/15 font-mono text-[10px] text-amber-600 dark:text-amber-400"
                                      >
                                        AI
                                      </span>
                                    }
                                  </div>
                                  <div class="break-all font-mono text-[11.5px] text-foreground">
                                    {{ cand.release || cand.fileName }}
                                  </div>
                                  <div class="flex flex-wrap items-center gap-2.5 text-[10.5px] text-muted-foreground">
                                    <span>{{ cand.downloadCount.toLocaleString() }} downloads</span>
                                    @if (cand.rating > 0) {
                                      <span class="inline-flex items-center gap-0.5">
                                        <ng-icon name="lucideStar" size="10" class="text-amber-500" />
                                        {{ cand.rating.toFixed(1) }}
                                      </span>
                                    }
                                    @if (cand.matchScore > 0) {
                                      <span class="font-mono">Score {{ cand.matchScore }}</span>
                                    }
                                  </div>
                                </div>
                              </div>
                            }
                          </div>
                        }
                      }
                    } @else {
                      <!-- Step 2: Multi-Episode Series Batch Subtitle Matching -->
                      <div class="flex items-center justify-between gap-3 rounded-lg border border-border bg-background/60 px-3 py-2.5">
                        <div>
                          <div class="text-xs font-semibold text-foreground">
                            Attach Subtitles to Queued Episodes
                          </div>
                          <p class="text-[11px] text-muted-foreground">
                            Runs throttled OpenSubtitles matching for episodes set to <strong>Download</strong>. Video downloads still succeed even if a subtitle fails or quota runs out.
                          </p>
                        </div>
                        <hlm-switch
                          aria-label="Toggle batch subtitle matching"
                          [checked]="batchSubtitleEnabled()"
                          (checkedChange)="onBatchSubtitleToggle($event)"
                        />
                      </div>

                      @if (batchSubtitleEnabled()) {
                        <div class="flex flex-wrap items-center gap-2">
                          <input
                            hlmInput
                            aria-label="Optional subtitle release hint"
                            class="h-8 min-w-[200px] flex-1 text-xs"
                            placeholder="Optional release hint (e.g. FLUX, WEB-DL)…"
                            [value]="batchSubReleaseHint()"
                            (input)="batchSubReleaseHint.set($any($event.target).value); batchSubError.set(null)"
                          />
                          <label class="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                            <hlm-switch
                              aria-label="Match IMDb ID for batch subtitles"
                              [checked]="batchSubMatchImdb()"
                              (checkedChange)="batchSubMatchImdb.set($event); batchSubError.set(null)"
                            />
                            Match IMDb ID
                          </label>
                          <button
                            hlmBtn
                            type="button"
                            size="sm"
                            class="h-8"
                            [disabled]="batchSubMatching() || batchDownloadCount() === 0"
                            (click)="runBatchSubtitleMatch()"
                          >
                            <ng-icon name="lucideRefreshCw" size="13" [class.animate-spin]="batchSubMatching()" />
                            {{
                              batchSubMatching()
                                ? 'Matching…'
                                : 'Match Subtitles (' + batchDownloadCount() + ')'
                            }}
                          </button>
                        </div>

                        <div class="flex flex-wrap items-center gap-1.5">
                          <span class="inline-flex items-center gap-1 text-[11px] font-medium text-muted-foreground">
                            <ng-icon name="lucideLanguages" size="12" />
                            Languages:
                          </span>
                          @for (lang of subLanguageChoices(); track lang) {
                            @let active = subSelectedLanguages().includes(lang);
                            <button
                              hlmBtn
                              type="button"
                              size="xs"
                              class="h-6 rounded-full px-2.5 font-mono text-[11px]"
                              [variant]="active ? 'default' : 'outline'"
                              [title]="subLanguageName(lang)"
                              (click)="toggleSubLanguage(lang)"
                            >
                              {{ formatSubLang(lang) }}
                            </button>
                          }
                        </div>

                        @if (batchSubError()) {
                          <div hlmAlert variant="destructive">
                            <ng-icon name="lucideAlertCircle" size="15" />
                            <p hlmAlertDescription class="text-xs">{{ batchSubError() }}</p>
                          </div>
                        }

                        @if (batchSubQuotaGuard(); as guard) {
                          @if (guard.remaining !== null) {
                            <div
                              hlmAlert
                              [variant]="guard.severity === 'danger' ? 'destructive' : 'default'"
                              [class]="
                                guard.severity === 'warning'
                                  ? 'border-amber-500/40 bg-amber-500/10'
                                  : guard.severity === 'ok'
                                    ? 'border-emerald-500/30 bg-emerald-500/10'
                                    : ''
                              "
                            >
                              <ng-icon
                                [name]="guard.severity === 'danger' ? 'lucideAlertCircle' : guard.severity === 'warning' ? 'lucideAlertTriangle' : 'lucideCheckCircle2'"
                                size="15"
                                [class]="guard.severity === 'warning' ? 'text-amber-500' : guard.severity === 'ok' ? 'text-emerald-500' : ''"
                              />
                              <h4 hlmAlertTitle>Daily Quota Guard</h4>
                              <p hlmAlertDescription class="text-xs">{{ guard.summaryText }}</p>
                            </div>
                          }
                        }

                        @if (activeBatchSubRows().length > 0) {
                          <div class="max-h-60 divide-y divide-border overflow-y-auto rounded-lg border border-border bg-background/60">
                            @for (row of activeBatchSubRows(); track row.rowKey) {
                              <div class="space-y-1.5 px-3 py-2">
                                <div class="flex flex-wrap items-center justify-between gap-2">
                                  <span class="font-mono text-xs font-semibold text-foreground">
                                    {{ formatEp(row.season, row.episode) }}
                                  </span>
                                  @if (row.error) {
                                    <span class="text-xs text-destructive">{{ row.error }}</span>
                                  }
                                </div>
                                <div class="space-y-1">
                                  @for (lang of batchSubMatchedLanguages(); track lang) {
                                    @let alts = batchSubAlternatives(row, lang);
                                    @let chosen = row.selectedByLanguage[lang];
                                    <div class="flex flex-wrap items-center gap-1.5">
                                      <span hlmBadge variant="secondary" class="w-14 justify-center font-mono text-[10px]">
                                        {{ formatSubLang(lang) }}
                                      </span>
                                      @if (alts.length > 0) {
                                        <select
                                          [attr.aria-label]="'Subtitle for ' + formatEp(row.season, row.episode) + ' ' + lang"
                                          class="h-7 min-w-0 max-w-full flex-1 rounded-md border border-input bg-background px-2 font-mono text-[11px] text-foreground"
                                          [value]="chosen ? chosen.providerFileId : ''"
                                          (change)="swapBatchSubtitle(row.rowKey, lang, $any($event.target).value)"
                                        >
                                          <option value="">Skip ({{ formatSubLang(lang) }})</option>
                                          @for (alt of alts; track alt.providerFileId) {
                                            <option [value]="alt.providerFileId">
                                              {{ alt.bestMatch ? '★ ' : '' }}{{ alt.release || alt.fileName }} ({{ alt.extension }}{{ alt.hearingImpaired ? ', HI' : '' }}{{ alt.aiTranslated ? ', AI' : '' }})
                                            </option>
                                          }
                                        </select>
                                      } @else {
                                        <span class="text-[11px] text-muted-foreground">No match</span>
                                      }
                                    </div>
                                  }
                                </div>
                              </div>
                            }
                          </div>
                        }
                      }
                    }
                  </div>
                }
              </div>
            }
            }
            }
            }
          </div>

          <!-- Footer -->
          <div class="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-card px-5 py-3">
            @if (loadingProviders() || providersError() || !activeProvider()) {
              <span class="text-xs text-muted-foreground">
                @if (loadingProviders()) {
                  Loading configured fulfillment providers...
                } @else if (providersError()) {
                  Retry loading providers or close the picker.
                } @else {
                  Enable a provider in Settings → Providers to start downloads.
                }
              </span>
              <button hlmBtn type="button" variant="outline" [disabled]="submitting()" (click)="close()">
                Cancel
              </button>
            } @else if (activeProvider()!.uiKind !== 'stream_search') {
              @let currentProvider = activeProvider()!;
              <span class="text-xs text-muted-foreground">
                @if (externalCandidates(); as cands) {
                  Mapping {{ cands.length }} file{{ cands.length === 1 ? '' : 's' }} from
                  <strong class="text-foreground">{{ currentProvider.displayName }}</strong>
                } @else if (currentProvider.uiKind === 'remote_browser') {
                  Browse {{ currentProvider.displayName }} folders and select files to map.
                } @else {
                  Paste {{ currentProvider.displayName }} links to map and queue.
                }
              </span>
              <button hlmBtn type="button" variant="outline" [disabled]="submitting()" (click)="close()">
                Cancel
              </button>
            } @else if (step() === 'anchor') {
              <span class="text-xs text-muted-foreground">
                @if (selectedStream(); as sel) {
                  Selected: <strong class="text-foreground">{{ sel.resolution || 'HTTP' }}</strong>
                  @if (sel.sizeBytes) { · {{ formatFileSize(sel.sizeBytes) }} }
                } @else {
                  Select a playable HTTP stream
                }
              </span>
              <div class="flex flex-wrap gap-2">
                <button hlmBtn type="button" variant="outline" [disabled]="submitting()" (click)="close()">
                  Cancel
                </button>
                @if (isMultiEpisode()) {
                  @if (hasAnyBatchRows()) {
                    <button hlmBtn type="button" variant="secondary" (click)="step.set('review')">
                      Review Table
                    </button>
                  }
                  <button
                    hlmBtn
                    type="button"
                    [disabled]="!canProceedAnchor() || matchingBatch()"
                    (click)="matchCurrentSeason()"
                  >
                    <ng-icon name="lucideRefreshCw" size="14" [class.animate-spin]="matchingBatch()" />
                    {{ matchingBatch() ? 'Matching...' : 'Match ' + currentSeasonEpisodes().length + ' Episodes' }}
                  </button>
                } @else {
                  <button
                    hlmBtn
                    type="button"
                    [disabled]="!canSubmitSingle() || submitting()"
                    (click)="submitSingle()"
                  >
                    <ng-icon name="lucideDownload" size="15" />
                    {{ submitting() ? 'Queueing...' : ctx.requestId ? 'Fulfill & Queue' : 'Queue Download' }}
                  </button>
                }
              </div>
            } @else {
              <button
                hlmBtn
                type="button"
                variant="outline"
                [disabled]="submitting()"
                (click)="step.set('anchor')"
              >
                ← Change Anchor
              </button>
              <div class="flex flex-wrap gap-2">
                <button hlmBtn type="button" variant="outline" [disabled]="submitting()" (click)="close()">
                  Cancel
                </button>
                <button
                  hlmBtn
                  type="button"
                  [disabled]="!canSubmitBatch() || submitting()"
                  (click)="submitBatch()"
                >
                  <ng-icon name="lucideCheck" size="15" />
                  {{
                    submitting()
                      ? 'Applying...'
                      : 'Apply (' + batchDownloadCount() + ' Download' + (batchExternalCount() > 0 ? ' · ' + batchExternalCount() + ' Ext' : '') + (batchDeclineCount() > 0 ? ' · ' + batchDeclineCount() + ' Reject' : '') + ')'
                  }}
                </button>
              </div>
            }
          </div>
        </div>
      </div>

      <!-- Interactive Multi-Mount Folder Browser -->
      <app-folder-browser
        [open]="folderBrowserOpen()"
        [initialPath]="destinationDir()"
        [presetRoots]="settings()?.libraryRoots ?? []"
        (closed)="folderBrowserOpen.set(false)"
        (selected)="selectDestinationDir($event)"
      />

      <!-- Reactive 409 DESTINATION_EXISTS Collision Modal -->
      @if (collisionModalMessage()) {
        <div
          class="fixed inset-0 z-[70] flex items-end justify-center bg-black/70 backdrop-blur-xs sm:items-center sm:p-4"
          (click)="collisionModalMessage.set(null)"
        >
          <div
            class="flex w-full max-w-md flex-col overflow-hidden rounded-t-2xl border border-border bg-card pb-safe shadow-2xl sm:rounded-2xl sm:pb-0"
            role="dialog"
            aria-modal="true"
            aria-label="Destination Already Exists"
            (click)="$event.stopPropagation()"
          >
            <div class="mx-auto mt-2 h-1 w-10 rounded-full bg-muted-foreground/30 sm:hidden"></div>
            <div class="flex items-center justify-between border-b border-border px-5 py-3.5">
              <h3 class="text-base font-semibold text-foreground">Destination File Exists (409)</h3>
              <button
                hlmBtn
                type="button"
                variant="ghost"
                size="icon"
                aria-label="Close collision modal"
                (click)="collisionModalMessage.set(null)"
              >
                <ng-icon name="lucideX" size="16" />
              </button>
            </div>
            <div class="space-y-3 p-5 text-sm text-muted-foreground">
              <p>{{ collisionModalMessage() }}</p>
              <p class="text-xs">
                No-clobber protection prevents overwriting existing media files automatically. Choose how to resolve this conflict:
              </p>
            </div>
            <div class="flex flex-col gap-2 border-t border-border p-4 sm:flex-row sm:justify-end">
              <button
                hlmBtn
                type="button"
                variant="outline"
                (click)="resolveCollisionWithFolder()"
              >
                Pick Another Folder
              </button>
              <button
                hlmBtn
                type="button"
                variant="secondary"
                (click)="resolveCollisionAndRetry('suffix')"
              >
                Keep Both (Suffix)
              </button>
              <button
                hlmBtn
                type="button"
                variant="destructive"
                (click)="resolveCollisionAndRetry('overwrite')"
              >
                Overwrite Existing
              </button>
            </div>
          </div>
        </div>
      }
    }
  `,
})
export class SourcePickerComponent {
  private readonly api = inject(ApiService);
  private readonly auth = inject(AuthService);
  private readonly store = inject(DownloadsStoreService);
  private readonly toast = inject(ToastService);

  readonly context = input<SourcePickerContext | null>(null);
  readonly closed = output<void>();
  readonly completed = output<void>();

  protected readonly resolutionChoices = SOURCE_PICKER_RESOLUTIONS;

  protected readonly providers = signal<FulfillmentProviderDTO[]>([]);
  protected readonly loadingProviders = signal<boolean>(false);
  protected readonly providersError = signal<string | null>(null);
  protected readonly activeProviderId = signal<string | null>(null);
  protected readonly externalCandidates = signal<ExternalSourceCandidate[] | null>(null);
  protected readonly step = signal<'anchor' | 'review'>('anchor');
  protected readonly settings = signal<PublicSettings | null>(null);
  protected readonly detectedRoots = signal<MediaRootInfo[]>([]);

  protected readonly availableProviders = computed<FulfillmentProviderDTO[]>(() =>
    sortProvidersByOrder(this.providers()).filter((p) => p.enabled && p.configured),
  );

  protected readonly activeProvider = computed<FulfillmentProviderDTO | null>(() => {
    const available = this.availableProviders();
    if (available.length === 0) return null;
    const selectedId = this.activeProviderId();
    if (selectedId) {
      const matched = available.find((p) => p.id === selectedId);
      if (matched) return matched;
    }
    return available[0] ?? null;
  });

  protected readonly activeSeason = signal<number>(1);
  protected readonly anchorEpisodeBySeason = signal<Record<number, number>>({});
  protected readonly batchRowsBySeason = signal<Record<number, BatchReviewRow[]>>({});

  protected readonly allStreams = signal<ParsedStreamDTO[]>([]);
  protected readonly loadingStreams = signal<boolean>(false);
  protected readonly streamsError = signal<string | null>(null);

  protected readonly cachedOnly = signal<boolean>(true);
  protected readonly resFilter = signal<SourcePickerResolution>('all');
  protected readonly streamQuery = signal<string>('');
  protected readonly sortOrder = signal<StreamSortOrder>('addon');
  protected readonly streamVisibleLimit = signal<number>(SOURCE_PICKER_BATCH_SIZE);
  protected readonly selectedStreamId = signal<string | null>(null);
  protected readonly rawOpenId = signal<string | null>(null);
  protected readonly allowUncached = signal<boolean>(false);

  protected readonly destinationDir = signal<string>('');
  protected readonly rememberedDestinationDir = signal<string | null>(null);
  protected readonly useJellyfinNaming = signal<boolean>(true);
  protected readonly smartNaming = signal<boolean>(true);
  protected readonly collisionPolicy = signal<CollisionPolicy>('error');
  protected readonly pathPreview = signal<PreviewPathResponse | null>(null);
  protected readonly previewLoading = signal<boolean>(false);
  protected readonly folderBrowserOpen = signal<boolean>(false);

  protected readonly matchingBatch = signal<boolean>(false);
  protected readonly submitting = signal<boolean>(false);
  protected readonly submitError = signal<string | null>(null);
  protected readonly collisionModalMessage = signal<string | null>(null);
  protected readonly lastSubmitMode = signal<'single' | 'batch' | 'external'>('single');
  private lastExternalPlan: ExternalMapperSubmissionPlan | null = null;
  protected readonly fallbackReason = signal<string>('');
  protected readonly triggerJellyfinRefresh = signal<boolean>(false);

  // Optional subtitle attachment state (Step 1 single & Step 2 batch)
  protected readonly subtitlesPanelOpen = signal<boolean>(false);
  protected readonly subSelectedLanguages = signal<string[]>(['en', 'zh-cn', 'zh-tw']);
  protected readonly subSearchQuery = signal<string>('');
  protected readonly subMatchImdb = signal<boolean>(true);
  protected readonly subSearching = signal<boolean>(false);
  protected readonly subHasSearched = signal<boolean>(false);
  protected readonly subSearchError = signal<string | null>(null);
  protected readonly subSearchResults = signal<SubtitleCandidateDTO[]>([]);
  protected readonly selectedSingleSubtitles = signal<SubtitleCandidateDTO[]>([]);

  protected readonly batchSubtitleEnabled = signal<boolean>(false);
  protected readonly batchSubReleaseHint = signal<string>('');
  protected readonly batchSubMatchImdb = signal<boolean>(true);
  protected readonly batchSubMatching = signal<boolean>(false);
  protected readonly batchSubError = signal<string | null>(null);
  protected readonly batchSubRows = signal<BatchSubtitleRow[]>([]);
  protected readonly batchSubMatchedLanguages = signal<string[]>([]);
  protected readonly batchSubQuota = signal<SubtitleQuotaInfo | null>(null);

  private activeContextKey: string | null = null;
  private contextInitSeq = 0;
  private streamsReqSeq = 0;
  private loadedStreamsKey: string | null = null;
  private previewReqSeq = 0;
  private prefsSaveSeq = 0;
  private subSearchSeq = 0;
  private userEditedPrefFields = new Set<SourcePickerPreferenceField>();

  protected readonly seasonGroups = computed(() => {
    const ctx = this.context();
    if (!ctx || ctx.mediaType !== 'series' || ctx.episodes.length === 0) {
      return [] as Array<{ season: number; episodes: BatchEpisodeSelection[] }>;
    }
    const map = groupSelectionsBySeason(ctx.episodes);
    return [...map.entries()].map(([season, episodes]) => ({ season, episodes }));
  });

  protected readonly isMultiEpisode = computed(() => {
    const ctx = this.context();
    return Boolean(ctx && ctx.mediaType === 'series' && ctx.episodes.length > 1);
  });

  protected readonly currentSeasonEpisodes = computed(() => {
    const season = this.activeSeason();
    return this.seasonGroups().find((g) => g.season === season)?.episodes ?? [];
  });

  protected readonly currentAnchorEpisode = computed<number | null>(() => {
    const ctx = this.context();
    if (!ctx || ctx.mediaType !== 'series') return null;
    if (ctx.episodes.length === 1) return ctx.episodes[0].episode;
    const season = this.activeSeason();
    const mapped = this.anchorEpisodeBySeason()[season];
    if (typeof mapped === 'number') return mapped;
    return this.currentSeasonEpisodes()[0]?.episode ?? null;
  });

  protected readonly playableStreamCount = computed(
    () => this.allStreams().filter((s) => s.playable && Boolean(s.url)).length,
  );

  protected readonly filteredStreams = computed(() =>
    filterAndSortStreams(this.allStreams(), {
      resolution: this.resFilter(),
      cachedOnly: this.cachedOnly(),
      query: this.streamQuery(),
      sort: this.sortOrder(),
    }),
  );

  protected readonly streamBatch = computed(() =>
    sliceVisibleStreams(
      this.filteredStreams(),
      this.streamVisibleLimit(),
      SOURCE_PICKER_BATCH_SIZE,
    ),
  );

  protected readonly visibleStreams = computed(() => this.streamBatch().items);

  protected readonly selectedStream = computed(() => {
    const id = this.selectedStreamId();
    if (!id) return null;
    return this.allStreams().find((s) => s.id === id) ?? null;
  });

  protected readonly anchorRequiresUncachedGate = computed(() =>
    requiresUncachedConfirmation(this.selectedStream()),
  );

  protected readonly rootPresets = computed<LibraryRootSetting[]>(() => {
    const configured = this.settings()?.libraryRoots ?? [];
    if (configured.length > 0) return configured;
    return this.detectedRoots().map((root, idx) => ({
      id: `root-${idx}`,
      label: root.path.split('/').filter(Boolean).pop() ?? root.path,
      containerPath: root.path,
    }));
  });

  protected readonly allBatchRows = computed<BatchReviewRow[]>(() => {
    const bySeason = this.batchRowsBySeason();
    const rows: BatchReviewRow[] = [];
    for (const grp of this.seasonGroups()) {
      const seasonRows = bySeason[grp.season];
      if (seasonRows && seasonRows.length > 0) {
        rows.push(...seasonRows);
      } else {
        for (const ep of grp.episodes) {
          rows.push({
            season: ep.season,
            episode: ep.episode,
            episodeTitle: ep.episodeTitle?.trim() || `Episode ${ep.episode}`,
            requestItemId: ep.requestItemId,
            confidence: 'none',
            selectedStream: null,
            alternatives: [],
            action: 'pending',
            note: '',
            reason: '',
          });
        }
      }
    }
    return rows;
  });

  protected readonly hasAnyBatchRows = computed(
    () => Object.keys(this.batchRowsBySeason()).length > 0,
  );

  protected readonly batchDownloadCount = computed(
    () => this.allBatchRows().filter((r) => r.action === 'download' && Boolean(r.selectedStream?.url)).length,
  );

  protected readonly batchExternalCount = computed(
    () => this.allBatchRows().filter((r) => r.action === 'external').length,
  );

  protected readonly batchDeclineCount = computed(
    () => this.allBatchRows().filter((r) => r.action === 'decline').length,
  );

  protected readonly batchHasUncachedDownload = computed(() =>
    this.allBatchRows().some(
      (r) => r.action === 'download' && requiresUncachedConfirmation(r.selectedStream),
    ),
  );

  protected readonly hasOpensubtitlesConfigured = computed(() =>
    Boolean(this.settings()?.hasOpensubtitlesApiKey),
  );

  protected readonly subLanguageChoices = computed(() =>
    resolveAvailableLanguageChoices(
      this.settings()?.subtitlePreferredLanguages,
      this.subSelectedLanguages(),
    ),
  );

  protected readonly activeBatchSubRows = computed<BatchSubtitleRow[]>(() => {
    const downloadableKeys = new Set(
      this.allBatchRows()
        .filter((row) => row.action === 'download' && Boolean(row.selectedStream?.url))
        .map((row) => `${row.season}:${row.episode}`),
    );
    return this.batchSubRows().filter((row) =>
      downloadableKeys.has(`${row.season}:${row.episode}`),
    );
  });

  protected readonly selectedBatchSubtitleCount = computed(() =>
    countBatchSelectedSubtitles(this.activeBatchSubRows(), this.batchSubMatchedLanguages()),
  );

  protected readonly batchSubQuotaGuard = computed(() =>
    evaluateSubtitleQuotaGuard(this.selectedBatchSubtitleCount(), this.batchSubQuota()),
  );

  protected readonly canProceedAnchor = computed(() => {
    const stream = this.selectedStream();
    if (!stream || !stream.playable || !stream.url) return false;
    if (this.anchorRequiresUncachedGate() && !this.allowUncached()) return false;
    return true;
  });

  protected readonly canSubmitSingle = computed(() => {
    if (!this.canProceedAnchor()) return false;
    if (!this.destinationDir().trim()) return false;
    if (this.pathPreview()?.collision && this.collisionPolicy() === 'error') return false;
    return true;
  });

  protected readonly canSubmitBatch = computed(() => {
    const ctx = this.context();
    if (!ctx) return false;
    const rows = this.allBatchRows();
    if (rows.length === 0) return false;
    if (this.batchHasUncachedDownload() && !this.allowUncached()) return false;

    const dlCount = this.batchDownloadCount();
    if (dlCount > 0 && !this.destinationDir().trim()) return false;

    if (!ctx.requestId && dlCount === 0) return false;

    for (const row of rows) {
      if (row.action === 'download' && !row.selectedStream?.url) return false;
      if (row.action === 'decline' && row.reason.trim().length === 0) return false;
    }

    return true;
  });

  constructor() {
    effect(() => {
      const ctx = this.context();
      if (!ctx) {
        this.activeContextKey = null;
        this.contextInitSeq += 1;
        return;
      }

      const key = `${ctx.mediaType}:${ctx.imdbId}:${ctx.requestId ?? 'direct'}:${ctx.episodes.map((e) => `${e.season}:${e.episode}:${e.requestItemId ?? ''}`).join(',')}`;
      if (key === this.activeContextKey) {
        return;
      }
      this.activeContextKey = key;
      void this.initializeForContext(ctx);
    });
  }

  protected formatEp(season: number, episode: number): string {
    return formatEpisodeCode(season, episode);
  }

  protected formatFileSize(bytes: number | null | undefined): string {
    return formatBytes(bytes);
  }

  protected formatUnsupported(reason: ParsedStreamDTO['unsupportedReason']): string {
    return formatUnsupportedReason(reason);
  }

  protected formatAudioSummary(stream: ParsedStreamDTO): string | null {
    return formatStreamAudioSummary(stream);
  }

  protected formatMetadataSummary(stream: ParsedStreamDTO): string | null {
    return formatStreamMetadataSummary(stream);
  }

  protected formatSubLang(code: string): string {
    return formatSubtitleLanguageCode(code);
  }

  protected subLanguageName(code: string): string {
    return getSubtitleLanguageName(code);
  }

  protected subCandidateKey(cand: SubtitleCandidateDTO): string {
    return candidateSelectionKey(cand);
  }

  protected isSingleSubSelected(cand: SubtitleCandidateDTO): boolean {
    const key = candidateSelectionKey(cand);
    return this.selectedSingleSubtitles().some((item) => candidateSelectionKey(item) === key);
  }

  protected batchSubAlternatives(row: BatchSubtitleRow, lang: string): SubtitleCandidateDTO[] {
    return getAlternativesForLanguage(row, lang);
  }

  protected batchEpisodeSubtitleCodes(season: number, episode: number): string[] {
    if (!this.batchSubtitleEnabled()) return [];
    const matchedLangs = this.batchSubMatchedLanguages();
    if (matchedLangs.length === 0) return [];
    const row = this.activeBatchSubRows().find(
      (item) => item.season === season && item.episode === episode,
    );
    if (!row) return [];
    const codes: string[] = [];
    for (const lang of matchedLangs) {
      if (row.selectedByLanguage[lang]) {
        codes.push(formatSubtitleLanguageCode(lang));
      }
    }
    return codes;
  }

  protected toggleSubtitlesPanel(): void {
    const next = !this.subtitlesPanelOpen();
    this.subtitlesPanelOpen.set(next);
    if (
      next &&
      !this.isMultiEpisode() &&
      this.hasOpensubtitlesConfigured() &&
      !this.subHasSearched() &&
      !this.subSearching()
    ) {
      void this.searchSingleSubtitles();
    }
  }

  protected toggleSubLanguage(code: string): void {
    this.subSelectedLanguages.update((prev) => toggleSubtitleLanguageSelection(prev, code));
    this.subSearchError.set(null);
    this.batchSubError.set(null);
  }

  protected toggleSingleSubtitle(cand: SubtitleCandidateDTO): void {
    this.selectedSingleSubtitles.update((prev) =>
      toggleSubtitleCandidateSelection(prev, cand, MAX_ATTACHED_SUBTITLES_PER_DOWNLOAD),
    );
  }

  protected onBatchSubtitleToggle(enabled: boolean): void {
    this.batchSubtitleEnabled.set(enabled);
    this.batchSubError.set(null);
    if (!enabled) {
      this.batchSubRows.set([]);
      this.batchSubMatchedLanguages.set([]);
    }
  }

  protected swapBatchSubtitle(rowKey: string, language: string, providerFileId: string): void {
    this.batchSubRows.update((rows) =>
      swapBatchSubtitleSelection(rows, rowKey, language, providerFileId),
    );
  }

  protected async searchSingleSubtitles(): Promise<void> {
    const ctx = this.context();
    if (!ctx || !this.hasOpensubtitlesConfigured()) return;

    const validationError = validateSubtitleSearchInput({
      matchImdb: this.subMatchImdb(),
      imdbId: ctx.imdbId,
      query: this.subSearchQuery(),
      languages: this.subSelectedLanguages(),
    });
    if (validationError) {
      this.subSearchError.set(validationError);
      return;
    }

    const seq = ++this.subSearchSeq;
    this.subSearching.set(true);
    this.subSearchError.set(null);

    try {
      const ep = ctx.mediaType === 'series' ? ctx.episodes[0] : null;
      const payload = buildSubtitleSearchPayload({
        mediaType: ctx.mediaType,
        imdbId: ctx.imdbId,
        season: ep ? ep.season : null,
        episode: ep ? ep.episode : null,
        query: this.subSearchQuery(),
        matchImdb: this.subMatchImdb(),
        languages: this.subSelectedLanguages(),
        videoFilename: this.selectedStream()?.filename ?? null,
      });

      const res = await this.api.post<SubtitleSearchResponse>('/api/subtitles/search', payload);
      if (seq !== this.subSearchSeq) return;
      this.subSearchResults.set(res.results);
      this.subHasSearched.set(true);
    } catch (err) {
      if (seq !== this.subSearchSeq) return;
      this.subSearchResults.set([]);
      this.subHasSearched.set(true);
      this.subSearchError.set(
        err instanceof ApiError ? err.message : 'Subtitle search failed.',
      );
    } finally {
      if (seq === this.subSearchSeq) {
        this.subSearching.set(false);
      }
    }
  }

  protected async runBatchSubtitleMatch(): Promise<void> {
    const ctx = this.context();
    if (!ctx || !this.hasOpensubtitlesConfigured() || this.batchSubMatching()) return;

    const downloadableRows = this.allBatchRows().filter(
      (row) => row.action === 'download' && Boolean(row.selectedStream?.url),
    );

    const validationError = validateBatchSubtitleMatchInput({
      imdbId: ctx.imdbId,
      languages: this.subSelectedLanguages(),
      matchImdb: this.batchSubMatchImdb(),
      releaseHint: this.batchSubReleaseHint(),
      episodesCount: downloadableRows.length,
    });
    if (validationError) {
      this.batchSubError.set(validationError);
      return;
    }

    // Group downloadable rows by season since POST /api/subtitles/batch-match is per-season
    const bySeason = new Map<number, BatchSubtitleEpisodeDescriptor[]>();
    for (const row of downloadableRows) {
      const list = bySeason.get(row.season) ?? [];
      list.push({
        season: row.season,
        episode: row.episode,
        episodeTitle: row.episodeTitle,
        videoFilename: row.selectedStream?.filename ?? null,
      });
      bySeason.set(row.season, list);
    }

    this.batchSubMatching.set(true);
    this.batchSubError.set(null);

    try {
      const combinedRows: BatchSubtitleRow[] = [];
      let matchedLangs: string[] = [];
      let latestQuota: SubtitleQuotaInfo | null = null;

      for (const [season, descriptors] of bySeason.entries()) {
        const payload = buildBatchSubtitleMatchPayload({
          imdbId: ctx.imdbId,
          season,
          languages: this.subSelectedLanguages(),
          releaseHint: this.batchSubReleaseHint(),
          matchImdb: this.batchSubMatchImdb(),
          episodes: descriptors,
        });
        const res = await this.api.post<BatchSubtitleMatchResponse>(
          '/api/subtitles/batch-match',
          payload,
        );
        matchedLangs = res.languages;
        latestQuota = res.quota;
        combinedRows.push(...createBatchSubtitleRows(descriptors, res));
      }

      this.batchSubMatchedLanguages.set(matchedLangs);
      this.batchSubQuota.set(latestQuota);
      this.batchSubRows.set(combinedRows);
    } catch (err) {
      this.batchSubError.set(
        err instanceof ApiError ? err.message : 'Batch subtitle matching failed.',
      );
    } finally {
      this.batchSubMatching.set(false);
    }
  }

  protected matchedCountForSeason(season: number): number {
    const rows = this.batchRowsBySeason()[season];
    if (!rows) return 0;
    return rows.filter((r) => r.action === 'download' && Boolean(r.selectedStream)).length;
  }

  protected providerIcon(provider: FulfillmentProviderDTO): string {
    return resolveProviderIconName(provider.icon);
  }

  protected selectProviderTab(providerId: string): void {
    if (this.submitting() || this.activeProvider()?.id === providerId) return;
    const next = this.availableProviders().find((p) => p.id === providerId);
    if (!next) return;
    this.activeProviderId.set(next.id);
    this.externalCandidates.set(null);
    this.lastExternalPlan = null;
    this.submitError.set(null);
    this.collisionModalMessage.set(null);
    if (next.uiKind === 'stream_search') {
      void this.ensureAnchorStreamsLoadedIfNeeded();
    }
  }

  protected async reloadProviders(): Promise<void> {
    const initSeq = this.contextInitSeq;
    this.loadingProviders.set(true);
    this.providersError.set(null);
    try {
      const res = await this.api.get<ProvidersResponse>('/api/providers');
      if (initSeq !== this.contextInitSeq) return;
      this.providers.set(sortProvidersByOrder(res.providers ?? []));
      const first = this.availableProviders()[0] ?? null;
      this.activeProviderId.set(first?.id ?? null);
      this.loadingProviders.set(false);
      await this.ensureAnchorStreamsLoadedIfNeeded();
    } catch (err) {
      if (initSeq !== this.contextInitSeq) return;
      this.providers.set([]);
      this.activeProviderId.set(null);
      this.providersError.set(
        err instanceof ApiError ? err.message : 'Unable to load fulfillment providers.',
      );
      this.loadingProviders.set(false);
    }
  }

  protected onExternalFilesSelected(candidates: ExternalSourceCandidate[]): void {
    this.externalCandidates.set(candidates);
    this.submitError.set(null);
  }

  protected clearExternalCandidates(): void {
    this.externalCandidates.set(null);
    this.lastExternalPlan = null;
    this.submitError.set(null);
  }

  protected async submitExternalPlan(plan: ExternalMapperSubmissionPlan): Promise<void> {
    const ctx = this.context();
    if (!ctx || this.submitting()) return;
    if (plan.errors.length > 0 || plan.counts.actionableTotal === 0) {
      this.submitError.set(plan.errors[0] ?? 'Nothing selected to submit.');
      return;
    }

    this.lastSubmitMode.set('external');
    const workingPlan: ExternalMapperSubmissionPlan = {
      fulfillPayload: plan.fulfillPayload
        ? {
            ...plan.fulfillPayload,
            dispositions: plan.fulfillPayload.dispositions.map((d) => ({
              ...d,
              ...(d.destination ? { destination: { ...d.destination } } : {}),
            })),
          }
        : null,
      directDownloads: plan.directDownloads.map((item) => ({ ...item })),
      standaloneSubtitlesRequest: plan.standaloneSubtitlesRequest
        ? { ...plan.standaloneSubtitlesRequest, items: [...plan.standaloneSubtitlesRequest.items] }
        : null,
      counts: { ...plan.counts },
      errors: [...plan.errors],
    };
    this.lastExternalPlan = workingPlan;
    this.submitting.set(true);
    this.submitError.set(null);

    try {
      const allWarnings: SubtitleWarningDTO[] = [];
      let queuedDownloadsCount = 0;
      let savedStandaloneSubsCount = 0;
      let failedStandaloneSubsCount = 0;
      let touchedRequests = false;

      if (workingPlan.fulfillPayload && ctx.requestId) {
        const res = await this.api.post<FulfillRequestResponse>(
          `/api/requests/${ctx.requestId}/fulfill`,
          workingPlan.fulfillPayload,
          { headers: { 'Idempotency-Key': createIdempotencyKey('fulfill') } },
        );
        workingPlan.fulfillPayload = null;
        this.store.upsertRequest(res.request);
        queuedDownloadsCount += res.queuedDownloads.length;
        touchedRequests = true;
        if (res.subtitleWarnings?.length) {
          allWarnings.push(...res.subtitleWarnings);
        }
      }

      if (workingPlan.directDownloads.length > 0) {
        const chunks = chunkArray(workingPlan.directDownloads, MAX_DIRECT_DOWNLOAD_BATCH);
        for (let i = 0; i < chunks.length; i++) {
          const chunk = chunks[i]!;
          if (chunk.length === 1 && chunks.length === 1) {
            const singleRes = await this.api.post<DownloadResponse>('/api/downloads', chunk[0]);
            workingPlan.directDownloads = workingPlan.directDownloads.slice(chunk.length);
            this.store.upsertDownload(singleRes.download);
            queuedDownloadsCount += 1;
            if (singleRes.request) {
              this.store.upsertRequest(singleRes.request);
              touchedRequests = true;
            } else if (singleRes.download.requestId != null) {
              touchedRequests = true;
            }
            if (singleRes.subtitleWarnings?.length) {
              allWarnings.push(...singleRes.subtitleWarnings);
            }
          } else {
            const batchRes = await this.api.post<BatchDownloadResponse>('/api/downloads', {
              items: chunk,
            });
            workingPlan.directDownloads = workingPlan.directDownloads.slice(chunk.length);
            for (const dl of batchRes.downloads) {
              this.store.upsertDownload(dl);
            }
            queuedDownloadsCount += batchRes.downloads.length;
            for (const req of batchRes.requests ?? []) {
              this.store.upsertRequest(req);
              touchedRequests = true;
            }
            if (batchRes.downloads.some((d) => d.requestId != null)) {
              touchedRequests = true;
            }
            if (batchRes.subtitleWarnings?.length) {
              allWarnings.push(...batchRes.subtitleWarnings);
            }
          }
        }
      }

      if (workingPlan.standaloneSubtitlesRequest) {
        const subReqBase = workingPlan.standaloneSubtitlesRequest;
        const subChunks = chunkArray(subReqBase.items, MAX_STANDALONE_SUBTITLE_BATCH);
        let remainingItems = [...subReqBase.items];
        for (const subChunk of subChunks) {
          const subRes = await this.api.post<StandaloneExternalSubtitlesResponse>(
            '/api/external/subtitles',
            {
              ...subReqBase,
              items: subChunk,
            },
          );
          remainingItems = remainingItems.slice(subChunk.length);
          workingPlan.standaloneSubtitlesRequest =
            remainingItems.length > 0 ? { ...subReqBase, items: remainingItems } : null;
          for (const item of subRes.results) {
            if (item.status === 'saved') savedStandaloneSubsCount += 1;
            else failedStandaloneSubsCount += 1;
          }
          if (subRes.warnings?.length) {
            allWarnings.push(...subRes.warnings);
          }
        }
      }

      if (queuedDownloadsCount > 0) {
        void this.store.refreshDownloads();
      }
      if (touchedRequests) {
        void this.store.refreshRequests();
      }

      const summaryParts: string[] = [];
      if (queuedDownloadsCount > 0) {
        summaryParts.push(
          `Queued ${queuedDownloadsCount} download${queuedDownloadsCount === 1 ? '' : 's'}`,
        );
      }
      if (savedStandaloneSubsCount > 0) {
        summaryParts.push(
          `Installed ${savedStandaloneSubsCount} subtitle${savedStandaloneSubsCount === 1 ? '' : 's'}`,
        );
      }
      if (summaryParts.length > 0) {
        this.toast.success(
          summaryParts.join(' · '),
          failedStandaloneSubsCount > 0
            ? `${failedStandaloneSubsCount} standalone subtitle(s) failed`
            : undefined,
        );
      } else if (failedStandaloneSubsCount > 0) {
        this.toast.warning(
          `Standalone subtitle install finished with ${failedStandaloneSubsCount} failure${failedStandaloneSubsCount === 1 ? '' : 's'}`,
        );
      }

      this.notifySubtitleWarnings(allWarnings);
      this.lastExternalPlan = null;
      this.completed.emit();
      this.closed.emit();
    } catch (err) {
      this.handleSubmitError(err);
    } finally {
      this.submitting.set(false);
    }
  }

  protected close(): void {
    if (this.submitting()) return;
    this.collisionModalMessage.set(null);
    this.folderBrowserOpen.set(false);
    this.closed.emit();
  }

  protected selectStream(stream: ParsedStreamDTO): void {
    if (!stream.playable || !stream.url) return;
    this.selectedStreamId.set(stream.id);
    if (!requiresUncachedConfirmation(stream)) {
      this.allowUncached.set(false);
    }
    this.submitError.set(null);
    void this.refreshPathPreview();
  }

  protected onStreamQueryChange(value: string): void {
    this.streamQuery.set(value);
    this.streamVisibleLimit.set(SOURCE_PICKER_BATCH_SIZE);
  }

  protected onCachedOnlyChange(enabled: boolean): void {
    this.userEditedPrefFields.add('cachedOnly');
    this.cachedOnly.set(enabled);
    this.streamVisibleLimit.set(SOURCE_PICKER_BATCH_SIZE);
    this.persistSourcePickerPreferences();
  }

  protected onResFilterChange(resolution: SourcePickerResolution): void {
    this.userEditedPrefFields.add('resolution');
    this.resFilter.set(resolution);
    this.streamVisibleLimit.set(SOURCE_PICKER_BATCH_SIZE);
    this.persistSourcePickerPreferences();
  }

  protected onSortOrderChange(sort: StreamSortOrder): void {
    this.userEditedPrefFields.add('sortOrder');
    this.sortOrder.set(sort);
    this.streamVisibleLimit.set(SOURCE_PICKER_BATCH_SIZE);
    this.persistSourcePickerPreferences();
  }

  protected showMoreStreams(): void {
    this.streamVisibleLimit.set(
      nextStreamBatchLimit(
        this.streamVisibleLimit(),
        this.filteredStreams().length,
        SOURCE_PICKER_BATCH_SIZE,
      ),
    );
  }

  protected toggleRawDetails(id: string): void {
    this.rawOpenId.set(this.rawOpenId() === id ? null : id);
  }

  protected switchSeason(season: number): void {
    if (this.activeSeason() === season) return;
    this.activeSeason.set(season);
    this.step.set('anchor');
    this.streamVisibleLimit.set(SOURCE_PICKER_BATCH_SIZE);
    this.selectedStreamId.set(null);
    this.rawOpenId.set(null);
    this.allowUncached.set(false);
    this.loadedStreamsKey = null;
    void this.loadAnchorStreams();
    void this.refreshPathPreview();
  }

  protected changeAnchorEpisode(episode: number): void {
    const season = this.activeSeason();
    this.anchorEpisodeBySeason.update((prev) => ({ ...prev, [season]: episode }));
    this.streamVisibleLimit.set(SOURCE_PICKER_BATCH_SIZE);
    this.selectedStreamId.set(null);
    this.rawOpenId.set(null);
    this.allowUncached.set(false);
    this.loadedStreamsKey = null;
    void this.loadAnchorStreams();
    void this.refreshPathPreview();
  }

  protected selectDestinationDir(path: string): void {
    this.destinationDir.set(path);
    this.collisionPolicy.set('error');
    this.submitError.set(null);
    void this.refreshPathPreview();
  }

  protected onNamingToggle(enabled: boolean): void {
    this.useJellyfinNaming.set(enabled);
    this.collisionPolicy.set('error');
    void this.refreshPathPreview();
  }

  protected onSmartNamingToggle(enabled: boolean): void {
    this.smartNaming.set(enabled);
    this.collisionPolicy.set('error');
    void this.refreshPathPreview();
  }

  protected setCollisionPolicy(policy: CollisionPolicy): void {
    this.collisionPolicy.set(policy);
    this.submitError.set(null);
    void this.refreshPathPreview();
  }

  private currentStreamTargetKey(): string | null {
    const ctx = this.context();
    if (!ctx) return null;
    const stremioId =
      ctx.mediaType === 'series'
        ? `${ctx.imdbId}:${this.activeSeason()}:${this.currentAnchorEpisode() ?? 1}`
        : ctx.imdbId;
    return `${ctx.mediaType}:${stremioId}`;
  }

  private async ensureAnchorStreamsLoadedIfNeeded(): Promise<void> {
    const active = this.activeProvider();
    if (!active || active.uiKind !== 'stream_search') return;
    const targetKey = this.currentStreamTargetKey();
    if (!targetKey || this.loadedStreamsKey === targetKey || this.loadingStreams()) return;
    await this.loadAnchorStreams();
  }

  protected async loadAnchorStreams(): Promise<void> {
    const ctx = this.context();
    if (!ctx) return;

    const seq = ++this.streamsReqSeq;
    const targetKey = this.currentStreamTargetKey();
    const stremioId =
      ctx.mediaType === 'series'
        ? `${ctx.imdbId}:${this.activeSeason()}:${this.currentAnchorEpisode() ?? 1}`
        : ctx.imdbId;

    this.loadingStreams.set(true);
    this.streamsError.set(null);

    try {
      const res = await this.api.get<StreamsResponse>(
        `/api/streams/${encodeURIComponent(ctx.mediaType)}/${encodeURIComponent(stremioId)}`,
      );
      if (seq !== this.streamsReqSeq) return;
      this.loadedStreamsKey = targetKey;
      this.allStreams.set(res.streams);
      this.streamVisibleLimit.set(SOURCE_PICKER_BATCH_SIZE);

      // Keep selection if still present, otherwise auto-select first visible cached playable stream if none
      const currentSel = this.selectedStreamId();
      if (!currentSel || !res.streams.some((s) => s.id === currentSel && s.playable)) {
        const firstPlayable = filterAndSortStreams(res.streams, {
          resolution: this.resFilter(),
          cachedOnly: this.cachedOnly(),
          query: this.streamQuery(),
          sort: this.sortOrder(),
        }).find((s) => s.playable && Boolean(s.url));
        this.selectedStreamId.set(firstPlayable?.id ?? null);
      }
      void this.refreshPathPreview();
    } catch (err) {
      if (seq !== this.streamsReqSeq) return;
      if (this.loadedStreamsKey === targetKey) {
        this.loadedStreamsKey = null;
      }
      this.allStreams.set([]);
      this.selectedStreamId.set(null);
      this.streamsError.set(
        err instanceof ApiError ? err.message : 'Unable to fetch streams from Stream Addon.',
      );
    } finally {
      if (seq === this.streamsReqSeq) {
        this.loadingStreams.set(false);
      }
    }
  }

  protected async matchCurrentSeason(): Promise<void> {
    const ctx = this.context();
    const anchorStream = this.selectedStream();
    const anchorEp = this.currentAnchorEpisode();
    if (!ctx || !anchorStream || anchorEp === null || this.matchingBatch()) return;

    const season = this.activeSeason();
    const seasonEps = this.currentSeasonEpisodes();
    const targetEpisodes = seasonEps
      .map((e) => e.episode)
      .filter((ep) => ep !== anchorEp);

    this.matchingBatch.set(true);
    this.submitError.set(null);

    try {
      let matchResults: BatchMatchResponse['results'] = [];
      if (targetEpisodes.length > 0) {
        const res = await this.api.post<BatchMatchResponse>('/api/streams/batch-match', {
          imdbId: ctx.imdbId,
          season,
          anchorEpisode: anchorEp,
          anchorFingerprint: anchorStream.sourceFingerprint,
          anchorBingeGroup: anchorStream.bingeGroup ?? null,
          targetEpisodes,
          preferCached: this.cachedOnly(),
        });
        matchResults = res.results;
      }

      const rows = createBatchReviewRows(
        season,
        seasonEps,
        anchorEp,
        anchorStream,
        this.allStreams(),
        matchResults,
        Boolean(ctx.requestId),
      );

      this.batchRowsBySeason.update((prev) => ({ ...prev, [season]: rows }));
      this.step.set('review');
    } catch (err) {
      this.submitError.set(
        err instanceof ApiError ? err.message : 'Batch episode matching failed.',
      );
    } finally {
      this.matchingBatch.set(false);
    }
  }

  protected showAlternativeSelect(row: BatchReviewRow): boolean {
    return shouldShowAlternativeSelector(row);
  }

  protected swapRowStream(season: number, episode: number, streamId: string): void {
    this.mutateRow(season, episode, (row) => applyAlternativeSelection(row, streamId));
  }

  protected updateRowDisposition(season: number, episode: number, action: FulfillAction): void {
    this.mutateRow(season, episode, (row) => ({
      ...row,
      action,
    }));
  }

  protected updateRowField(
    season: number,
    episode: number,
    field: 'note' | 'reason',
    value: string,
  ): void {
    this.mutateRow(season, episode, (row) => ({
      ...row,
      [field]: value,
    }));
  }

  protected async fetchStreamsForRow(season: number, episode: number): Promise<void> {
    const ctx = this.context();
    if (!ctx) return;

    this.mutateRow(season, episode, (row) => ({ ...row, loadingStreams: true, error: undefined }));
    try {
      const stremioId = `${ctx.imdbId}:${season}:${episode}`;
      const res = await this.api.get<StreamsResponse>(
        `/api/streams/series/${encodeURIComponent(stremioId)}`,
      );
      const playable = res.streams.filter((s) => s.playable && Boolean(s.url));
      const best =
        playable.find((s) => s.cacheStatus === 'cached') ??
        playable[0] ??
        null;

      this.mutateRow(season, episode, (row) => ({
        ...row,
        loadingStreams: false,
        alternatives: playable,
        selectedStream: best,
        confidence: best ? 'medium' : 'none',
        action: best ? 'download' : row.action,
        error: playable.length === 0 ? 'No playable HTTP streams returned for this episode.' : undefined,
      }));
    } catch (err) {
      this.mutateRow(season, episode, (row) => ({
        ...row,
        loadingStreams: false,
        error: err instanceof ApiError ? err.message : 'Failed to fetch streams.',
      }));
    }
  }

  protected async submitSingle(): Promise<void> {
    const ctx = this.context();
    const stream = this.selectedStream();
    if (!ctx || !stream || !stream.url || !this.canSubmitSingle() || this.submitting()) return;

    this.lastSubmitMode.set('single');
    this.submitting.set(true);
    this.submitError.set(null);

    try {
      const attachedSingleSubtitles = toSubtitleSelectionInputs(this.selectedSingleSubtitles());

      if (ctx.requestId) {
        const targetItemId = ctx.episodes[0]?.requestItemId;
        if (!targetItemId) {
          throw new Error('Request item ID is missing for fulfillment.');
        }

        const singleSeason =
          ctx.mediaType === 'series' ? (ctx.episodes[0]?.season ?? this.activeSeason()) : -1;
        const singleEpisode = ctx.mediaType === 'series' ? (ctx.episodes[0]?.episode ?? 1) : -1;
        const singleSubMap =
          attachedSingleSubtitles.length > 0
            ? new Map([[`${singleSeason}:${singleEpisode}`, attachedSingleSubtitles]])
            : undefined;

        const payload = buildFulfillRequestPayload(
          [
            {
              season: singleSeason,
              episode: singleEpisode,
              episodeTitle: ctx.episodes[0]?.episodeTitle ?? ctx.title,
              requestItemId: targetItemId,
              confidence: 'high',
              selectedStream: stream,
              alternatives: [stream],
              action: 'download',
              note: '',
              reason: '',
            },
          ],
          {
            expectedVersion: ctx.expectedVersion ?? undefined,
            destinationDir: this.destinationDir(),
            useJellyfinNaming: this.useJellyfinNaming(),
            smartNaming: ctx.mediaType === 'series' ? this.smartNaming() : undefined,
            collisionPolicy: this.collisionPolicy(),
            subtitlesByEpisode: singleSubMap,
          },
        );

        const res = await this.api.post<FulfillRequestResponse>(
          `/api/requests/${ctx.requestId}/fulfill`,
          payload,
          { headers: { 'Idempotency-Key': createIdempotencyKey('fulfill') } },
        );
        this.store.upsertRequest(res.request);
        void this.store.refreshDownloads();
        this.toast.success(`Queued download for ${ctx.title}`);
        this.notifySubtitleWarnings(res.subtitleWarnings);
      } else {
        const posterUrl =
          typeof ctx.posterUrl === 'string' && ctx.posterUrl.trim().length > 0
            ? ctx.posterUrl.trim()
            : null;
        const res = await this.api.post<DownloadResponse>('/api/downloads', {
          mediaType: ctx.mediaType,
          imdbId: ctx.imdbId,
          title: ctx.title,
          year: ctx.year,
          ...(posterUrl ? { posterUrl } : {}),
          season: ctx.mediaType === 'series' ? (ctx.episodes[0]?.season ?? this.activeSeason()) : null,
          episode: ctx.mediaType === 'series' ? (ctx.episodes[0]?.episode ?? 1) : null,
          episodeTitle: ctx.mediaType === 'series' ? (ctx.episodes[0]?.episodeTitle ?? null) : null,
          sourceUrl: stream.url,
          sourceHeaders: stream.proxyHeaders ?? null,
          sourceFingerprint: stream.sourceFingerprint as unknown as Record<string, unknown>,
          destinationBaseDir: this.destinationDir(),
          originalFilename: stream.filename ?? null,
          extension: extractFileExtension(stream.filename),
          useJellyfinNaming: this.useJellyfinNaming(),
          smartNaming: ctx.mediaType === 'series' ? this.smartNaming() : undefined,
          collisionPolicy: this.collisionPolicy(),
          expectedBytes: stream.sizeBytes ?? null,
          ...(attachedSingleSubtitles.length > 0 ? { subtitles: attachedSingleSubtitles } : {}),
        });
        this.store.upsertDownload(res.download);
        if (res.request) {
          this.store.upsertRequest(res.request);
          void this.store.refreshRequests();
        } else if (res.download.requestId != null) {
          void this.store.refreshRequests();
        }
        const toastSummary = formatSingleDirectDownloadToast(ctx.title, res);
        this.toast.success(toastSummary.message, toastSummary.detail);
        this.notifySubtitleWarnings(res.subtitleWarnings);
      }

      this.completed.emit();
      this.closed.emit();
    } catch (err) {
      this.handleSubmitError(err);
    } finally {
      this.submitting.set(false);
    }
  }

  protected async submitBatch(): Promise<void> {
    const ctx = this.context();
    if (!ctx || !this.canSubmitBatch() || this.submitting()) return;

    this.lastSubmitMode.set('batch');
    this.submitting.set(true);
    this.submitError.set(null);

    try {
      const rows = this.allBatchRows();
      const batchSubtitlesMap =
        this.batchSubtitleEnabled() && this.activeBatchSubRows().length > 0
          ? buildBatchSubtitleSelectionsMap(
              this.activeBatchSubRows(),
              this.batchSubMatchedLanguages(),
            )
          : undefined;

      if (ctx.requestId) {
        const payload = buildFulfillRequestPayload(rows, {
          expectedVersion: ctx.expectedVersion ?? undefined,
          destinationDir: this.destinationDir(),
          useJellyfinNaming: this.useJellyfinNaming(),
          smartNaming: ctx.mediaType === 'series' ? this.smartNaming() : undefined,
          collisionPolicy: this.collisionPolicy(),
          triggerJellyfinRefresh: this.batchExternalCount() > 0 ? this.triggerJellyfinRefresh() : undefined,
          subtitlesByEpisode: batchSubtitlesMap,
        });

        const res = await this.api.post<FulfillRequestResponse>(
          `/api/requests/${ctx.requestId}/fulfill`,
          payload,
          { headers: { 'Idempotency-Key': createIdempotencyKey('fulfill') } },
        );
        this.store.upsertRequest(res.request);
        void this.store.refreshDownloads();
        this.toast.success(
          `Applied fulfillment for ${ctx.title}`,
          `${res.queuedDownloads.length} download(s) queued`,
        );
        this.notifySubtitleWarnings(res.subtitleWarnings);
      } else {
        const items = buildDirectDownloadPayloads(rows, {
          mediaType: ctx.mediaType,
          imdbId: ctx.imdbId,
          title: ctx.title,
          year: ctx.year,
          posterUrl: ctx.posterUrl,
          destinationDir: this.destinationDir(),
          useJellyfinNaming: this.useJellyfinNaming(),
          smartNaming: ctx.mediaType === 'series' ? this.smartNaming() : undefined,
          collisionPolicy: this.collisionPolicy(),
          subtitlesByEpisode: batchSubtitlesMap,
        });

        if (items.length === 0) {
          this.submitError.set('Select at least one episode with a Download stream.');
          return;
        }

        const batchRes = await this.api.post<BatchDownloadResponse>('/api/downloads', { items });
        void this.store.refreshDownloads();
        const returnedRequests = batchRes.requests ?? [];
        for (const req of returnedRequests) {
          this.store.upsertRequest(req);
        }
        const hasLinkedOrTracked =
          returnedRequests.length > 0 ||
          (batchRes.downloads ?? []).some((d) => d.requestId != null);
        if (hasLinkedOrTracked) {
          void this.store.refreshRequests();
        }
        const toastSummary = formatBatchDirectDownloadToast(items.length, batchRes);
        this.toast.success(toastSummary.message, toastSummary.detail);
        this.notifySubtitleWarnings(batchRes.subtitleWarnings);
      }

      this.completed.emit();
      this.closed.emit();
    } catch (err) {
      this.handleSubmitError(err);
    } finally {
      this.submitting.set(false);
    }
  }

  protected async applyZeroSourceExternal(): Promise<void> {
    const ctx = this.context();
    if (!ctx?.requestId || this.submitting()) return;
    const itemIds = ctx.episodes
      .map((e) => e.requestItemId)
      .filter((id): id is number => typeof id === 'number');

    this.submitting.set(true);
    this.submitError.set(null);
    try {
      await this.store.fulfillExternal(ctx.requestId, {
        expectedVersion: ctx.expectedVersion ?? undefined,
        requestItemIds: itemIds.length > 0 ? itemIds : undefined,
        note: this.fallbackReason().trim() || 'Added manually to media library',
        triggerJellyfinRefresh: this.settings()?.jellyfinEnabled ?? false,
      });
      this.toast.success(`Marked ${ctx.title} as externally fulfilled`);
      this.completed.emit();
      this.closed.emit();
    } catch (err) {
      this.handleSubmitError(err);
    } finally {
      this.submitting.set(false);
    }
  }

  protected async applyZeroSourceReject(): Promise<void> {
    const ctx = this.context();
    if (!ctx?.requestId || this.submitting()) return;
    const itemIds = ctx.episodes
      .map((e) => e.requestItemId)
      .filter((id): id is number => typeof id === 'number');
    const reason = this.fallbackReason().trim() || 'No playable HTTP sources available';

    this.submitting.set(true);
    this.submitError.set(null);
    try {
      await this.store.declineRequest(ctx.requestId, {
        expectedVersion: ctx.expectedVersion ?? undefined,
        requestItemIds: itemIds.length > 0 ? itemIds : undefined,
        reason,
      });
      this.toast.info(`Rejected requested item(s) for ${ctx.title}`);
      this.completed.emit();
      this.closed.emit();
    } catch (err) {
      this.handleSubmitError(err);
    } finally {
      this.submitting.set(false);
    }
  }

  protected resolveCollisionWithFolder(): void {
    this.collisionModalMessage.set(null);
    this.folderBrowserOpen.set(true);
  }

  protected resolveCollisionAndRetry(policy: 'suffix' | 'overwrite'): void {
    this.collisionModalMessage.set(null);
    this.collisionPolicy.set(policy);
    if (this.lastSubmitMode() === 'external' && this.lastExternalPlan) {
      const updatedPlan: ExternalMapperSubmissionPlan = {
        ...this.lastExternalPlan,
        fulfillPayload: this.lastExternalPlan.fulfillPayload
          ? {
              ...this.lastExternalPlan.fulfillPayload,
              dispositions: this.lastExternalPlan.fulfillPayload.dispositions.map((d) =>
                d.destination
                  ? { ...d, destination: { ...d.destination, collisionPolicy: policy } }
                  : d,
              ),
            }
          : null,
        directDownloads: this.lastExternalPlan.directDownloads.map((item) => ({
          ...item,
          collisionPolicy: policy,
        })),
      };
      void this.submitExternalPlan(updatedPlan);
      return;
    }
    if (this.lastSubmitMode() === 'batch') {
      void this.submitBatch();
    } else {
      void this.submitSingle();
    }
  }

  private notifySubtitleWarnings(warnings?: readonly SubtitleWarningDTO[]): void {
    const summary = formatSubtitleWarningsSummary(warnings);
    if (!summary) return;
    this.toast.warning('Video queued with subtitle warnings', summary);
  }

  private handleSubmitError(err: unknown): void {
    if (err instanceof ApiError) {
      if (err.status === 409 && err.code === 'DESTINATION_EXISTS') {
        this.collisionModalMessage.set(err.message);
        return;
      }
      if (err.status === 409 && err.code === 'VERSION_CONFLICT') {
        void this.store.refreshRequests();
        this.submitError.set(
          'This request was updated elsewhere. Close and reopen the picker to apply against the latest state.',
        );
        return;
      }
      this.submitError.set(err.message);
      return;
    }

    this.submitError.set(err instanceof Error ? err.message : 'Unable to apply action.');
  }

  private mutateRow(
    season: number,
    episode: number,
    updater: (row: BatchReviewRow) => BatchReviewRow,
  ): void {
    this.batchRowsBySeason.update((prev) => {
      const existing = prev[season] ?? this.allBatchRows().filter((r) => r.season === season);
      const updated = existing.map((row) =>
        row.season === season && row.episode === episode ? updater(row) : row,
      );
      return { ...prev, [season]: updated };
    });
  }

  private currentPreferencesPayload(): UpdateSourcePickerPreferencesPayload {
    return {
      resolution: this.resFilter(),
      sortOrder: this.sortOrder(),
      cachedOnly: this.cachedOnly(),
    };
  }

  private persistSourcePickerPreferences(): void {
    const payload = this.currentPreferencesPayload();
    const userId = this.auth.user()?.id ?? null;
    writeLocalSourcePickerPreferences(userId, payload);

    const saveSeq = ++this.prefsSaveSeq;
    void this.api
      .put<SourcePickerPreferencesResponse>('/api/me/source-picker-preferences', payload)
      .then((res) => {
        if (saveSeq !== this.prefsSaveSeq) return;
        if (res?.preferences) {
          writeLocalSourcePickerPreferences(userId, {
            resolution: res.preferences.resolution,
            sortOrder: res.preferences.sortOrder,
            cachedOnly: res.preferences.cachedOnly,
          });
        }
      })
      .catch(() => {
        // Persist quietly; keep local optimistic state on transient failure
      });
  }

  private async initializeForContext(ctx: SourcePickerContext): Promise<void> {
    const initSeq = ++this.contextInitSeq;
    this.userEditedPrefFields = new Set();

    this.providers.set([]);
    this.loadingProviders.set(true);
    this.providersError.set(null);
    this.activeProviderId.set(null);
    this.loadedStreamsKey = null;
    this.externalCandidates.set(null);
    this.lastExternalPlan = null;
    this.step.set('anchor');
    this.allStreams.set([]);
    this.selectedStreamId.set(null);
    this.rawOpenId.set(null);
    this.streamQuery.set('');
    this.streamVisibleLimit.set(SOURCE_PICKER_BATCH_SIZE);
    this.allowUncached.set(false);
    this.collisionPolicy.set('error');
    this.submitError.set(null);
    this.collisionModalMessage.set(null);
    this.fallbackReason.set('');
    this.batchRowsBySeason.set({});
    this.pathPreview.set(null);
    this.rememberedDestinationDir.set(null);
    this.smartNaming.set(ctx.mediaType === 'series');
    this.subtitlesPanelOpen.set(false);
    this.subSearchQuery.set('');
    this.subMatchImdb.set(true);
    this.subSearching.set(false);
    this.subHasSearched.set(false);
    this.subSearchError.set(null);
    this.subSearchResults.set([]);
    this.selectedSingleSubtitles.set([]);
    this.batchSubtitleEnabled.set(false);
    this.batchSubReleaseHint.set('');
    this.batchSubMatchImdb.set(true);
    this.batchSubMatching.set(false);
    this.batchSubError.set(null);
    this.batchSubRows.set([]);
    this.batchSubMatchedLanguages.set([]);
    this.batchSubQuota.set(null);

    const userId = this.auth.user()?.id ?? null;
    const localPrefs = readLocalSourcePickerPreferences(userId);
    if (localPrefs) {
      this.resFilter.set(localPrefs.resolution);
      this.sortOrder.set(localPrefs.sortOrder);
      this.cachedOnly.set(localPrefs.cachedOnly);
    } else {
      this.resFilter.set('all');
      this.sortOrder.set('addon');
      this.cachedOnly.set(this.settings()?.cachedOnlyDefault ?? true);
    }

    const groups = groupSelectionsBySeason(ctx.episodes);
    const seasons = [...groups.keys()];
    if (seasons.length > 0) {
      this.activeSeason.set(seasons[0]);
      const anchors: Record<number, number> = {};
      for (const [s, eps] of groups.entries()) {
        anchors[s] = eps[0].episode;
      }
      this.anchorEpisodeBySeason.set(anchors);
    }

    await this.loadSettingsAndRoots(ctx, initSeq, localPrefs);
    if (initSeq !== this.contextInitSeq) return;
    await this.ensureAnchorStreamsLoadedIfNeeded();
  }

  private async loadSettingsAndRoots(
    ctx: SourcePickerContext,
    initSeq: number,
    localPrefs: UpdateSourcePickerPreferencesPayload | null,
  ): Promise<void> {
    try {
      const [providersRes, settingsRes, rootsRes, lastDestRes, prefsRes] = await Promise.all([
        this.api
          .get<ProvidersResponse>('/api/providers')
          .then((res) => ({ ok: true as const, res }))
          .catch((err) => ({
            ok: false as const,
            error: err instanceof ApiError ? err.message : 'Unable to load fulfillment providers.',
          })),
        this.api.get<SettingsResponse>('/api/settings').catch(() => null),
        this.api.get<MediaRootsResponse>('/api/files/roots').catch(() => ({ roots: [] })),
        this.api
          .get<LastDestinationResponse>('/api/downloads/last-destination', {
            mediaType: ctx.mediaType,
            imdbId: ctx.imdbId,
          })
          .catch(() => null),
        this.api
          .get<SourcePickerPreferencesResponse>('/api/me/source-picker-preferences')
          .catch(() => null),
      ]);

      if (initSeq !== this.contextInitSeq) return;

      if (providersRes.ok) {
        this.providers.set(sortProvidersByOrder(providersRes.res.providers ?? []));
        this.providersError.set(null);
        const firstAvailable = this.availableProviders()[0] ?? null;
        this.activeProviderId.set(firstAvailable?.id ?? null);
      } else {
        this.providers.set([]);
        this.activeProviderId.set(null);
        this.providersError.set(providersRes.error);
      }
      this.loadingProviders.set(false);

      const cachedOnlyDefault = settingsRes?.settings?.cachedOnlyDefault ?? true;
      if (settingsRes?.settings) {
        this.settings.set(settingsRes.settings);
        this.useJellyfinNaming.set(settingsRes.settings.jellyfinNamingEnabled ?? true);
        this.triggerJellyfinRefresh.set(settingsRes.settings.jellyfinEnabled ?? false);
        this.subSelectedLanguages.set(
          resolveInitialSubtitleLanguages(settingsRes.settings.subtitlePreferredLanguages),
        );
      } else {
        this.useJellyfinNaming.set(true);
      }

      const prevPrefs = this.currentPreferencesPayload();
      const mergedPrefs = resolveSourcePickerPreferencesMerge({
        local: localPrefs,
        remote: prefsRes?.preferences ?? null,
        cachedOnlyDefault,
        userEditedFields: this.userEditedPrefFields,
        current: prevPrefs,
      });
      this.resFilter.set(mergedPrefs.resolution);
      this.sortOrder.set(mergedPrefs.sortOrder);
      this.cachedOnly.set(mergedPrefs.cachedOnly);

      const userId = this.auth.user()?.id ?? null;
      if (
        (prefsRes?.preferences && !prefsRes.preferences.isDefault) ||
        localPrefs ||
        this.userEditedPrefFields.size > 0
      ) {
        writeLocalSourcePickerPreferences(userId, mergedPrefs);
      }
      if (
        this.userEditedPrefFields.size > 0 &&
        (prevPrefs.resolution !== mergedPrefs.resolution ||
          prevPrefs.sortOrder !== mergedPrefs.sortOrder ||
          prevPrefs.cachedOnly !== mergedPrefs.cachedOnly)
      ) {
        this.persistSourcePickerPreferences();
      }

      this.detectedRoots.set(rootsRes.roots);

      const remembered = lastDestRes?.lastDestination;
      if (remembered?.destinationBaseDir) {
        this.destinationDir.set(remembered.destinationBaseDir);
        this.rememberedDestinationDir.set(remembered.destinationBaseDir);
        this.useJellyfinNaming.set(remembered.useJellyfinNaming);
        if (ctx.mediaType === 'series' && typeof remembered.smartNaming === 'boolean') {
          this.smartNaming.set(remembered.smartNaming);
        }
        return;
      }

      const presets = settingsRes?.settings?.libraryRoots ?? [];
      if (presets.length > 0) {
        const hint = ctx.mediaType === 'movie' ? /movie|film/i : /tv|show|series|anime/i;
        const matched =
          presets.find((r) => hint.test(r.label) || hint.test(r.containerPath)) ?? presets[0];
        this.destinationDir.set(matched.containerPath);
      } else if (rootsRes.roots.length > 0) {
        const writable = rootsRes.roots.find((r) => r.writable) ?? rootsRes.roots[0];
        this.destinationDir.set(writable.path);
      }
    } catch {
      if (initSeq === this.contextInitSeq) {
        this.loadingProviders.set(false);
      }
      // Allow manual selection even if settings fetch fails
    }
  }

  private async refreshPathPreview(): Promise<void> {
    const ctx = this.context();
    const baseDir = this.destinationDir().trim();
    if (!ctx || !baseDir) {
      this.pathPreview.set(null);
      return;
    }

    const seq = ++this.previewReqSeq;
    const stream = this.selectedStream();
    const ep = this.currentAnchorEpisode();
    const anchorSelection =
      ctx.mediaType === 'series' && ep !== null
        ? this.currentSeasonEpisodes().find((item) => item.episode === ep) ?? ctx.episodes[0]
        : null;

    this.previewLoading.set(true);
    try {
      const preview = await this.api.post<PreviewPathResponse>('/api/files/preview-path', {
        baseDir,
        mediaType: ctx.mediaType,
        title: ctx.title,
        year: ctx.year,
        season: ctx.mediaType === 'series' ? this.activeSeason() : null,
        episode: ctx.mediaType === 'series' ? (ep ?? 1) : null,
        episodeTitle: ctx.mediaType === 'series' ? (anchorSelection?.episodeTitle ?? null) : null,
        originalFilename: stream?.filename ?? null,
        extension: extractFileExtension(stream?.filename),
        useJellyfinNaming: this.useJellyfinNaming(),
        smartNaming: ctx.mediaType === 'series' ? this.smartNaming() : false,
        collisionPolicy: this.collisionPolicy(),
      });
      if (seq !== this.previewReqSeq) return;
      this.pathPreview.set(preview);
    } catch {
      if (seq !== this.previewReqSeq) return;
      this.pathPreview.set(null);
    } finally {
      if (seq === this.previewReqSeq) {
        this.previewLoading.set(false);
      }
    }
  }
}
