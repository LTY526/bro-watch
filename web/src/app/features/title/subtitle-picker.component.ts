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
import { Router } from '@angular/router';
import { NgIcon, provideIcons } from '@ng-icons/core';
import {
  lucideAlertCircle,
  lucideAlertTriangle,
  lucideCheck,
  lucideCheckCircle2,
  lucideDownload,
  lucideLanguages,
  lucideRefreshCw,
  lucideSearch,
  lucideSettings,
  lucideShieldCheck,
  lucideSparkles,
  lucideStar,
  lucideSubtitles,
  lucideX,
} from '@ng-icons/lucide';
import { HlmAlert, HlmAlertDescription, HlmAlertTitle } from '@spartan-ng/helm/alert';
import { HlmBadge } from '@spartan-ng/helm/badge';
import { HlmButton } from '@spartan-ng/helm/button';
import { HlmCheckbox } from '@spartan-ng/helm/checkbox';
import { HlmInput } from '@spartan-ng/helm/input';
import { HlmSwitch } from '@spartan-ng/helm/switch';
import { ApiError, ApiService } from '../../core/api.service';
import type {
  BatchSubtitleDownloadResponse,
  BatchSubtitleMatchResponse,
  CatalogMediaType,
  DownloadSubtitleItemResult,
  SingleSubtitleDownloadResponse,
  SubtitleCandidateDTO,
  SubtitleQuotaInfo,
  SubtitleSearchResponse,
  SubtitleTargetDTO,
  SubtitleTargetsResponse,
  SubtitleWarningDTO,
} from '../../core/models';
import { ToastService } from '../../core/toast.service';
import {
  type BatchSubtitleRow,
  MAX_ATTACHED_SUBTITLES_PER_DOWNLOAD,
  MAX_BATCH_SUBTITLE_ITEMS,
  buildBatchSubtitleDownloadItems,
  buildBatchSubtitleMatchPayload,
  buildStandaloneDownloadItems,
  buildSubtitleSearchPayload,
  candidateSelectionKey,
  countBatchSelectedSubtitles,
  createBatchSubtitleRows,
  evaluateSubtitleQuotaGuard,
  formatPathResolutionReason,
  formatSubtitleLanguageCode,
  formatSubtitleTargetLabel,
  formatSubtitleTargetSourceBadge,
  getAlternativesForLanguage,
  getSubtitleLanguageName,
  getTargetSubtitleBadges,
  groupSubtitleTargetsBySeason,
  isSubtitleTargetActionable,
  isSubtitleTargetActivelyDownloading,
  resolveAvailableLanguageChoices,
  resolveInitialSubtitleLanguages,
  swapBatchSubtitleSelection,
  targetHasAnySubtitleLanguage,
  toggleSubtitleCandidateSelection,
  toggleSubtitleLanguageSelection,
  validateBatchSubtitleMatchInput,
  validateSubtitleSearchInput,
} from './subtitle-picker.utils';

export interface SubtitlePickerContext {
  mediaType: CatalogMediaType;
  imdbId: string;
  title: string;
  year: string | null;
  posterUrl: string | null;
  initialTargets?: SubtitleTargetsResponse | null;
}

interface DownloadOutcomeSummary {
  savedCount: number;
  stagedCount: number;
  failedCount: number;
  results: DownloadSubtitleItemResult[];
  warnings: SubtitleWarningDTO[];
}

@Component({
  selector: 'app-subtitle-picker',
  standalone: true,
  imports: [
    HlmAlert,
    HlmAlertTitle,
    HlmAlertDescription,
    HlmBadge,
    HlmButton,
    HlmCheckbox,
    HlmInput,
    HlmSwitch,
    NgIcon,
  ],
  viewProviders: [
    provideIcons({
      lucideAlertCircle,
      lucideAlertTriangle,
      lucideCheck,
      lucideCheckCircle2,
      lucideDownload,
      lucideLanguages,
      lucideRefreshCw,
      lucideSearch,
      lucideSettings,
      lucideShieldCheck,
      lucideSparkles,
      lucideStar,
      lucideSubtitles,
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
          aria-label="Find Subtitles"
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
                <div class="flex items-center gap-2">
                  <ng-icon name="lucideSubtitles" size="16" class="accent-text shrink-0" />
                  <h2 class="truncate text-base font-bold text-foreground">Find Subtitles</h2>
                </div>
                <p class="truncate text-xs text-muted-foreground">
                  {{ ctx.title }}
                  @if (ctx.year) { ({{ ctx.year }}) }
                  · Saves as <code class="font-mono text-foreground">&lt;videoStem&gt;.&lt;lang&gt;.&lt;ext&gt;</code>
                </p>
              </div>
            </div>

            <div class="flex shrink-0 items-center gap-1">
              <button
                hlmBtn
                type="button"
                variant="ghost"
                size="icon"
                title="Refresh subtitle targets"
                aria-label="Refresh subtitle targets"
                [disabled]="loadingTargets()"
                (click)="refreshTargets()"
              >
                <ng-icon name="lucideRefreshCw" size="15" [class.animate-spin]="loadingTargets()" />
              </button>
              <button
                hlmBtn
                type="button"
                variant="ghost"
                size="icon"
                aria-label="Close subtitle picker"
                (click)="close()"
              >
                <ng-icon name="lucideX" size="16" />
              </button>
            </div>
          </div>

          <!-- Body -->
          <div class="flex-1 space-y-4 overflow-y-auto p-5">
            @if (loadingTargets() && !targetsData()) {
              <div class="flex items-center justify-center gap-2 rounded-xl border border-border bg-muted/20 py-10 text-xs text-muted-foreground">
                <ng-icon name="lucideRefreshCw" size="16" class="animate-spin" />
                Checking active downloads and Jellyfin library files…
              </div>
            } @else if (targetsError()) {
              <div hlmAlert variant="destructive">
                <ng-icon name="lucideAlertCircle" size="16" />
                <h3 hlmAlertTitle>Failed to load subtitle targets</h3>
                <p hlmAlertDescription class="text-xs">{{ targetsError() }}</p>
              </div>
            } @else if (targetsData(); as data) {
              @if (!data.hasConfiguredProvider) {
                <div hlmAlert class="border-amber-500/40 bg-amber-500/10">
                  <ng-icon name="lucideAlertTriangle" size="16" class="text-amber-500" />
                  <h3 hlmAlertTitle>OpenSubtitles not configured</h3>
                  <div hlmAlertDescription class="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span>Add your OpenSubtitles API key in Settings → Subtitles to search and download subtitles.</span>
                    <button hlmBtn type="button" size="xs" variant="outline" (click)="openSubtitlesSettings()">
                      <ng-icon name="lucideSettings" size="12" />
                      Open Settings
                    </button>
                  </div>
                </div>
              }

              @if (data.jellyfinWarning) {
                <div hlmAlert class="border-amber-500/40 bg-amber-500/10">
                  <ng-icon name="lucideAlertTriangle" size="16" class="text-amber-500" />
                  <h3 hlmAlertTitle>Jellyfin Warning</h3>
                  <p hlmAlertDescription class="text-xs">{{ data.jellyfinWarning }}</p>
                </div>
              }

              @if (data.targets.length === 0) {
                <div class="rounded-xl border border-dashed border-border bg-muted/20 px-4 py-8 text-center text-xs text-muted-foreground">
                  No downloading or Jellyfin video files were found for this title yet.
                </div>
              } @else {
                <!-- TV Series Season Tabs & Mode Switcher -->
                @if (ctx.mediaType === 'series') {
                  <div class="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-muted/30 p-2.5">
                    <div class="flex max-w-full gap-1.5 overflow-x-auto no-scrollbar">
                      @for (grp of seasonGroups(); track grp.season) {
                        <button
                          hlmBtn
                          type="button"
                          size="sm"
                          class="shrink-0 rounded-full"
                          [variant]="activeSeason() === grp.season ? 'default' : 'outline'"
                          (click)="selectSeason(grp.season)"
                        >
                          {{ grp.label }} ({{ grp.targets.length }})
                        </button>
                      }
                    </div>

                    <div class="inline-flex shrink-0 rounded-lg border border-border bg-background/70 p-0.5">
                      <button
                        hlmBtn
                        type="button"
                        size="xs"
                        [variant]="seriesMode() === 'single' ? 'default' : 'ghost'"
                        (click)="setSeriesMode('single')"
                      >
                        Single Episode
                      </button>
                      <button
                        hlmBtn
                        type="button"
                        size="xs"
                        [variant]="seriesMode() === 'batch' ? 'default' : 'ghost'"
                        (click)="setSeriesMode('batch')"
                      >
                        Batch Season Match
                      </button>
                    </div>
                  </div>
                }

                <!-- SINGLE MODE (Movies OR Series Single Episode) -->
                @if (ctx.mediaType === 'movie' || seriesMode() === 'single') {
                  <!-- Target selector (movie targets OR active season episodes) -->
                  <div class="space-y-2">
                    <div class="flex flex-wrap items-center justify-between gap-2">
                      <span class="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                        {{ ctx.mediaType === 'movie' ? 'Video Target' : 'Eligible Episodes in ' + activeSeasonLabel() }}
                      </span>
                      <span class="text-[11px] text-muted-foreground">
                        Collisions suffix as <code class="font-mono text-foreground">&lt;videoStem&gt;.2.&lt;lang&gt;.&lt;ext&gt;</code>
                      </span>
                    </div>

                    <div class="max-h-44 space-y-1.5 overflow-y-auto pr-0.5">
                      @for (target of visibleSingleTargets(); track target.targetKey) {
                        @let actionable = isActionable(target);
                        @let isSelected = activeTargetKey() === target.targetKey;
                        @let badges = targetBadges(target);
                        <button
                          type="button"
                          class="flex w-full flex-col gap-1.5 rounded-xl border px-3.5 py-2.5 text-left transition"
                          [class]="
                            isSelected
                              ? 'border-ring bg-accent/25 ring-1 ring-ring/50'
                              : 'border-border bg-muted/20 hover:border-ring/50'
                          "
                          (click)="selectSingleTarget(target)"
                        >
                          <div class="flex flex-wrap items-center justify-between gap-2">
                            <div class="flex min-w-0 flex-wrap items-center gap-1.5">
                              <span class="font-mono text-xs font-semibold text-foreground">
                                {{ targetLabel(target) }}
                              </span>
                              @if (target.source === 'downloading') {
                                <span
                                  hlmBadge
                                  variant="secondary"
                                  class="font-mono text-[10px]"
                                  [class.bg-cyan-500/15]="isTargetActivelyDownloading(target)"
                                  [class.text-cyan-600]="isTargetActivelyDownloading(target)"
                                  [class.dark:text-cyan-400]="isTargetActivelyDownloading(target)"
                                  [class.bg-amber-500/15]="target.downloadStatus === 'paused'"
                                  [class.text-amber-600]="target.downloadStatus === 'paused'"
                                  [class.dark:text-amber-400]="target.downloadStatus === 'paused'"
                                >
                                  {{ targetSourceBadge(target) }}
                                </span>
                              } @else if (target.source === 'jellyfin') {
                                <span
                                  hlmBadge
                                  variant="secondary"
                                  class="bg-emerald-500/15 font-mono text-[10px] text-emerald-600 dark:text-emerald-400"
                                >
                                  IN JELLYFIN
                                </span>
                              } @else {
                                <span hlmBadge variant="secondary" class="font-mono text-[10px]">
                                  LOCAL
                                </span>
                              }
                              @if (!actionable) {
                                <span hlmBadge variant="destructive" class="font-mono text-[10px]">
                                  PATH UNMAPPED
                                </span>
                              }
                            </div>

                            @if (badges.length > 0) {
                              <div class="flex flex-wrap items-center gap-1">
                                @for (badge of badges; track badge.kind + ':' + badge.label + ':' + badge.title) {
                                  <span
                                    hlmBadge
                                    [variant]="badge.kind === 'failed' ? 'destructive' : 'secondary'"
                                    class="font-mono text-[10px]"
                                    [class.bg-emerald-500/15]="badge.kind === 'existing'"
                                    [class.text-emerald-600]="badge.kind === 'existing'"
                                    [class.dark:text-emerald-400]="badge.kind === 'existing'"
                                    [class.bg-amber-500/15]="badge.kind === 'staged'"
                                    [class.text-amber-600]="badge.kind === 'staged'"
                                    [class.dark:text-amber-400]="badge.kind === 'staged'"
                                    [title]="badge.title"
                                  >
                                    {{ badge.label }}
                                  </span>
                                }
                              </div>
                            } @else {
                              <span class="text-[11px] text-muted-foreground">No sidecar subs</span>
                            }
                          </div>

                          @if (target.videoFilename) {
                            <div class="truncate font-mono text-[11px] text-muted-foreground">
                              {{ target.videoFilename }}
                            </div>
                          }
                          @if (!actionable) {
                            <div class="text-[11px] text-destructive">
                              {{ pathReason(target.pathResolutionReason) }}
                            </div>
                          }
                        </button>
                      }
                    </div>
                  </div>

                  <!-- Search Controls -->
                  <div class="space-y-3 rounded-xl border border-border bg-muted/20 p-3.5">
                    <div class="flex flex-wrap items-center gap-2.5">
                      <div class="relative min-w-[200px] flex-1">
                        <ng-icon
                          name="lucideSearch"
                          size="14"
                          class="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground"
                        />
                        <input
                          hlmInput
                          aria-label="Subtitle search term"
                          class="h-9 w-full pl-8 text-xs"
                          placeholder="Search term (optional when Match IMDb ID is on)…"
                          [value]="searchQuery()"
                          (input)="searchQuery.set(asInputValue($event)); searchError.set(null)"
                          (keydown.enter)="runSingleSearch()"
                        />
                      </div>

                      <label class="flex cursor-pointer items-center gap-2 text-xs font-medium text-muted-foreground">
                        <hlm-switch
                          aria-label="Match IMDb ID"
                          [checked]="matchImdb()"
                          (checkedChange)="matchImdb.set($event); searchError.set(null)"
                        />
                        Match IMDb ID
                      </label>

                      <button
                        hlmBtn
                        type="button"
                        size="sm"
                        [disabled]="searching() || !data.hasConfiguredProvider || !activeTarget()"
                        (click)="runSingleSearch()"
                      >
                        <ng-icon name="lucideSearch" size="13" />
                        {{ searching() ? 'Searching…' : 'Search' }}
                      </button>
                    </div>

                    <!-- Language filter chips -->
                    <div class="flex flex-wrap items-center gap-1.5">
                      <span class="inline-flex items-center gap-1 text-[11px] font-medium text-muted-foreground">
                        <ng-icon name="lucideLanguages" size="12" />
                        Languages:
                      </span>
                      @for (lang of languageChoices(); track lang) {
                        @let active = selectedLanguages().includes(lang);
                        <button
                          hlmBtn
                          type="button"
                          size="xs"
                          class="h-6 rounded-full px-2.5 font-mono text-[11px]"
                          [variant]="active ? 'default' : 'outline'"
                          [title]="languageName(lang)"
                          (click)="toggleLanguage(lang)"
                        >
                          {{ formatLangCode(lang) }}
                        </button>
                      }
                    </div>
                  </div>

                  @if (searchError()) {
                    <div hlmAlert variant="destructive">
                      <ng-icon name="lucideAlertCircle" size="16" />
                      <p hlmAlertDescription class="text-xs">{{ searchError() }}</p>
                    </div>
                  }

                  <!-- Single Search Results -->
                  @if (searching()) {
                    <div class="flex items-center justify-center gap-2 rounded-xl border border-border bg-muted/20 py-10 text-xs text-muted-foreground">
                      <ng-icon name="lucideRefreshCw" size="16" class="animate-spin" />
                      Searching OpenSubtitles…
                    </div>
                  } @else if (hasSearched()) {
                    @if (searchResults().length === 0) {
                      <div class="rounded-xl border border-dashed border-border bg-muted/20 px-4 py-8 text-center text-xs text-muted-foreground">
                        No subtitles matched. Try turning off <strong>Match IMDb ID</strong> with a custom search term, or enabling more languages.
                      </div>
                    } @else {
                      <div class="max-h-72 space-y-2 overflow-y-auto pr-0.5">
                        @for (cand of searchResults(); track candidateKey(cand)) {
                          @let checked = isCandidateSelected(cand);
                          <div
                            class="flex cursor-pointer items-start gap-3 rounded-xl border p-3 transition"
                            [class]="
                              checked
                                ? 'border-ring bg-accent/25 ring-1 ring-ring/50'
                                : 'border-border bg-muted/20 hover:border-ring/50'
                            "
                            (click)="toggleCandidate(cand)"
                          >
                            <div class="pt-0.5" (click)="$event.stopPropagation()">
                              <hlm-checkbox
                                [checked]="checked"
                                (checkedChange)="toggleCandidate(cand)"
                              />
                            </div>

                            <div class="min-w-0 flex-1 space-y-1.5">
                              <div class="flex flex-wrap items-center gap-1.5">
                                <span hlmBadge class="font-mono text-[10px]">
                                  {{ formatLangCode(cand.language) }}
                                </span>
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
                                @if (cand.foreignPartsOnly) {
                                  <span hlmBadge variant="outline" class="font-mono text-[10px]">FORCED</span>
                                }
                                @if (cand.aiTranslated) {
                                  <span
                                    hlmBadge
                                    variant="secondary"
                                    class="bg-amber-500/15 font-mono text-[10px] text-amber-600 dark:text-amber-400"
                                  >
                                    AI
                                  </span>
                                } @else if (cand.machineTranslated) {
                                  <span
                                    hlmBadge
                                    variant="secondary"
                                    class="bg-amber-500/15 font-mono text-[10px] text-amber-600 dark:text-amber-400"
                                  >
                                    MT
                                  </span>
                                }
                              </div>

                              <div class="break-all font-mono text-xs font-medium text-foreground">
                                {{ cand.release || cand.fileName }}
                              </div>

                              <div class="flex flex-wrap items-center gap-3 text-[11px] text-muted-foreground">
                                <span>{{ formatDownloadCount(cand.downloadCount) }} downloads</span>
                                @if (cand.rating > 0) {
                                  <span class="inline-flex items-center gap-0.5">
                                    <ng-icon name="lucideStar" size="11" class="text-amber-500" />
                                    {{ cand.rating.toFixed(1) }}
                                  </span>
                                }
                                @if (cand.fps) {
                                  <span class="font-mono">{{ cand.fps }} fps</span>
                                }
                                @if (cand.uploader) {
                                  <span class="truncate">by {{ cand.uploader }}</span>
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
                  <!-- BATCH SEASON MATCH MODE (TV Series) -->
                  <div class="space-y-3">
                    <div class="space-y-2 rounded-xl border border-border bg-muted/20 p-3.5">
                      <div class="flex flex-wrap items-center justify-between gap-2">
                        <span class="text-xs font-semibold text-foreground">
                          1. Select Eligible Episodes ({{ selectedBatchTargetKeys().size }}/{{ actionableSeasonTargets().length }})
                        </span>
                        <div class="flex flex-wrap items-center gap-1.5">
                          <button
                            hlmBtn
                            type="button"
                            size="xs"
                            variant="outline"
                            (click)="selectMissingSeasonTargets()"
                          >
                            Select Missing
                          </button>
                          <button
                            hlmBtn
                            type="button"
                            size="xs"
                            variant="outline"
                            (click)="selectAllSeasonTargets()"
                          >
                            Select All
                          </button>
                          <button
                            hlmBtn
                            type="button"
                            size="xs"
                            variant="ghost"
                            [disabled]="selectedBatchTargetKeys().size === 0"
                            (click)="clearBatchTargetSelection()"
                          >
                            Clear
                          </button>
                        </div>
                      </div>

                      <div class="max-h-40 space-y-1 overflow-y-auto pr-0.5">
                        @for (target of currentSeasonTargets(); track target.targetKey) {
                          @let actionable = isActionable(target);
                          @let badges = targetBadges(target);
                          <div
                            class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-background/60 px-3 py-2"
                            [class.opacity-60]="!actionable"
                          >
                            <div class="flex min-w-0 items-center gap-2.5">
                              <hlm-checkbox
                                [checked]="selectedBatchTargetKeys().has(target.targetKey)"
                                [disabled]="!actionable"
                                (checkedChange)="toggleBatchTarget(target.targetKey, $event)"
                              />
                              <span class="font-mono text-xs font-semibold text-foreground">
                                {{ targetLabel(target) }}
                              </span>
                              <span
                                hlmBadge
                                variant="secondary"
                                class="font-mono text-[10px]"
                                [class.bg-cyan-500/15]="isTargetActivelyDownloading(target)"
                                [class.text-cyan-600]="isTargetActivelyDownloading(target)"
                                [class.dark:text-cyan-400]="isTargetActivelyDownloading(target)"
                                [class.bg-amber-500/15]="target.source === 'downloading' && target.downloadStatus === 'paused'"
                                [class.text-amber-600]="target.source === 'downloading' && target.downloadStatus === 'paused'"
                                [class.dark:text-amber-400]="target.source === 'downloading' && target.downloadStatus === 'paused'"
                                [class.bg-emerald-500/15]="target.source === 'jellyfin'"
                                [class.text-emerald-600]="target.source === 'jellyfin'"
                                [class.dark:text-emerald-400]="target.source === 'jellyfin'"
                              >
                                {{ targetSourceBadge(target) }}
                              </span>
                              @if (!actionable) {
                                <span hlmBadge variant="destructive" class="font-mono text-[10px]">UNMAPPED</span>
                              }
                            </div>

                            <div class="flex flex-wrap items-center gap-1">
                              @for (badge of badges; track badge.kind + ':' + badge.label + ':' + badge.title) {
                                <span
                                  hlmBadge
                                  [variant]="badge.kind === 'failed' ? 'destructive' : 'secondary'"
                                  class="font-mono text-[10px]"
                                  [class.bg-emerald-500/15]="badge.kind === 'existing'"
                                  [class.text-emerald-600]="badge.kind === 'existing'"
                                  [class.dark:text-emerald-400]="badge.kind === 'existing'"
                                  [title]="badge.title"
                                >
                                  {{ badge.label }}
                                </span>
                              }
                              @if (badges.length === 0) {
                                <span class="text-[11px] text-muted-foreground">Missing</span>
                              }
                            </div>
                          </div>
                        }
                      </div>

                      <!-- Batch language & release hint controls -->
                      <div class="flex flex-wrap items-center gap-2.5 border-t border-border/60 pt-3">
                        <input
                          hlmInput
                          aria-label="Optional release hint"
                          class="h-9 min-w-[200px] flex-1 text-xs"
                          placeholder="Optional release hint (e.g. FLUX, WEB-DL)…"
                          [value]="batchReleaseHint()"
                          (input)="batchReleaseHint.set(asInputValue($event)); batchError.set(null)"
                        />
                        <label class="flex cursor-pointer items-center gap-2 text-xs font-medium text-muted-foreground">
                          <hlm-switch
                            aria-label="Match IMDb ID for batch"
                            [checked]="batchMatchImdb()"
                            (checkedChange)="batchMatchImdb.set($event); batchError.set(null)"
                          />
                          Match IMDb ID
                        </label>
                        <button
                          hlmBtn
                          type="button"
                          size="sm"
                          [disabled]="
                            batchMatching() ||
                            !data.hasConfiguredProvider ||
                            selectedBatchTargetKeys().size === 0
                          "
                          (click)="runBatchMatch()"
                        >
                          <ng-icon name="lucideRefreshCw" size="13" [class.animate-spin]="batchMatching()" />
                          {{
                            batchMatching()
                              ? 'Matching…'
                              : 'Match Subtitles (' + selectedBatchTargetKeys().size + ')'
                          }}
                        </button>
                      </div>

                      <div class="flex flex-wrap items-center gap-1.5">
                        <span class="inline-flex items-center gap-1 text-[11px] font-medium text-muted-foreground">
                          <ng-icon name="lucideLanguages" size="12" />
                          Languages:
                        </span>
                        @for (lang of languageChoices(); track lang) {
                          @let active = selectedLanguages().includes(lang);
                          <button
                            hlmBtn
                            type="button"
                            size="xs"
                            class="h-6 rounded-full px-2.5 font-mono text-[11px]"
                            [variant]="active ? 'default' : 'outline'"
                            [title]="languageName(lang)"
                            (click)="toggleLanguage(lang)"
                          >
                            {{ formatLangCode(lang) }}
                          </button>
                        }
                      </div>
                    </div>

                    @if (batchError()) {
                      <div hlmAlert variant="destructive">
                        <ng-icon name="lucideAlertCircle" size="16" />
                        <p hlmAlertDescription class="text-xs">{{ batchError() }}</p>
                      </div>
                    }

                    @if (batchRows().length > 0) {
                      <div class="divide-y divide-border overflow-hidden rounded-xl border border-border">
                        @for (row of batchRows(); track row.rowKey) {
                          <div class="space-y-2 px-3.5 py-2.5">
                            <div class="flex flex-wrap items-center justify-between gap-2">
                              <div class="min-w-0">
                                <span class="font-mono text-xs font-semibold text-foreground">
                                  S{{ pad2(row.season) }}E{{ pad2(row.episode) }}
                                </span>
                                @if (row.videoFilename) {
                                  <span class="ml-2 truncate font-mono text-[11px] text-muted-foreground">
                                    {{ row.videoFilename }}
                                  </span>
                                }
                              </div>
                              @if (row.error) {
                                <span class="text-xs text-destructive">{{ row.error }}</span>
                              }
                            </div>

                            <div class="space-y-1.5">
                              @for (lang of batchMatchedLanguages(); track lang) {
                                @let alts = alternativesForLang(row, lang);
                                @let chosen = row.selectedByLanguage[lang];
                                <div class="flex flex-wrap items-center gap-2">
                                  <span hlmBadge variant="secondary" class="w-14 justify-center font-mono text-[10px]">
                                    {{ formatLangCode(lang) }}
                                  </span>
                                  @if (alts.length > 0) {
                                    <select
                                      [attr.aria-label]="'Subtitle candidate for S' + pad2(row.season) + 'E' + pad2(row.episode) + ' ' + lang"
                                      class="h-8 min-w-0 max-w-full flex-1 rounded-md border border-input bg-background px-2 font-mono text-xs text-foreground"
                                      [value]="chosen ? chosen.providerFileId : ''"
                                      (change)="swapBatchRow(row.rowKey, lang, asSelectValue($event))"
                                    >
                                      <option value="">Skip ({{ formatLangCode(lang) }})</option>
                                      @for (alt of alts; track alt.providerFileId) {
                                        <option [value]="alt.providerFileId">
                                          {{ alt.bestMatch ? '★ ' : '' }}{{ alt.release || alt.fileName }} ({{ alt.extension }}{{ alt.hearingImpaired ? ', HI' : '' }}{{ alt.aiTranslated ? ', AI' : '' }})
                                        </option>
                                      }
                                    </select>
                                  } @else {
                                    <span class="text-xs text-muted-foreground">No {{ formatLangCode(lang) }} candidate found</span>
                                  }
                                </div>
                              }
                            </div>
                          </div>
                        }
                      </div>
                    }
                  </div>
                }

                <!-- Daily Quota Guard Banner -->
                @if (quotaGuard(); as guard) {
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
                        size="16"
                        [class]="guard.severity === 'warning' ? 'text-amber-500' : guard.severity === 'ok' ? 'text-emerald-500' : ''"
                      />
                      <h4 hlmAlertTitle>Daily Quota Guard</h4>
                      <p hlmAlertDescription class="text-xs">
                        {{ guard.summaryText }}
                        @if (guard.resetTimeUtc) {
                          <span class="ml-1 font-mono opacity-80">(Resets {{ guard.resetTimeUtc }})</span>
                        }
                      </p>
                    </div>
                  }
                }

                <!-- Download Outcome / Warnings -->
                @if (downloadError()) {
                  <div hlmAlert variant="destructive">
                    <ng-icon name="lucideAlertCircle" size="16" />
                    <h4 hlmAlertTitle>Subtitle download failed</h4>
                    <p hlmAlertDescription class="text-xs">{{ downloadError() }}</p>
                  </div>
                }

                @if (downloadOutcome(); as outcome) {
                  <div
                    hlmAlert
                    [class]="
                      outcome.failedCount > 0
                        ? 'border-amber-500/40 bg-amber-500/10'
                        : 'border-emerald-500/40 bg-emerald-500/10'
                    "
                  >
                    <ng-icon
                      [name]="outcome.failedCount > 0 ? 'lucideAlertTriangle' : 'lucideCheckCircle2'"
                      size="16"
                      [class]="outcome.failedCount > 0 ? 'text-amber-500' : 'text-emerald-500'"
                    />
                    <h4 hlmAlertTitle>
                      {{
                        outcome.failedCount > 0
                          ? 'Completed with warnings'
                          : 'Subtitles processed'
                      }}
                    </h4>
                    <div hlmAlertDescription class="space-y-1 text-xs">
                      <p>
                        @if (outcome.savedCount > 0) {
                          <strong>{{ outcome.savedCount }}</strong> saved next to video
                        }
                        @if (outcome.stagedCount > 0) {
                          @if (outcome.savedCount > 0) { · }
                          <strong>{{ outcome.stagedCount }}</strong> staged for active download
                        }
                        @if (outcome.failedCount > 0) {
                          @if (outcome.savedCount > 0 || outcome.stagedCount > 0) { · }
                          <strong class="text-destructive">{{ outcome.failedCount }}</strong> failed
                        }
                      </p>
                      @for (res of outcome.results; track res.providerFileId + ':' + res.status + ':' + (res.filename ?? res.downloadId ?? $index)) {
                        @if (res.status === 'saved' && res.filename) {
                          <div class="truncate font-mono text-[11px]">
                            ✓ {{ res.filename }}
                          </div>
                        } @else if (res.status === 'staged') {
                          <div class="font-mono text-[11px]">
                            ✓ Staged {{ formatLangCode(res.language) }}{{ res.deduplicated ? ' (already staged)' : '' }}
                          </div>
                        } @else if (res.status === 'failed') {
                          <div class="text-[11px] text-destructive">
                            ✕ {{ formatLangCode(res.language) }}: {{ res.error || 'Failed' }}
                          </div>
                        }
                      }
                    </div>
                  </div>
                }
              }
            }
          </div>

          <!-- Footer -->
          <div class="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-card px-5 py-3">
            <span class="text-xs text-muted-foreground">
              @if (isBatchMode()) {
                @if (selectedBatchSubtitleCount() > 0) {
                  <strong class="text-foreground">{{ selectedBatchSubtitleCount() }}</strong> subtitle{{ selectedBatchSubtitleCount() === 1 ? '' : 's' }} ready to download
                } @else {
                  Match episodes to download subtitles
                }
              } @else {
                @if (selectedCandidates().length > 0) {
                  <strong class="text-foreground">{{ selectedCandidates().length }}</strong> subtitle{{ selectedCandidates().length === 1 ? '' : 's' }} selected
                } @else {
                  Select 1 or more subtitles to download
                }
              }
            </span>

            <div class="flex flex-wrap items-center gap-2">
              <button hlmBtn type="button" variant="outline" [disabled]="downloading()" (click)="close()">
                Close
              </button>
              @if (isBatchMode()) {
                <button
                  hlmBtn
                  type="button"
                  [disabled]="!canDownloadBatch() || downloading()"
                  (click)="downloadBatchSelected()"
                >
                  <ng-icon name="lucideDownload" size="15" />
                  {{
                    downloading()
                      ? 'Downloading…'
                      : 'Download Subtitles (' + selectedBatchSubtitleCount() + ')'
                  }}
                </button>
              } @else {
                <button
                  hlmBtn
                  type="button"
                  [disabled]="!canDownloadSingle() || downloading()"
                  (click)="downloadSingleSelected()"
                >
                  <ng-icon name="lucideDownload" size="15" />
                  {{
                    downloading()
                      ? 'Downloading…'
                      : activeTarget()?.source === 'downloading'
                        ? 'Stage Subtitles (' + selectedCandidates().length + ')'
                        : 'Download Subtitles (' + selectedCandidates().length + ')'
                  }}
                </button>
              }
            </div>
          </div>
        </div>
      </div>
    }
  `,
})
export class SubtitlePickerComponent {
  private readonly api = inject(ApiService);
  private readonly router = inject(Router);
  private readonly toast = inject(ToastService);

  readonly context = input<SubtitlePickerContext | null>(null);
  readonly closed = output<void>();
  readonly targetsUpdated = output<SubtitleTargetsResponse>();

  protected readonly targetsData = signal<SubtitleTargetsResponse | null>(null);
  protected readonly loadingTargets = signal<boolean>(false);
  protected readonly targetsError = signal<string | null>(null);

  protected readonly activeSeason = signal<number>(1);
  protected readonly seriesMode = signal<'single' | 'batch'>('single');
  protected readonly activeTargetKey = signal<string | null>(null);

  protected readonly selectedLanguages = signal<string[]>(['en', 'zh-cn', 'zh-tw']);
  protected readonly searchQuery = signal<string>('');
  protected readonly matchImdb = signal<boolean>(true);
  protected readonly searching = signal<boolean>(false);
  protected readonly hasSearched = signal<boolean>(false);
  protected readonly searchError = signal<string | null>(null);
  protected readonly searchResults = signal<SubtitleCandidateDTO[]>([]);
  protected readonly selectedCandidates = signal<SubtitleCandidateDTO[]>([]);

  // Series batch mode state
  protected readonly selectedBatchTargetKeys = signal<Set<string>>(new Set());
  protected readonly batchReleaseHint = signal<string>('');
  protected readonly batchMatchImdb = signal<boolean>(true);
  protected readonly batchMatching = signal<boolean>(false);
  protected readonly batchError = signal<string | null>(null);
  protected readonly batchRows = signal<BatchSubtitleRow[]>([]);
  protected readonly batchMatchedLanguages = signal<string[]>([]);

  protected readonly lastQuota = signal<SubtitleQuotaInfo | null>(null);
  protected readonly downloading = signal<boolean>(false);
  protected readonly downloadError = signal<string | null>(null);
  protected readonly downloadOutcome = signal<DownloadOutcomeSummary | null>(null);

  private activeContextKey: string | null = null;
  private initSeq = 0;
  private searchSeq = 0;

  protected readonly seasonGroups = computed(() =>
    groupSubtitleTargetsBySeason(this.targetsData()?.targets ?? []),
  );

  protected readonly currentSeasonGroup = computed(
    () =>
      this.seasonGroups().find((g) => g.season === this.activeSeason()) ??
      this.seasonGroups()[0] ??
      null,
  );

  protected readonly activeSeasonLabel = computed(
    () => this.currentSeasonGroup()?.label ?? `Season ${this.activeSeason()}`,
  );

  protected readonly currentSeasonTargets = computed<SubtitleTargetDTO[]>(
    () => this.currentSeasonGroup()?.targets ?? [],
  );

  protected readonly actionableSeasonTargets = computed<SubtitleTargetDTO[]>(() =>
    this.currentSeasonTargets().filter(isSubtitleTargetActionable),
  );

  protected readonly visibleSingleTargets = computed<SubtitleTargetDTO[]>(() => {
    const ctx = this.context();
    if (!ctx) return [];
    if (ctx.mediaType === 'series') {
      return this.currentSeasonTargets();
    }
    return this.targetsData()?.targets ?? [];
  });

  protected readonly activeTarget = computed<SubtitleTargetDTO | null>(() => {
    const key = this.activeTargetKey();
    const list = this.visibleSingleTargets();
    if (key) {
      const found = list.find((item) => item.targetKey === key);
      if (found) return found;
    }
    return list.find(isSubtitleTargetActionable) ?? list[0] ?? null;
  });

  protected readonly languageChoices = computed(() =>
    resolveAvailableLanguageChoices(
      this.targetsData()?.preferredLanguages,
      this.selectedLanguages(),
    ),
  );

  protected readonly isBatchMode = computed(
    () => this.context()?.mediaType === 'series' && this.seriesMode() === 'batch',
  );

  protected readonly selectedBatchSubtitleCount = computed(() =>
    countBatchSelectedSubtitles(this.batchRows(), this.batchMatchedLanguages()),
  );

  protected readonly quotaGuard = computed(() => {
    const count = this.isBatchMode()
      ? this.selectedBatchSubtitleCount()
      : this.selectedCandidates().length;
    return evaluateSubtitleQuotaGuard(count, this.lastQuota());
  });

  protected readonly canDownloadSingle = computed(() => {
    const target = this.activeTarget();
    if (!target || !isSubtitleTargetActionable(target)) return false;
    if (!this.targetsData()?.hasConfiguredProvider) return false;
    if (this.selectedCandidates().length === 0) return false;
    return true;
  });

  protected readonly canDownloadBatch = computed(() => {
    if (!this.targetsData()?.hasConfiguredProvider) return false;
    return this.selectedBatchSubtitleCount() > 0;
  });

  constructor() {
    effect(() => {
      const ctx = this.context();
      if (!ctx) {
        this.activeContextKey = null;
        this.initSeq += 1;
        return;
      }
      const key = `${ctx.mediaType}:${ctx.imdbId}`;
      if (key === this.activeContextKey) return;
      this.activeContextKey = key;
      void this.initializeForContext(ctx);
    });
  }

  protected pad2(n: number): string {
    return String(n).padStart(2, '0');
  }

  protected formatLangCode(code: string): string {
    return formatSubtitleLanguageCode(code);
  }

  protected languageName(code: string): string {
    return getSubtitleLanguageName(code);
  }

  protected isActionable(target: SubtitleTargetDTO): boolean {
    return isSubtitleTargetActionable(target);
  }

  protected targetLabel(target: SubtitleTargetDTO): string {
    return formatSubtitleTargetLabel(target);
  }

  protected targetSourceBadge(target: SubtitleTargetDTO): string {
    return formatSubtitleTargetSourceBadge(target);
  }

  protected isTargetActivelyDownloading(target: SubtitleTargetDTO): boolean {
    return isSubtitleTargetActivelyDownloading(target);
  }

  protected targetBadges(target: SubtitleTargetDTO) {
    return getTargetSubtitleBadges(target);
  }

  protected pathReason(reason: string | undefined): string {
    return formatPathResolutionReason(reason);
  }

  protected candidateKey(cand: SubtitleCandidateDTO): string {
    return candidateSelectionKey(cand);
  }

  protected isCandidateSelected(cand: SubtitleCandidateDTO): boolean {
    const key = candidateSelectionKey(cand);
    return this.selectedCandidates().some((item) => candidateSelectionKey(item) === key);
  }

  protected formatDownloadCount(count: number): string {
    if (!Number.isFinite(count)) return '0';
    return count.toLocaleString();
  }

  protected alternativesForLang(row: BatchSubtitleRow, lang: string): SubtitleCandidateDTO[] {
    return getAlternativesForLanguage(row, lang);
  }

  protected asInputValue(event: Event): string {
    return (event.target as HTMLInputElement).value;
  }

  protected asSelectValue(event: Event): string {
    return (event.target as HTMLSelectElement).value;
  }

  protected close(): void {
    if (this.downloading()) return;
    this.closed.emit();
  }

  protected openSubtitlesSettings(): void {
    this.closed.emit();
    void this.router.navigate(['/settings']);
  }

  protected selectSeason(season: number): void {
    if (this.activeSeason() === season) return;
    this.activeSeason.set(season);
    this.batchRows.set([]);
    this.batchMatchedLanguages.set([]);
    this.batchError.set(null);
    this.downloadError.set(null);
    this.downloadOutcome.set(null);
    this.selectedCandidates.set([]);
    this.searchResults.set([]);
    this.hasSearched.set(false);
    this.syncDefaultTargetsForCurrentSeason();
    if (
      this.seriesMode() === 'single' &&
      this.targetsData()?.hasConfiguredProvider &&
      this.activeTarget()
    ) {
      void this.runSingleSearch();
    }
  }

  protected setSeriesMode(mode: 'single' | 'batch'): void {
    if (this.seriesMode() === mode) return;
    this.seriesMode.set(mode);
    this.downloadError.set(null);
    this.downloadOutcome.set(null);
    if (mode === 'batch' && this.selectedBatchTargetKeys().size === 0) {
      this.selectMissingSeasonTargets();
    }
  }

  protected selectSingleTarget(target: SubtitleTargetDTO): void {
    if (this.activeTargetKey() === target.targetKey && this.hasSearched()) return;
    this.activeTargetKey.set(target.targetKey);
    this.selectedCandidates.set([]);
    this.downloadError.set(null);
    this.downloadOutcome.set(null);
    if (this.targetsData()?.hasConfiguredProvider) {
      void this.runSingleSearch();
    }
  }

  protected toggleLanguage(code: string): void {
    this.selectedLanguages.update((prev) => toggleSubtitleLanguageSelection(prev, code));
    this.searchError.set(null);
    this.batchError.set(null);
  }

  protected toggleCandidate(cand: SubtitleCandidateDTO): void {
    this.selectedCandidates.update((prev) =>
      toggleSubtitleCandidateSelection(prev, cand, MAX_ATTACHED_SUBTITLES_PER_DOWNLOAD),
    );
    this.downloadError.set(null);
  }

  protected toggleBatchTarget(targetKey: string, checked: boolean): void {
    this.selectedBatchTargetKeys.update((prev) => {
      const next = new Set(prev);
      if (checked) {
        if (next.size < MAX_BATCH_SUBTITLE_ITEMS) {
          next.add(targetKey);
        }
      } else {
        next.delete(targetKey);
      }
      return next;
    });
    this.batchError.set(null);
  }

  protected selectMissingSeasonTargets(): void {
    const langs = this.selectedLanguages();
    const missing = this.actionableSeasonTargets().filter(
      (target) => !targetHasAnySubtitleLanguage(target, langs),
    );
    const chosen = (missing.length > 0 ? missing : this.actionableSeasonTargets()).slice(
      0,
      MAX_BATCH_SUBTITLE_ITEMS,
    );
    this.selectedBatchTargetKeys.set(new Set(chosen.map((t) => t.targetKey)));
    this.batchError.set(null);
  }

  protected selectAllSeasonTargets(): void {
    const all = this.actionableSeasonTargets().slice(0, MAX_BATCH_SUBTITLE_ITEMS);
    this.selectedBatchTargetKeys.set(new Set(all.map((t) => t.targetKey)));
    this.batchError.set(null);
  }

  protected clearBatchTargetSelection(): void {
    this.selectedBatchTargetKeys.set(new Set());
  }

  protected swapBatchRow(rowKey: string, language: string, providerFileId: string): void {
    this.batchRows.update((rows) =>
      swapBatchSubtitleSelection(rows, rowKey, language, providerFileId),
    );
    this.downloadError.set(null);
  }

  protected async refreshTargets(): Promise<void> {
    const ctx = this.context();
    if (!ctx) return;
    await this.fetchTargets(ctx, this.initSeq, false);
  }

  protected async runSingleSearch(): Promise<void> {
    const ctx = this.context();
    const target = this.activeTarget();
    if (!ctx || !target) return;

    const validationError = validateSubtitleSearchInput({
      matchImdb: this.matchImdb(),
      imdbId: ctx.imdbId,
      query: this.searchQuery(),
      languages: this.selectedLanguages(),
    });
    if (validationError) {
      this.searchError.set(validationError);
      return;
    }

    const seq = ++this.searchSeq;
    this.searching.set(true);
    this.searchError.set(null);
    this.downloadError.set(null);

    try {
      const payload = buildSubtitleSearchPayload({
        mediaType: ctx.mediaType,
        imdbId: ctx.imdbId,
        season: target.season,
        episode: target.episode,
        query: this.searchQuery(),
        matchImdb: this.matchImdb(),
        languages: this.selectedLanguages(),
        videoFilename: target.videoFilename,
      });

      const res = await this.api.post<SubtitleSearchResponse>('/api/subtitles/search', payload);
      if (seq !== this.searchSeq) return;
      this.searchResults.set(res.results);
      this.hasSearched.set(true);
      this.selectedCandidates.set([]);
    } catch (err) {
      if (seq !== this.searchSeq) return;
      this.searchResults.set([]);
      this.hasSearched.set(true);
      this.searchError.set(err instanceof ApiError ? err.message : 'Subtitle search failed.');
    } finally {
      if (seq === this.searchSeq) {
        this.searching.set(false);
      }
    }
  }

  protected async runBatchMatch(): Promise<void> {
    const ctx = this.context();
    if (!ctx || this.batchMatching()) return;

    const selectedKeys = this.selectedBatchTargetKeys();
    const targets = this.actionableSeasonTargets().filter((t) => selectedKeys.has(t.targetKey));

    const validationError = validateBatchSubtitleMatchInput({
      imdbId: ctx.imdbId,
      languages: this.selectedLanguages(),
      matchImdb: this.batchMatchImdb(),
      releaseHint: this.batchReleaseHint(),
      episodesCount: targets.length,
    });
    if (validationError) {
      this.batchError.set(validationError);
      return;
    }

    this.batchMatching.set(true);
    this.batchError.set(null);
    this.downloadError.set(null);
    this.downloadOutcome.set(null);

    try {
      const descriptors = targets.map((t) => ({
        season: t.season ?? this.activeSeason(),
        episode: t.episode ?? 1,
        targetKey: t.targetKey,
        downloadId: t.source === 'downloading' ? t.downloadId : null,
        videoPath: t.source === 'downloading' ? null : t.videoPath,
        videoFilename: t.videoFilename,
      }));

      const payload = buildBatchSubtitleMatchPayload({
        imdbId: ctx.imdbId,
        season: this.activeSeason(),
        languages: this.selectedLanguages(),
        releaseHint: this.batchReleaseHint(),
        matchImdb: this.batchMatchImdb(),
        episodes: descriptors,
      });

      const res = await this.api.post<BatchSubtitleMatchResponse>(
        '/api/subtitles/batch-match',
        payload,
      );
      this.lastQuota.set(res.quota);
      this.batchMatchedLanguages.set(res.languages);
      this.batchRows.set(createBatchSubtitleRows(descriptors, res));
    } catch (err) {
      this.batchError.set(
        err instanceof ApiError ? err.message : 'Batch subtitle matching failed.',
      );
    } finally {
      this.batchMatching.set(false);
    }
  }

  protected async downloadSingleSelected(): Promise<void> {
    const target = this.activeTarget();
    const selected = this.selectedCandidates();
    if (!target || selected.length === 0 || !this.canDownloadSingle() || this.downloading()) {
      return;
    }

    const items = buildStandaloneDownloadItems(target, selected);
    if (items.length === 0) {
      this.downloadError.set(
        'Selected target does not have a writable video path or active download.',
      );
      return;
    }

    this.downloading.set(true);
    this.downloadError.set(null);
    this.downloadOutcome.set(null);

    try {
      if (items.length === 1) {
        const res = await this.api.post<SingleSubtitleDownloadResponse>(
          '/api/subtitles/download',
          items[0],
        );
        this.lastQuota.set(res.quota);
        this.applyDownloadOutcome([res.result], []);
      } else {
        const res = await this.api.post<BatchSubtitleDownloadResponse>('/api/subtitles/download', {
          items,
        });
        this.lastQuota.set(res.quota);
        this.applyDownloadOutcome(res.results, res.warnings);
      }

      this.selectedCandidates.set([]);
      const ctx = this.context();
      if (ctx) {
        await this.fetchTargets(ctx, this.initSeq, false);
      }
    } catch (err) {
      this.downloadError.set(
        err instanceof ApiError ? err.message : 'Failed to download subtitles.',
      );
    } finally {
      this.downloading.set(false);
    }
  }

  protected async downloadBatchSelected(): Promise<void> {
    if (!this.canDownloadBatch() || this.downloading()) return;

    const allItems = buildBatchSubtitleDownloadItems(
      this.batchRows(),
      this.batchMatchedLanguages(),
    );
    if (allItems.length === 0) return;

    this.downloading.set(true);
    this.downloadError.set(null);
    this.downloadOutcome.set(null);

    try {
      const aggregatedResults: DownloadSubtitleItemResult[] = [];
      const aggregatedWarnings: SubtitleWarningDTO[] = [];

      // Chunk cleanly at MAX_BATCH_SUBTITLE_ITEMS (50) to respect strict backend cap
      for (let offset = 0; offset < allItems.length; offset += MAX_BATCH_SUBTITLE_ITEMS) {
        const chunk = allItems.slice(offset, offset + MAX_BATCH_SUBTITLE_ITEMS);
        const res = await this.api.post<BatchSubtitleDownloadResponse>('/api/subtitles/download', {
          items: chunk,
        });
        this.lastQuota.set(res.quota);
        aggregatedResults.push(...res.results);
        aggregatedWarnings.push(...res.warnings);
      }

      this.applyDownloadOutcome(aggregatedResults, aggregatedWarnings);
      const ctx = this.context();
      if (ctx) {
        await this.fetchTargets(ctx, this.initSeq, false);
      }
    } catch (err) {
      this.downloadError.set(
        err instanceof ApiError ? err.message : 'Batch subtitle download failed.',
      );
    } finally {
      this.downloading.set(false);
    }
  }

  private applyDownloadOutcome(
    results: DownloadSubtitleItemResult[],
    warnings: SubtitleWarningDTO[],
  ): void {
    const savedCount = results.filter((r) => r.status === 'saved').length;
    const stagedCount = results.filter((r) => r.status === 'staged').length;
    const failedCount = results.filter((r) => r.status === 'failed').length;

    this.downloadOutcome.set({
      savedCount,
      stagedCount,
      failedCount,
      results,
      warnings,
    });

    if (failedCount === 0 && (savedCount > 0 || stagedCount > 0)) {
      const totalOk = savedCount + stagedCount;
      this.toast.success(
        `Downloaded ${totalOk} subtitle${totalOk === 1 ? '' : 's'}`,
        stagedCount > 0 && savedCount === 0 ? 'Staged alongside active download' : undefined,
      );
    } else if (failedCount > 0 && (savedCount > 0 || stagedCount > 0)) {
      this.toast.warning(
        `${savedCount + stagedCount} subtitle(s) succeeded, ${failedCount} failed`,
        warnings[0]?.message,
      );
    } else if (failedCount > 0) {
      this.toast.error('Subtitle download failed', warnings[0]?.message);
    }
  }

  private async initializeForContext(ctx: SubtitlePickerContext): Promise<void> {
    const seq = ++this.initSeq;
    this.targetsError.set(null);
    this.seriesMode.set('single');
    this.searchQuery.set('');
    this.matchImdb.set(true);
    this.searchError.set(null);
    this.searchResults.set([]);
    this.hasSearched.set(false);
    this.selectedCandidates.set([]);
    this.batchRows.set([]);
    this.batchMatchedLanguages.set([]);
    this.batchReleaseHint.set('');
    this.batchMatchImdb.set(true);
    this.batchError.set(null);
    this.selectedBatchTargetKeys.set(new Set());
    this.downloadError.set(null);
    this.downloadOutcome.set(null);
    this.lastQuota.set(null);

    if (ctx.initialTargets) {
      this.applyTargetsData(ctx.initialTargets, true);
    } else {
      this.targetsData.set(null);
    }

    await this.fetchTargets(ctx, seq, true);
  }

  private async fetchTargets(
    ctx: SubtitlePickerContext,
    seq: number,
    autoSearch: boolean,
  ): Promise<void> {
    this.loadingTargets.set(true);
    this.targetsError.set(null);
    try {
      const res = await this.api.get<SubtitleTargetsResponse>('/api/subtitles/targets', {
        mediaType: ctx.mediaType,
        imdbId: ctx.imdbId,
      });
      if (seq !== this.initSeq) return;
      this.applyTargetsData(res, autoSearch);
      this.targetsUpdated.emit(res);

      if (autoSearch && res.hasConfiguredProvider && this.activeTarget()) {
        await this.runSingleSearch();
      }
    } catch (err) {
      if (seq !== this.initSeq) return;
      this.targetsError.set(
        err instanceof ApiError ? err.message : 'Unable to load subtitle targets.',
      );
    } finally {
      if (seq === this.initSeq) {
        this.loadingTargets.set(false);
      }
    }
  }

  private applyTargetsData(res: SubtitleTargetsResponse, resetLanguages: boolean): void {
    this.targetsData.set(res);
    if (resetLanguages) {
      this.selectedLanguages.set(resolveInitialSubtitleLanguages(res.preferredLanguages));
    }

    if (res.mediaType === 'series') {
      const groups = groupSubtitleTargetsBySeason(res.targets);
      if (groups.length > 0 && !groups.some((g) => g.season === this.activeSeason())) {
        this.activeSeason.set(groups[0].season);
      }
      this.syncDefaultTargetsForCurrentSeason();
    } else {
      const currentKey = this.activeTargetKey();
      const stillExists = currentKey && res.targets.some((t) => t.targetKey === currentKey);
      if (!stillExists) {
        const preferred = res.targets.find(isSubtitleTargetActionable) ?? res.targets[0] ?? null;
        this.activeTargetKey.set(preferred?.targetKey ?? null);
      }
    }
  }

  private syncDefaultTargetsForCurrentSeason(): void {
    const targets = this.currentSeasonTargets();
    const currentKey = this.activeTargetKey();
    if (!currentKey || !targets.some((t) => t.targetKey === currentKey)) {
      const preferred = targets.find(isSubtitleTargetActionable) ?? targets[0] ?? null;
      this.activeTargetKey.set(preferred?.targetKey ?? null);
    }
    const actionableKeys = new Set(this.actionableSeasonTargets().map((t) => t.targetKey));
    const pruned = new Set(
      [...this.selectedBatchTargetKeys()].filter((k) => actionableKeys.has(k)),
    );
    if (pruned.size === 0 && actionableKeys.size > 0) {
      this.selectMissingSeasonTargets();
    } else {
      this.selectedBatchTargetKeys.set(pruned);
    }
  }
}
