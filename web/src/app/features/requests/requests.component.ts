import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  OnDestroy,
  OnInit,
  computed,
  effect,
  inject,
  signal,
} from '@angular/core';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { NgIcon, provideIcons } from '@ng-icons/core';
import {
  lucideAlertTriangle,
  lucideArrowDownWideNarrow,
  lucideArrowUpNarrowWide,
  lucideCheck,
  lucideChevronDown,
  lucideChevronUp,
  lucideClock,
  lucideDownload,
  lucideExternalLink,
  lucideEyeOff,
  lucideInbox,
  lucideListChecks,
  lucideRefreshCw,
  lucideRotateCcw,
  lucideX,
} from '@ng-icons/lucide';
import { HlmAlert, HlmAlertDescription } from '@spartan-ng/helm/alert';
import { HlmBadge } from '@spartan-ng/helm/badge';
import { HlmButton } from '@spartan-ng/helm/button';
import { HlmCard } from '@spartan-ng/helm/card';
import { HlmCheckbox } from '@spartan-ng/helm/checkbox';
import { HlmInput } from '@spartan-ng/helm/input';
import { HlmProgress, HlmProgressIndicator } from '@spartan-ng/helm/progress';
import { HlmSwitch } from '@spartan-ng/helm/switch';
import type { Subscription } from 'rxjs';
import { ApiError, ApiService } from '../../core/api.service';
import { AuthService } from '../../core/auth.service';
import { DownloadsStoreService } from '../../core/downloads-store.service';
import type {
  CatalogMediaType,
  RequestDTO,
  RequestItemDTO,
  RequestResponse,
  RequestSortBy,
  RequestSortDir,
  RequestStatusCounts,
  RequestsListResponse,
} from '../../core/models';
import {
  mergeFocusedRequestIntoList,
  parseFocusedRequestIdParam,
} from '../../core/notifications.utils';
import { ToastService } from '../../core/toast.service';
import { PaginationComponent } from '../../shared/pagination.component';
import { SourcePickerComponent, type SourcePickerContext } from '../title/source-picker.component';
import {
  DEFAULT_REQUEST_SORT_BY,
  DEFAULT_REQUEST_SORT_DIR,
  type MovieInlineDetails,
  type RequestFilterTab,
  type RequestTimelineEvent,
  type RequestVisibilityMode,
  buildEpisodeTimestamp,
  buildRequestTimeline,
  buildRequestsListParams,
  canHideRequest,
  canSelectRequestForBulkAction,
  formatBulkHideSummary,
  formatBulkUnhideSummary,
  formatEpisodeCode,
  formatMediaTypeLabel,
  formatRequestSummaryCounts,
  formatSortDirLabel,
  formatStatusLabel,
  getAvailableSortOptions,
  getEligibleBulkRequestIds,
  getMovieInlineDetails,
  getRequestTabCount,
  isDirectDownloadRequest,
  isRequestQueuingOnly,
  isRequestSortBy,
  normalizeSortByForContext,
  pruneSelectedRequestIds,
  shouldReturnToActiveAfterHiddenLoad,
  shouldShowExpandToggle,
  toggleRequestSortDir,
} from './requests.utils';

@Component({
  selector: 'app-requests',
  standalone: true,
  imports: [
    RouterLink,
    HlmAlert,
    HlmAlertDescription,
    HlmBadge,
    HlmButton,
    HlmCard,
    HlmCheckbox,
    HlmInput,
    HlmProgress,
    HlmProgressIndicator,
    HlmSwitch,
    NgIcon,
    PaginationComponent,
    SourcePickerComponent,
  ],
  viewProviders: [
    provideIcons({
      lucideInbox,
      lucideRefreshCw,
      lucideDownload,
      lucideAlertTriangle,
      lucideArrowDownWideNarrow,
      lucideArrowUpNarrowWide,
      lucideCheck,
      lucideListChecks,
      lucideRotateCcw,
      lucideChevronDown,
      lucideChevronUp,
      lucideClock,
      lucideExternalLink,
      lucideEyeOff,
      lucideX,
    }),
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="space-y-5">
      <div class="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 class="text-xl font-bold tracking-tight">
            {{ auth.isAdmin() ? 'All Requests' : 'My Requests' }}
          </h1>
          <p class="mt-0.5 text-sm text-muted-foreground">
            @if (auth.isAdmin()) {
              Review user requests, fulfill with HTTP streams or external library uploads, reject with reason, or reopen declined items.
            } @else {
              Track live status and itemized episode progress for your media requests.
            }
          </p>
        </div>

        <div class="flex items-center gap-2">
          <span
            hlmBadge
            variant="secondary"
            class="font-mono text-[10.5px]"
            [class.bg-emerald-500/15]="store.connected()"
            [class.text-emerald-600]="store.connected()"
            [class.dark:text-emerald-400]="store.connected()"
          >
            {{ store.connected() ? '● LIVE' : store.reconnecting() ? '○ RECONNECTING' : '○ OFFLINE' }}
          </span>
          <button
            hlmBtn
            type="button"
            variant="outline"
            size="sm"
            [disabled]="loading()"
            (click)="refreshCurrentPage()"
          >
            <ng-icon name="lucideRefreshCw" size="14" [class.animate-spin]="loading()" />
            Refresh
          </button>
        </div>
      </div>

      <!-- Status Filter Tabs (bypassed in Hidden view) -->
      @if (visibilityMode() === 'active') {
        <div class="flex gap-1.5 overflow-x-auto no-scrollbar">
          @for (tab of filterTabs; track tab.key) {
            <button
              hlmBtn
              type="button"
              size="sm"
              class="shrink-0 rounded-full"
              [variant]="activeTab() === tab.key ? 'default' : 'outline'"
              (click)="selectTab(tab.key)"
            >
              {{ tab.label }}
              <span class="ml-1 font-mono text-[10px] opacity-75">({{ tabCount(tab.key) }})</span>
            </button>
          }
        </div>
      } @else {
        <div class="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-muted/30 px-4 py-2.5">
          <div class="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
            <ng-icon name="lucideEyeOff" size="14" class="shrink-0" />
            <span>
              Viewing hidden requests (<strong class="font-mono text-foreground">{{ hiddenCount() }}</strong>)
            </span>
          </div>
          <button
            hlmBtn
            type="button"
            variant="outline"
            size="sm"
            [disabled]="loading()"
            (click)="toggleVisibilityMode()"
          >
            Back to Active
          </button>
        </div>
      }

      <!-- Sort & Multi-Select Toolbar (Active & Hidden views) -->
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex flex-wrap items-center gap-2">
          <label class="flex items-center gap-2 text-xs text-muted-foreground">
            <span class="shrink-0 font-medium">Sort</span>
            <select
              aria-label="Sort requests by"
              class="h-8 rounded-md border border-input bg-background px-2.5 text-xs text-foreground"
              [value]="sortBy()"
              [disabled]="loading()"
              (change)="onSortByChange($any($event.target).value)"
            >
              @for (opt of availableSortOptions(); track opt.key) {
                <option [value]="opt.key">{{ opt.label }}</option>
              }
            </select>
          </label>
          <button
            hlmBtn
            type="button"
            variant="outline"
            size="sm"
            class="h-8 gap-1.5 px-2.5 text-xs"
            [disabled]="loading()"
            [attr.aria-label]="'Sort direction: ' + (sortDir() === 'desc' ? 'Descending' : 'Ascending') + '. Click to toggle.'"
            [title]="sortDir() === 'desc' ? 'Descending (click for ascending)' : 'Ascending (click for descending)'"
            (click)="toggleSortDir()"
          >
            <ng-icon
              [name]="sortDir() === 'desc' ? 'lucideArrowDownWideNarrow' : 'lucideArrowUpNarrowWide'"
              size="14"
            />
            <span>{{ sortDirLabel() }}</span>
          </button>
        </div>

        <div class="flex items-center gap-2">
          <button
            hlmBtn
            type="button"
            [variant]="selectMode() ? 'secondary' : 'outline'"
            size="sm"
            class="h-8 gap-1.5"
            [disabled]="bulkBusy() || (!selectMode() && displayedRequests().length === 0)"
            (click)="toggleSelectMode()"
          >
            <ng-icon [name]="selectMode() ? 'lucideCheck' : 'lucideListChecks'" size="14" />
            {{ selectMode() ? 'Done' : 'Select' }}
          </button>
        </div>
      </div>

      @if (selectMode()) {
        <div class="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-border bg-muted/40 px-3.5 py-2.5">
          <div class="flex flex-wrap items-center gap-2 text-xs">
            <span class="font-semibold text-foreground">
              {{ selectedCount() }} selected
            </span>
            @if (visibilityMode() === 'active' && eligibleBulkIds().length < displayedRequests().length) {
              <span class="text-muted-foreground">
                ({{ eligibleBulkIds().length }} hideable on page)
              </span>
            }
          </div>

          <div class="flex flex-wrap items-center gap-1.5">
            <button
              hlmBtn
              type="button"
              variant="outline"
              size="sm"
              class="h-8 text-xs"
              [disabled]="bulkBusy() || eligibleBulkIds().length === 0 || allEligibleSelected()"
              (click)="selectAllEligibleOnPage()"
            >
              Select All ({{ eligibleBulkIds().length }})
            </button>
            <button
              hlmBtn
              type="button"
              variant="ghost"
              size="sm"
              class="h-8 text-xs"
              [disabled]="bulkBusy() || selectedCount() === 0"
              (click)="clearSelection()"
            >
              Clear
            </button>
            @if (visibilityMode() === 'hidden') {
              <button
                hlmBtn
                type="button"
                size="sm"
                class="h-8 gap-1.5 text-xs"
                [disabled]="bulkBusy() || selectedCount() === 0"
                (click)="submitBulkUnhide()"
              >
                <ng-icon name="lucideRotateCcw" size="13" />
                {{ bulkBusy() ? 'Restoring...' : 'Restore (' + selectedCount() + ')' }}
              </button>
            } @else {
              <button
                hlmBtn
                type="button"
                size="sm"
                class="h-8 gap-1.5 text-xs"
                [disabled]="bulkBusy() || selectedCount() === 0"
                (click)="submitBulkHide()"
              >
                <ng-icon name="lucideEyeOff" size="13" />
                {{ bulkBusy() ? 'Hiding...' : 'Hide (' + selectedCount() + ')' }}
              </button>
            }
          </div>
        </div>
      }

      @if (loadError()) {
        <div hlmAlert variant="destructive">
          <div hlmAlertDescription>{{ loadError() }}</div>
        </div>
      }

      @if (focusedRequestMissing(); as missingId) {
        <div
          class="flex items-center justify-between gap-3 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-2.5 text-xs text-amber-700 dark:text-amber-300"
        >
          <span>Request #{{ missingId }} could not be found or is no longer available.</span>
          <button
            hlmBtn
            type="button"
            variant="ghost"
            size="xs"
            (click)="clearFocusedRequest()"
          >
            Dismiss
          </button>
        </div>
      }

      <!-- Requests List -->
      <div class="space-y-3">
        @for (req of displayedRequests(); track req.id) {
          @let expandable = canExpand(req);
          @let isOpen = expandable && expandedIds().has(req.id);
          @let isFocused = focusedRequestId() === req.id;
          @let selectable = canSelectForBulk(req);
          @let isSelected = selectMode() && selectedIds().has(req.id);
          @let timeline = requestTimeline(req);
          @let movieDetails = movieInlineDetails(req);
          <section
            hlmCard
            [attr.data-request-id]="req.id"
            class="gap-0 overflow-hidden py-0 transition-shadow"
            [class.ring-2]="isFocused"
            [class.ring-1]="isSelected && !isFocused"
            [class.ring-ring]="isFocused || isSelected"
            [class.border-ring]="isFocused || isSelected"
          >
            @if (isFocused) {
              <div class="accent-tint-bg flex items-center justify-between gap-2 border-b border-border px-4 py-1.5 text-[11px] font-medium accent-text">
                <span>Highlighted request #{{ req.id }}</span>
                <button
                  type="button"
                  class="rounded px-1.5 py-0.5 text-[11px] font-semibold hover:bg-background/40"
                  (click)="clearFocusedRequest()"
                >
                  Clear highlight
                </button>
              </div>
            }
            <div class="flex flex-col gap-3 p-4 sm:flex-row sm:items-start sm:justify-between">
              <div class="flex min-w-0 flex-1 items-start gap-3.5">
                @if (selectMode()) {
                  <div
                    class="flex pt-1"
                    [title]="selectable ? (isSelected ? 'Deselect request' : 'Select request') : 'Active or pending requests cannot be hidden'"
                  >
                    <hlm-checkbox
                      [checked]="isSelected"
                      [disabled]="!selectable || bulkBusy()"
                      [aria-label]="'Select ' + req.title"
                      (checkedChange)="toggleRequestSelection(req, $event)"
                    />
                  </div>
                }
                <a
                  [routerLink]="['/title', req.mediaType, req.imdbId]"
                  class="h-16 w-11 shrink-0 overflow-hidden rounded-lg border border-border bg-muted shadow-xs"
                  style="background: linear-gradient(135deg, #0e4d64 0%, #0b1120 100%)"
                >
                  @if (req.posterUrl) {
                    <img
                      [src]="req.posterUrl"
                      [alt]="req.title"
                      loading="lazy"
                      class="h-full w-full object-cover"
                      (error)="$any($event.target).style.display = 'none'"
                    />
                  }
                </a>

                <div class="min-w-0 flex-1 space-y-1.5">
                  <div class="flex flex-wrap items-center gap-1.5">
                    <a
                      [routerLink]="['/title', req.mediaType, req.imdbId]"
                      class="break-words text-sm font-bold text-foreground hover:underline"
                    >
                      {{ req.title }}
                    </a>
                    @if (req.year) {
                      <span class="text-xs text-muted-foreground">{{ req.year }}</span>
                    }
                    <span
                      hlmBadge
                      variant="outline"
                      class="font-mono text-[10px]"
                      [class.border-indigo-500/30]="req.mediaType === 'movie'"
                      [class.bg-indigo-500/10]="req.mediaType === 'movie'"
                      [class.text-indigo-600]="req.mediaType === 'movie'"
                      [class.dark:text-indigo-400]="req.mediaType === 'movie'"
                      [class.border-cyan-500/30]="req.mediaType === 'series'"
                      [class.bg-cyan-500/10]="req.mediaType === 'series'"
                      [class.text-cyan-700]="req.mediaType === 'series'"
                      [class.dark:text-cyan-400]="req.mediaType === 'series'"
                    >
                      {{ mediaTypeLabel(req.mediaType) }}
                    </span>
                    @let queuingOnly = isQueuingOnly(req);
                    <span
                      hlmBadge
                      class="font-mono text-[10px]"
                      [variant]="req.status === 'declined' || req.status === 'failed' ? 'destructive' : req.status === 'available' || queuingOnly ? 'secondary' : 'outline'"
                      [class.bg-emerald-500/15]="req.status === 'available'"
                      [class.text-emerald-600]="req.status === 'available'"
                      [class.dark:text-emerald-400]="req.status === 'available'"
                      [class.bg-sky-500/15]="req.status === 'downloading' && !queuingOnly"
                      [class.text-sky-600]="req.status === 'downloading' && !queuingOnly"
                      [class.dark:text-sky-400]="req.status === 'downloading' && !queuingOnly"
                    >
                      {{ queuingOnly ? 'QUEUING' : statusLabel(req.status) }}
                      @if (auth.isAdmin() && req.fulfillmentMode === 'external') { · EXTERNAL }
                      @if (auth.isAdmin() && req.fulfillmentMode === 'mixed') { · MIXED }
                    </span>

                    @if (isDirectDownload(req)) {
                      <span
                        hlmBadge
                        variant="outline"
                        class="border-border bg-muted/60 font-mono text-[10px] text-muted-foreground"
                        title="Queued via admin direct download"
                      >
                        Direct
                      </span>
                    }

                    @if (req.hidden) {
                      <span
                        hlmBadge
                        variant="outline"
                        class="font-mono text-[10px] text-muted-foreground"
                      >
                        HIDDEN
                      </span>
                    }

                    @if (auth.isAdmin() && req.hasOverlap) {
                      <span
                        hlmBadge
                        variant="secondary"
                        class="gap-1 bg-amber-500/15 font-mono text-[10px] text-amber-600 dark:text-amber-400"
                        [title]="overlapTooltip(req)"
                      >
                        <ng-icon name="lucideAlertTriangle" size="11" />
                        OVERLAP
                      </span>
                    }
                  </div>

                  @if (req.mediaType === 'series' || (auth.isAdmin() && req.username)) {
                    <div class="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground">
                      @if (auth.isAdmin() && req.username) {
                        <span>
                          {{ isDirectDownload(req) ? 'Direct download by' : 'Requested by' }}
                          <strong class="text-foreground">{{ req.username }}</strong>
                        </span>
                      }
                      @if (req.mediaType === 'series') {
                        @if (auth.isAdmin() && req.username) {
                          <span aria-hidden="true">·</span>
                        }
                        <span>{{ summaryCounts(req) }}</span>
                      }
                    </div>
                  }

                  @if (timeline.length > 0) {
                    <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] text-muted-foreground">
                      @for (entry of timeline; track entry.kind) {
                        <span
                          class="inline-flex items-center gap-1"
                          [class.text-emerald-600]="entry.tone === 'success'"
                          [class.dark:text-emerald-400]="entry.tone === 'success'"
                          [class.text-destructive]="entry.tone === 'destructive'"
                          [title]="entry.fullTitle"
                        >
                          <ng-icon name="lucideClock" size="11" class="shrink-0 opacity-75" />
                          <span class="font-medium">{{ entry.label }}</span>
                          <span>{{ entry.formatted }}</span>
                        </span>
                      }
                    </div>
                  }

                  @if (req.note) {
                    <div class="break-words text-xs text-muted-foreground/90">
                      Note: "{{ req.note }}"
                    </div>
                  }

                  @if (req.mediaType === 'movie') {
                    @if (movieDetails.declineReason) {
                      <div class="break-words text-xs text-destructive">
                        Reason: {{ movieDetails.declineReason }}
                      </div>
                    }
                    @if (movieDetails.fulfillmentNote) {
                      <div class="break-words text-xs text-emerald-600 dark:text-emerald-400">
                        Fulfillment note: {{ movieDetails.fulfillmentNote }}
                      </div>
                    }
                  } @else {
                    @if (req.declineReason && (req.status === 'declined' || req.items.length <= 1)) {
                      <div class="break-words text-xs text-destructive">
                        Reason: {{ req.declineReason }}
                      </div>
                    }

                    @if (req.fulfillmentNote && req.items.length <= 1) {
                      <div class="break-words text-xs text-emerald-600 dark:text-emerald-400">
                        Fulfillment note: {{ req.fulfillmentNote }}
                      </div>
                    }
                  }

                  @if (auth.isAdmin() && req.hasOverlap && req.overlappingRequests && req.overlappingRequests.length > 0) {
                    <div class="break-words text-[11px] text-amber-600 dark:text-amber-400">
                      Overlaps with {{ overlapTooltip(req) }}
                    </div>
                  }

                  @if (req.status === 'downloading') {
                    <div class="max-w-xs space-y-1 pt-1">
                      <hlm-progress [value]="req.progress" [max]="100" class="h-1.5">
                        <hlm-progress-indicator />
                      </hlm-progress>
                      <div class="font-mono text-[10.5px] text-muted-foreground">
                        {{ isQueuingOnly(req) ? 'Queuing...' : 'Downloading ' + Math.round(req.progress) + '%' }}
                      </div>
                    </div>
                  }
                </div>
              </div>

              <!-- Action Buttons (Strict RBAC separation) -->
              @if (hasActionButtons(req)) {
                <div class="flex flex-wrap items-center gap-1.5 sm:shrink-0 sm:justify-end">
                  @if (expandable) {
                    <button
                      hlmBtn
                      type="button"
                      variant="outline"
                      size="sm"
                      [attr.aria-expanded]="isOpen"
                      (click)="toggleExpanded(req.id)"
                    >
                      <ng-icon [name]="isOpen ? 'lucideChevronUp' : 'lucideChevronDown'" size="14" />
                      {{ isOpen ? 'Hide Episodes' : 'Episodes (' + req.items.length + ')' }}
                    </button>
                  }

                  @if (auth.isAdmin()) {
                    @if (req.counts.pending > 0 || req.counts.failed > 0) {
                      <button
                        hlmBtn
                        type="button"
                        size="sm"
                        [disabled]="busyRequestId() === req.id"
                        (click)="openFulfillPicker(req)"
                      >
                        <ng-icon name="lucideDownload" size="14" />
                        Fulfill
                      </button>
                    }

                    @if (hasExternalEligibleItems(req)) {
                      <button
                        hlmBtn
                        type="button"
                        variant="secondary"
                        size="sm"
                        [disabled]="busyRequestId() === req.id"
                        (click)="openExternalModal(req)"
                      >
                        External
                      </button>
                    }

                    @if (hasDeclineEligibleItems(req)) {
                      <button
                        hlmBtn
                        type="button"
                        variant="destructive"
                        size="sm"
                        [disabled]="busyRequestId() === req.id"
                        (click)="openRejectModal(req)"
                      >
                        Reject
                      </button>
                    }

                    @if (req.counts.declined > 0) {
                      <button
                        hlmBtn
                        type="button"
                        variant="outline"
                        size="sm"
                        [disabled]="busyRequestId() === req.id"
                        (click)="reopenItems(req)"
                      >
                        <ng-icon name="lucideRotateCcw" size="13" />
                        Reopen
                      </button>
                    }

                    @if (canAdminCancel(req)) {
                      <button
                        hlmBtn
                        type="button"
                        variant="ghost"
                        size="sm"
                        class="text-destructive hover:text-destructive"
                        [disabled]="busyRequestId() === req.id"
                        (click)="cancelRequest(req)"
                      >
                        Cancel
                      </button>
                    }
                  } @else if (req.status === 'pending') {
                    <button
                      hlmBtn
                      type="button"
                      variant="destructive"
                      size="sm"
                      [disabled]="busyRequestId() === req.id"
                      (click)="cancelRequest(req)"
                    >
                      Cancel
                    </button>
                  }

                  @if (req.hidden) {
                    <button
                      hlmBtn
                      type="button"
                      variant="outline"
                      size="sm"
                      [disabled]="busyRequestId() === req.id"
                      (click)="restoreRequest(req)"
                    >
                      <ng-icon name="lucideRotateCcw" size="13" />
                      Restore
                    </button>
                  } @else if (canHide(req)) {
                    <button
                      hlmBtn
                      type="button"
                      variant="outline"
                      size="sm"
                      [disabled]="busyRequestId() === req.id"
                      (click)="hideRequest(req)"
                    >
                      <ng-icon name="lucideEyeOff" size="13" />
                      Hide
                    </button>
                  }
                </div>
              }
            </div>

            <!-- Expandable Per-Episode Details (Series only) -->
            @if (isOpen) {
              <div class="border-t border-border bg-muted/30 px-4 py-3">
                <div class="flex flex-wrap gap-2">
                  @for (item of req.items; track item.id) {
                    @let epTime = episodeTimestamp(item);
                    <div class="inline-flex max-w-full flex-wrap items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 py-1.5 text-xs">
                      <span class="font-mono font-semibold text-foreground">
                        {{ episodeCode(item.season, item.episode) }}
                      </span>
                      @if (item.episodeTitle) {
                        <span class="max-w-44 truncate text-muted-foreground">{{ item.episodeTitle }}</span>
                      }
                      <span
                        hlmBadge
                        class="font-mono text-[10px]"
                        [variant]="item.status === 'declined' || item.status === 'failed' ? 'destructive' : 'secondary'"
                        [class.bg-emerald-500/15]="item.status === 'available'"
                        [class.text-emerald-600]="item.status === 'available'"
                        [class.dark:text-emerald-400]="item.status === 'available'"
                        [class.bg-sky-500/15]="item.status === 'downloading'"
                        [class.text-sky-600]="item.status === 'downloading'"
                        [class.dark:text-sky-400]="item.status === 'downloading'"
                      >
                        {{ statusLabel(item.status) }}
                        @if (item.status === 'downloading' && item.progress > 0) {
                          · {{ Math.round(item.progress) }}%
                        }
                        @if (auth.isAdmin() && item.fulfillmentMethod === 'external') {
                          · EXT
                        }
                      </span>

                      @if (epTime) {
                        <span
                          class="text-[11px] text-muted-foreground"
                          [class.text-emerald-600]="epTime.tone === 'success'"
                          [class.dark:text-emerald-400]="epTime.tone === 'success'"
                          [class.text-destructive]="epTime.tone === 'destructive'"
                          [title]="epTime.fullTitle"
                        >
                          {{ epTime.label }} {{ epTime.formatted }}
                        </span>
                      }

                      @if (item.declineReason) {
                        <span class="break-words text-destructive">— {{ item.declineReason }}</span>
                      }
                      @if (item.fulfillmentNote) {
                        <span class="break-words text-emerald-600 dark:text-emerald-400">— {{ item.fulfillmentNote }}</span>
                      }

                      @if (auth.isAdmin() && item.status === 'declined') {
                        <button
                          hlmBtn
                          type="button"
                          variant="outline"
                          size="sm"
                          class="h-6 px-2 text-[11px]"
                          [disabled]="busyRequestId() === req.id"
                          (click)="reopenItems(req, [item.id])"
                        >
                          <ng-icon name="lucideRotateCcw" size="11" />
                          Reopen
                        </button>
                      }
                    </div>
                  }
                </div>
              </div>
            }
          </section>
        } @empty {
          @if (loading()) {
            <div class="flex items-center justify-center gap-2 rounded-2xl border border-border bg-muted/20 px-6 py-12 text-xs text-muted-foreground">
              <ng-icon name="lucideRefreshCw" size="15" class="animate-spin" />
              Loading requests...
            </div>
          } @else {
            <div class="rounded-2xl border border-dashed border-border bg-muted/20 px-6 py-12 text-center">
              <div class="mx-auto flex h-11 w-11 items-center justify-center rounded-full bg-muted text-muted-foreground">
                <ng-icon [name]="visibilityMode() === 'hidden' ? 'lucideEyeOff' : 'lucideInbox'" size="20" />
              </div>
              <h2 class="mt-3 text-sm font-semibold text-foreground">
                {{ visibilityMode() === 'hidden' ? 'No hidden requests' : 'No requests in this view' }}
              </h2>
              <p class="mt-1 text-xs text-muted-foreground">
                @if (visibilityMode() === 'hidden') {
                  Finished requests you hide will appear here so you can restore them anytime.
                } @else if (auth.isAdmin()) {
                  User media requests will appear here automatically via live updates.
                } @else {
                  Search the catalog to request movies or TV episodes for your library.
                }
              </p>
              <div class="mt-4">
                @if (visibilityMode() === 'hidden') {
                  <button hlmBtn type="button" variant="outline" size="sm" (click)="toggleVisibilityMode()">
                    Back to Active
                  </button>
                } @else {
                  <a hlmBtn routerLink="/search" size="sm">Browse Catalog</a>
                }
              </div>
            </div>
          }
        }
      </div>

      <app-pagination
        [page]="page()"
        [pageSize]="pageSize"
        [total]="total()"
        [totalPages]="totalPages()"
        [disabled]="loading()"
        (pageChange)="onPageChange($event)"
      />

      <!-- Bottom Hidden (N) / Back to Active Toggle (D04, D10) -->
      @if (visibilityMode() === 'hidden' || hiddenCount() > 0) {
        <div class="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card/60 px-4 py-3">
          <div class="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
            <ng-icon
              [name]="visibilityMode() === 'hidden' ? 'lucideInbox' : 'lucideEyeOff'"
              size="14"
              class="shrink-0"
            />
            @if (visibilityMode() === 'hidden') {
              <span class="truncate">Showing hidden requests ({{ hiddenCount() }})</span>
            } @else {
              <span class="truncate">
                {{ hiddenCount() }} hidden request{{ hiddenCount() === 1 ? '' : 's' }} archived from your active list
              </span>
            }
          </div>
          <button
            hlmBtn
            type="button"
            variant="outline"
            size="sm"
            class="shrink-0"
            [disabled]="loading()"
            (click)="toggleVisibilityMode()"
          >
            @if (visibilityMode() === 'hidden') {
              Back to Active
            } @else {
              Hidden ({{ hiddenCount() }})
            }
          </button>
        </div>
      }
    </div>

    <!-- Admin: Mark Fulfilled Externally Modal -->
    @if (auth.isAdmin() && externalModalReq(); as req) {
      <div
        class="fixed inset-0 z-50 flex items-end justify-center bg-black/65 backdrop-blur-xs sm:items-center sm:p-4"
        (click)="externalModalReq.set(null)"
      >
        <div
          class="flex max-h-[90dvh] w-full max-w-md flex-col overflow-hidden rounded-t-2xl border border-border bg-card pb-safe shadow-2xl sm:rounded-2xl sm:pb-0"
          role="dialog"
          aria-modal="true"
          aria-label="Mark Fulfilled Externally"
          (click)="$event.stopPropagation()"
        >
          <div class="mx-auto mt-2 h-1 w-10 rounded-full bg-muted-foreground/30 sm:hidden"></div>
          <div class="flex items-center justify-between border-b border-border px-5 py-3.5">
            <h3 class="text-base font-semibold">Mark Fulfilled (External)</h3>
            <button
              hlmBtn
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Close modal"
              (click)="externalModalReq.set(null)"
            >
              <ng-icon name="lucideX" size="16" />
            </button>
          </div>
          <div class="flex-1 space-y-3.5 overflow-y-auto p-5">
            <p class="text-xs text-muted-foreground">
              Select items for <strong>{{ req.title }}</strong> that were added to your media library outside the built-in downloader:
            </p>
            <div class="max-h-52 divide-y divide-border overflow-y-auto rounded-xl border border-border">
              @for (item of externalEligibleItems(); track item.id) {
                <label class="flex cursor-pointer items-center gap-2.5 px-3 py-2 text-xs hover:bg-muted/40">
                  <hlm-checkbox
                    [checked]="modalSelectedItemIds().has(item.id)"
                    (checkedChange)="toggleModalItem(item.id, $event)"
                  />
                  <span class="font-mono text-muted-foreground">{{ episodeCode(item.season, item.episode) }}</span>
                  <span class="truncate font-medium text-foreground">
                    {{ item.episodeTitle || req.title }}
                  </span>
                  <span hlmBadge variant="outline" class="ml-auto font-mono text-[9.5px]">
                    {{ statusLabel(item.status) }}
                  </span>
                </label>
              }
            </div>

            <div class="space-y-1.5">
              <label for="ext-note" class="text-xs font-medium text-muted-foreground">Optional note</label>
              <input
                id="ext-note"
                hlmInput
                placeholder="e.g. Added manually to Jellyfin library"
                [value]="modalText()"
                (input)="modalText.set($any($event.target).value)"
              />
            </div>

            <label class="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
              <hlm-switch [checked]="modalTriggerRefresh()" (checkedChange)="modalTriggerRefresh.set($event)" />
              Trigger Jellyfin library refresh
            </label>

            @if (modalError()) {
              <div hlmAlert variant="destructive">
                <div hlmAlertDescription>{{ modalError() }}</div>
              </div>
            }
          </div>
          <div class="flex justify-end gap-2 border-t border-border px-5 py-3">
            <button hlmBtn type="button" variant="outline" [disabled]="modalSubmitting()" (click)="externalModalReq.set(null)">
              Cancel
            </button>
            <button
              hlmBtn
              type="button"
              [disabled]="modalSubmitting() || modalSelectedItemIds().size === 0"
              (click)="submitExternalModal()"
            >
              <ng-icon name="lucideCheck" size="15" />
              {{ modalSubmitting() ? 'Saving...' : 'Mark Fulfilled' }}
            </button>
          </div>
        </div>
      </div>
    }

    <!-- Admin: Reject Request / Episodes Modal -->
    @if (auth.isAdmin() && rejectModalReq(); as req) {
      <div
        class="fixed inset-0 z-50 flex items-end justify-center bg-black/65 backdrop-blur-xs sm:items-center sm:p-4"
        (click)="rejectModalReq.set(null)"
      >
        <div
          class="flex max-h-[90dvh] w-full max-w-md flex-col overflow-hidden rounded-t-2xl border border-border bg-card pb-safe shadow-2xl sm:rounded-2xl sm:pb-0"
          role="dialog"
          aria-modal="true"
          aria-label="Reject Request"
          (click)="$event.stopPropagation()"
        >
          <div class="mx-auto mt-2 h-1 w-10 rounded-full bg-muted-foreground/30 sm:hidden"></div>
          <div class="flex items-center justify-between border-b border-border px-5 py-3.5">
            <h3 class="text-base font-semibold">Reject Request / Episodes</h3>
            <button
              hlmBtn
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Close modal"
              (click)="rejectModalReq.set(null)"
            >
              <ng-icon name="lucideX" size="16" />
            </button>
          </div>
          <div class="flex-1 space-y-3.5 overflow-y-auto p-5">
            <p class="text-xs text-muted-foreground">
              Select the items to reject for <strong>{{ req.title }}</strong> and provide a clear reason for the requester:
            </p>
            <div class="max-h-52 divide-y divide-border overflow-y-auto rounded-xl border border-border">
              @for (item of rejectEligibleItems(); track item.id) {
                <label class="flex cursor-pointer items-center gap-2.5 px-3 py-2 text-xs hover:bg-muted/40">
                  <hlm-checkbox
                    [checked]="modalSelectedItemIds().has(item.id)"
                    (checkedChange)="toggleModalItem(item.id, $event)"
                  />
                  <span class="font-mono text-muted-foreground">{{ episodeCode(item.season, item.episode) }}</span>
                  <span class="truncate font-medium text-foreground">
                    {{ item.episodeTitle || req.title }}
                  </span>
                </label>
              }
            </div>

            <div class="flex flex-wrap gap-1.5">
              @for (preset of rejectPresets; track preset) {
                <button
                  hlmBtn
                  type="button"
                  variant="outline"
                  size="sm"
                  class="h-7 rounded-full px-2.5 text-xs"
                  (click)="modalText.set(preset)"
                >
                  {{ preset }}
                </button>
              }
            </div>

            <div class="space-y-1.5">
              <label for="reject-reason" class="text-xs font-medium text-muted-foreground">
                Rejection reason (required)
              </label>
              <input
                id="reject-reason"
                hlmInput
                placeholder="Reason shown to requester..."
                [value]="modalText()"
                (input)="modalText.set($any($event.target).value)"
              />
            </div>

            @if (modalError()) {
              <div hlmAlert variant="destructive">
                <div hlmAlertDescription>{{ modalError() }}</div>
              </div>
            }
          </div>
          <div class="flex justify-end gap-2 border-t border-border px-5 py-3">
            <button hlmBtn type="button" variant="outline" [disabled]="modalSubmitting()" (click)="rejectModalReq.set(null)">
              Cancel
            </button>
            <button
              hlmBtn
              type="button"
              variant="destructive"
              [disabled]="modalSubmitting() || modalSelectedItemIds().size === 0 || modalText().trim().length === 0"
              (click)="submitRejectModal()"
            >
              {{ modalSubmitting() ? 'Rejecting...' : 'Reject Selected' }}
            </button>
          </div>
        </div>
      </div>
    }

    <!-- Admin: Pre-loaded Source Picker & Per-Season Batch Matcher for Atomic Fulfillment -->
    @if (auth.isAdmin()) {
      <app-source-picker
        [context]="fulfillPickerContext()"
        (closed)="fulfillPickerContext.set(null)"
        (completed)="onFulfillmentCompleted()"
      />
    }
  `,
})
export class RequestsComponent implements OnInit, OnDestroy {
  protected readonly auth = inject(AuthService);
  protected readonly store = inject(DownloadsStoreService);
  private readonly api = inject(ApiService);
  private readonly toast = inject(ToastService);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly elementRef = inject(ElementRef<HTMLElement>);

  protected readonly Math = Math;
  protected readonly pageSize = 20;

  protected readonly filterTabs: ReadonlyArray<{ key: RequestFilterTab; label: string }> = [
    { key: 'all', label: 'All' },
    { key: 'pending', label: 'Pending' },
    { key: 'active', label: 'Active' },
    { key: 'partial_failed', label: 'Partial / Failed' },
    { key: 'completed', label: 'Completed' },
    { key: 'declined', label: 'Declined' },
  ];

  protected readonly rejectPresets = [
    'No playable sources available',
    'Episode not released yet',
    'Requested quality unavailable',
  ];

  protected readonly visibilityMode = signal<RequestVisibilityMode>('active');
  protected readonly hiddenCount = this.store.hiddenRequestCount;
  protected readonly activeTab = signal<RequestFilterTab>('all');
  protected readonly sortBy = signal<RequestSortBy>(DEFAULT_REQUEST_SORT_BY);
  protected readonly sortDir = signal<RequestSortDir>(DEFAULT_REQUEST_SORT_DIR);
  protected readonly selectMode = signal<boolean>(false);
  protected readonly selectedIds = signal<Set<number>>(new Set());
  protected readonly bulkBusy = signal<boolean>(false);
  protected readonly page = signal<number>(1);
  protected readonly total = signal<number>(0);
  protected readonly totalPages = signal<number>(1);
  protected readonly statusCounts = signal<RequestStatusCounts>({
    all: 0,
    pending: 0,
    active: 0,
    partialFailed: 0,
    completed: 0,
    declined: 0,
  });
  protected readonly requests = signal<RequestDTO[]>([]);
  protected readonly focusedRequestId = signal<number | null>(null);
  protected readonly focusedExternalRequest = signal<RequestDTO | null>(null);
  protected readonly focusedRequestMissing = signal<number | null>(null);
  protected readonly loading = signal<boolean>(false);
  protected readonly loadError = signal<string | null>(null);
  protected readonly expandedIds = signal<Set<number>>(new Set());
  protected readonly busyRequestId = signal<number | null>(null);

  protected readonly displayedRequests = computed(() =>
    mergeFocusedRequestIntoList(this.requests(), this.focusedExternalRequest()),
  );

  protected readonly availableSortOptions = computed(() =>
    getAvailableSortOptions({
      isAdmin: this.auth.isAdmin(),
      visibility: this.visibilityMode(),
    }),
  );

  protected readonly sortDirLabel = computed(() => formatSortDirLabel(this.sortDir()));

  protected readonly eligibleBulkIds = computed(() =>
    getEligibleBulkRequestIds(this.displayedRequests(), this.visibilityMode()),
  );

  protected readonly selectedCount = computed(() => this.selectedIds().size);

  protected readonly allEligibleSelected = computed(() => {
    const eligible = this.eligibleBulkIds();
    const selected = this.selectedIds();
    return eligible.length > 0 && eligible.every((id) => selected.has(id));
  });

  protected readonly fulfillPickerContext = signal<SourcePickerContext | null>(null);
  protected readonly externalModalReq = signal<RequestDTO | null>(null);
  protected readonly rejectModalReq = signal<RequestDTO | null>(null);
  protected readonly modalSelectedItemIds = signal<Set<number>>(new Set());
  protected readonly modalText = signal<string>('');
  protected readonly modalTriggerRefresh = signal<boolean>(true);
  protected readonly modalSubmitting = signal<boolean>(false);
  protected readonly modalError = signal<string | null>(null);

  private loadSeq = 0;
  private focusSeq = 0;
  private initialized = false;
  private destroyed = false;
  private querySub: Subscription | null = null;
  private scrollTimer: ReturnType<typeof setTimeout> | null = null;
  private liveReloadTimer: ReturnType<typeof setTimeout> | null = null;
  private lastRequestsRevision = this.store.requestsRevision();

  protected readonly externalEligibleItems = computed<RequestItemDTO[]>(() => {
    const req = this.externalModalReq();
    if (!req) return [];
    return req.items.filter(
      (i) => i.status === 'pending' || i.status === 'failed' || i.status === 'declined',
    );
  });

  protected readonly rejectEligibleItems = computed<RequestItemDTO[]>(() => {
    const req = this.rejectModalReq();
    if (!req) return [];
    return req.items.filter((i) => i.status === 'pending' || i.status === 'failed');
  });

  constructor() {
    effect(() => {
      const rev = this.store.requestsRevision();
      if (rev === this.lastRequestsRevision) return;
      this.lastRequestsRevision = rev;
      this.scheduleLiveReload();
    });
  }

  ngOnInit(): void {
    this.querySub = this.route.queryParamMap.subscribe((params) => {
      const targetRequestId = parseFocusedRequestIdParam(params.get('requestId'));
      if (targetRequestId !== null) {
        void this.focusRequestFromQuery(targetRequestId);
        return;
      }
      if (!this.initialized) {
        this.initialized = true;
        void this.loadPage(1);
      }
    });
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    this.loadSeq += 1;
    this.focusSeq += 1;
    this.querySub?.unsubscribe();
    this.querySub = null;
    if (this.scrollTimer) {
      clearTimeout(this.scrollTimer);
      this.scrollTimer = null;
    }
    if (this.liveReloadTimer) {
      clearTimeout(this.liveReloadTimer);
      this.liveReloadTimer = null;
    }
  }

  protected tabCount(tab: RequestFilterTab): number {
    return getRequestTabCount(this.statusCounts(), tab);
  }

  private switchVisibilityMode(next: RequestVisibilityMode): void {
    const normalizedSort = normalizeSortByForContext(this.sortBy(), {
      isAdmin: this.auth.isAdmin(),
      visibility: next,
    });
    this.visibilityMode.set(next);
    if (normalizedSort !== this.sortBy()) {
      this.sortBy.set(normalizedSort);
    }
    this.clearSelection();
  }

  protected selectTab(tab: RequestFilterTab): void {
    if (this.visibilityMode() === 'active' && this.activeTab() === tab) return;
    this.clearFocusedRequest();
    this.switchVisibilityMode('active');
    this.activeTab.set(tab);
    this.page.set(1);
    void this.loadPage(1);
  }

  protected toggleVisibilityMode(): void {
    this.clearFocusedRequest();
    const next: RequestVisibilityMode = this.visibilityMode() === 'hidden' ? 'active' : 'hidden';
    this.switchVisibilityMode(next);
    this.page.set(1);
    void this.loadPage(1, { scrollTop: true });
  }

  protected onSortByChange(rawValue: string): void {
    if (!isRequestSortBy(rawValue)) return;
    const next = normalizeSortByForContext(rawValue, {
      isAdmin: this.auth.isAdmin(),
      visibility: this.visibilityMode(),
    });
    if (next === this.sortBy()) return;
    this.clearFocusedRequest();
    this.clearSelection();
    this.sortBy.set(next);
    this.page.set(1);
    void this.loadPage(1);
  }

  protected toggleSortDir(): void {
    this.clearFocusedRequest();
    this.clearSelection();
    this.sortDir.update((prev) => toggleRequestSortDir(prev));
    this.page.set(1);
    void this.loadPage(1);
  }

  protected toggleSelectMode(): void {
    if (this.bulkBusy()) return;
    this.selectMode.update((prev) => !prev);
    this.clearSelection();
  }

  protected clearSelection(): void {
    if (this.selectedIds().size > 0) {
      this.selectedIds.set(new Set());
    }
  }

  protected selectAllEligibleOnPage(): void {
    this.selectedIds.set(new Set(this.eligibleBulkIds()));
  }

  protected canSelectForBulk(req: RequestDTO): boolean {
    return canSelectRequestForBulkAction(req, this.visibilityMode());
  }

  protected isDirectDownload(req: RequestDTO): boolean {
    return isDirectDownloadRequest(req);
  }

  protected toggleRequestSelection(req: RequestDTO, checked: boolean): void {
    if (!this.canSelectForBulk(req)) return;
    this.selectedIds.update((prev) => {
      const next = new Set(prev);
      if (checked) next.add(req.id);
      else next.delete(req.id);
      return next;
    });
  }

  protected onPageChange(nextPage: number): void {
    this.clearFocusedRequest();
    this.clearSelection();
    this.page.set(nextPage);
    void this.loadPage(nextPage, { scrollTop: true });
  }

  protected clearFocusedRequest(): void {
    this.focusSeq += 1;
    this.focusedRequestId.set(null);
    this.focusedExternalRequest.set(null);
    this.focusedRequestMissing.set(null);
    if (this.route.snapshot.queryParamMap.has('requestId')) {
      void this.router.navigate([], {
        relativeTo: this.route,
        queryParams: { requestId: null },
        queryParamsHandling: 'merge',
        replaceUrl: true,
      });
    }
  }

  private async focusRequestFromQuery(requestId: number): Promise<void> {
    const focusSeq = ++this.focusSeq;
    this.initialized = true;
    this.focusedRequestId.set(requestId);
    this.focusedRequestMissing.set(null);
    this.focusedExternalRequest.set(null);
    this.switchVisibilityMode('active');
    this.activeTab.set('all');
    this.page.set(1);

    await this.loadPage(1);
    if (focusSeq !== this.focusSeq) return;

    if (this.requests().some((item) => item.id === requestId)) {
      this.focusedExternalRequest.set(null);
      this.scrollToRequestCard(requestId);
      return;
    }

    try {
      const res = await this.api.get<RequestResponse>(`/api/requests/${requestId}`);
      if (focusSeq !== this.focusSeq) return;
      this.focusedExternalRequest.set(res.request);
      this.scrollToRequestCard(requestId);
    } catch {
      if (focusSeq !== this.focusSeq) return;
      this.focusedRequestMissing.set(requestId);
    }
  }

  private async refreshFocusedExternalRequestIfNeeded(currentPage: readonly RequestDTO[]): Promise<void> {
    const pinned = this.focusedExternalRequest();
    if (!pinned) return;
    if (currentPage.some((item) => item.id === pinned.id)) {
      this.focusedExternalRequest.set(null);
      return;
    }
    const focusSeq = this.focusSeq;
    try {
      const res = await this.api.get<RequestResponse>(`/api/requests/${pinned.id}`);
      if (focusSeq !== this.focusSeq) return;
      this.focusedExternalRequest.set(res.request);
    } catch {
      if (focusSeq !== this.focusSeq) return;
      this.focusedExternalRequest.set(null);
    }
  }

  private scrollToRequestCard(requestId: number): void {
    if (this.scrollTimer) {
      clearTimeout(this.scrollTimer);
    }
    this.scrollTimer = setTimeout(() => {
      this.scrollTimer = null;
      const host = this.elementRef.nativeElement as HTMLElement | null;
      const card = host?.querySelector?.(`[data-request-id="${requestId}"]`) as HTMLElement | null;
      card?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    }, 50);
  }

  protected refreshCurrentPage(): void {
    void this.loadPage(this.page());
    void this.store.refreshRequests();
  }

  private scheduleLiveReload(): void {
    if (this.liveReloadTimer) return;
    this.liveReloadTimer = setTimeout(() => {
      this.liveReloadTimer = null;
      void this.loadPage(this.page(), { silent: true });
    }, 150);
  }

  private async loadPage(
    targetPage: number,
    options?: { silent?: boolean; allowClamp?: boolean; scrollTop?: boolean },
  ): Promise<void> {
    const seq = ++this.loadSeq;
    const silent = options?.silent ?? false;
    const allowClamp = options?.allowClamp ?? true;
    const currentVisibility = this.visibilityMode();

    if (!silent) {
      this.loading.set(true);
    }

    try {
      const effectiveSortBy = normalizeSortByForContext(this.sortBy(), {
        isAdmin: this.auth.isAdmin(),
        visibility: currentVisibility,
      });
      if (effectiveSortBy !== this.sortBy()) {
        this.sortBy.set(effectiveSortBy);
      }

      const params = buildRequestsListParams({
        visibility: currentVisibility,
        activeTab: this.activeTab(),
        page: targetPage,
        pageSize: this.pageSize,
        sortBy: effectiveSortBy,
        sortDir: this.sortDir(),
        isAdmin: this.auth.isAdmin(),
      });

      const res = await this.api.get<RequestsListResponse>('/api/requests', params);
      if (seq !== this.loadSeq) return;

      if (res.statusCounts) {
        this.statusCounts.set(res.statusCounts);
        this.store.setPendingRequestCount(res.statusCounts.pending);
      }
      if (typeof res.hiddenCount === 'number' && Number.isFinite(res.hiddenCount)) {
        this.store.setHiddenRequestCount(res.hiddenCount);
      }

      if (
        shouldReturnToActiveAfterHiddenLoad(
          currentVisibility,
          res.hiddenCount ?? this.hiddenCount(),
          res.requests.length,
        )
      ) {
        this.switchVisibilityMode('active');
        this.selectMode.set(false);
        this.page.set(1);
        await this.loadPage(1, { silent, allowClamp: false });
        return;
      }

      const pagination = res.pagination ?? {
        page: targetPage,
        pageSize: this.pageSize,
        total: res.requests.length,
        totalPages: 1,
      };

      if (res.requests.length === 0 && targetPage > 1 && allowClamp) {
        const clampedPage = Math.max(1, Math.min(targetPage - 1, pagination.totalPages));
        if (clampedPage !== targetPage) {
          this.page.set(clampedPage);
          await this.loadPage(clampedPage, { silent, allowClamp: false });
          return;
        }
      }

      this.requests.set(res.requests);
      if (this.selectMode()) {
        this.selectedIds.update((prev) =>
          pruneSelectedRequestIds(
            prev,
            mergeFocusedRequestIntoList(res.requests, this.focusedExternalRequest()),
            currentVisibility,
          ),
        );
      }
      this.page.set(pagination.page);
      this.total.set(pagination.total);
      this.totalPages.set(pagination.totalPages);
      this.loadError.set(null);
      void this.refreshFocusedExternalRequestIfNeeded(res.requests);

      if (options?.scrollTop && typeof globalThis.window?.scrollTo === 'function') {
        try {
          globalThis.window.scrollTo({ top: 0, behavior: 'smooth' });
        } catch {
          globalThis.window.scrollTo(0, 0);
        }
      }
    } catch (err) {
      if (seq !== this.loadSeq) return;
      if (!silent) {
        this.loadError.set(
          err instanceof ApiError ? err.message : 'Unable to load requests right now.',
        );
      }
    } finally {
      if (seq === this.loadSeq) {
        this.loading.set(false);
      }
    }
  }

  protected mediaTypeLabel(mediaType: CatalogMediaType): 'MOVIE' | 'SERIES' {
    return formatMediaTypeLabel(mediaType);
  }

  protected canExpand(req: RequestDTO): boolean {
    return shouldShowExpandToggle(req);
  }

  protected movieInlineDetails(req: RequestDTO): MovieInlineDetails {
    return getMovieInlineDetails(req);
  }

  protected requestTimeline(req: RequestDTO): RequestTimelineEvent[] {
    return buildRequestTimeline(req);
  }

  protected episodeTimestamp(item: RequestItemDTO): RequestTimelineEvent | null {
    return buildEpisodeTimestamp(item);
  }

  protected canHide(req: RequestDTO): boolean {
    return canHideRequest(req);
  }

  protected hasActionButtons(req: RequestDTO): boolean {
    if (this.canExpand(req)) return true;
    if (Boolean(req.hidden) || this.canHide(req)) return true;
    if (this.auth.isAdmin()) {
      return (
        req.counts.pending > 0 ||
        req.counts.failed > 0 ||
        this.hasExternalEligibleItems(req) ||
        this.hasDeclineEligibleItems(req) ||
        req.counts.declined > 0 ||
        this.canAdminCancel(req)
      );
    }
    return req.status === 'pending';
  }

  protected statusLabel(status: RequestDTO['status'] | RequestItemDTO['status']): string {
    return formatStatusLabel(status);
  }

  protected episodeCode(season: number, episode: number): string {
    return formatEpisodeCode(season, episode);
  }

  protected isQueuingOnly(req: RequestDTO): boolean {
    return isRequestQueuingOnly(req);
  }

  protected summaryCounts(req: RequestDTO): string {
    return formatRequestSummaryCounts(req.counts, req.progress, req.items);
  }

  protected overlapTooltip(req: RequestDTO): string {
    const overlaps = req.overlappingRequests ?? [];
    if (overlaps.length === 0) return 'Overlaps with another user request';
    return overlaps.map((o) => `${o.username} (#${o.requestId}, ${o.status})`).join(', ');
  }

  protected hasExternalEligibleItems(req: RequestDTO): boolean {
    return req.items.some(
      (i) => i.status === 'pending' || i.status === 'failed' || i.status === 'declined',
    );
  }

  protected hasDeclineEligibleItems(req: RequestDTO): boolean {
    return req.items.some((i) => i.status === 'pending' || i.status === 'failed');
  }

  protected canAdminCancel(req: RequestDTO): boolean {
    return req.status !== 'available' && req.status !== 'cancelled' && req.status !== 'declined';
  }

  protected toggleExpanded(requestId: number): void {
    this.expandedIds.update((prev) => {
      const next = new Set(prev);
      if (next.has(requestId)) next.delete(requestId);
      else next.add(requestId);
      return next;
    });
  }

  protected openFulfillPicker(req: RequestDTO): void {
    const actionable = req.items.filter((i) => i.status === 'pending' || i.status === 'failed');
    if (actionable.length === 0) return;

    this.fulfillPickerContext.set({
      mediaType: req.mediaType,
      imdbId: req.imdbId,
      title: req.title,
      year: req.year,
      posterUrl: req.posterUrl,
      episodes: actionable.map((item) => ({
        season: item.season,
        episode: item.episode,
        episodeTitle: item.episodeTitle,
        requestItemId: item.id,
      })),
      requestId: req.id,
      expectedVersion: req.version,
    });
  }

  protected onFulfillmentCompleted(): void {
    void this.loadPage(this.page(), { silent: true });
    void this.store.refreshRequests();
  }

  protected openExternalModal(req: RequestDTO): void {
    const eligible = req.items.filter(
      (i) => i.status === 'pending' || i.status === 'failed' || i.status === 'declined',
    );
    this.externalModalReq.set(req);
    this.modalSelectedItemIds.set(new Set(eligible.map((i) => i.id)));
    this.modalText.set('');
    this.modalTriggerRefresh.set(true);
    this.modalError.set(null);
  }

  protected openRejectModal(req: RequestDTO): void {
    const eligible = req.items.filter((i) => i.status === 'pending' || i.status === 'failed');
    this.rejectModalReq.set(req);
    this.modalSelectedItemIds.set(new Set(eligible.map((i) => i.id)));
    this.modalText.set(this.rejectPresets[0]);
    this.modalError.set(null);
  }

  protected toggleModalItem(itemId: number, checked: boolean): void {
    this.modalSelectedItemIds.update((prev) => {
      const next = new Set(prev);
      if (checked) next.add(itemId);
      else next.delete(itemId);
      return next;
    });
  }

  protected async submitExternalModal(): Promise<void> {
    const req = this.externalModalReq();
    const ids = [...this.modalSelectedItemIds()];
    if (!req || ids.length === 0 || this.modalSubmitting()) return;

    this.modalSubmitting.set(true);
    this.modalError.set(null);
    try {
      await this.store.fulfillExternal(req.id, {
        expectedVersion: req.version,
        requestItemIds: ids,
        note: this.modalText().trim() || null,
        triggerJellyfinRefresh: this.modalTriggerRefresh(),
      });
      this.toast.success(`Marked ${ids.length} item(s) externally fulfilled`);
      this.externalModalReq.set(null);
      void this.loadPage(this.page(), { silent: true });
    } catch (err) {
      this.modalError.set(
        err instanceof ApiError ? err.message : 'Unable to mark items as externally fulfilled.',
      );
      if (err instanceof ApiError && err.status === 409) {
        void this.loadPage(this.page(), { silent: true });
        void this.store.refreshRequests();
      }
    } finally {
      this.modalSubmitting.set(false);
    }
  }

  protected async submitRejectModal(): Promise<void> {
    const req = this.rejectModalReq();
    const ids = [...this.modalSelectedItemIds()];
    const reason = this.modalText().trim();
    if (!req || ids.length === 0 || !reason || this.modalSubmitting()) return;

    this.modalSubmitting.set(true);
    this.modalError.set(null);
    try {
      await this.store.declineRequest(req.id, {
        expectedVersion: req.version,
        requestItemIds: ids,
        reason,
      });
      this.toast.info(`Rejected ${ids.length} item(s) for ${req.title}`);
      if (shouldShowExpandToggle(req)) {
        this.expandedIds.update((prev) => new Set(prev).add(req.id));
      }
      this.rejectModalReq.set(null);
      void this.loadPage(this.page(), { silent: true });
    } catch (err) {
      this.modalError.set(
        err instanceof ApiError ? err.message : 'Unable to reject selected items.',
      );
      if (err instanceof ApiError && err.status === 409) {
        void this.loadPage(this.page(), { silent: true });
        void this.store.refreshRequests();
      }
    } finally {
      this.modalSubmitting.set(false);
    }
  }

  protected async reopenItems(req: RequestDTO, itemIds?: number[]): Promise<void> {
    if (this.busyRequestId() !== null) return;
    this.busyRequestId.set(req.id);
    try {
      await this.store.reopenRequest(req.id, {
        expectedVersion: req.version,
        ...(itemIds && itemIds.length > 0 ? { requestItemIds: itemIds } : {}),
      });
      this.toast.success(`Reopened declined item(s) for ${req.title}`);
      void this.loadPage(this.page(), { silent: true });
    } catch (err) {
      this.toast.error(err instanceof ApiError ? err.message : 'Could not reopen declined items.');
      if (err instanceof ApiError && err.status === 409) {
        void this.loadPage(this.page(), { silent: true });
        void this.store.refreshRequests();
      }
    } finally {
      this.busyRequestId.set(null);
    }
  }

  protected async hideRequest(req: RequestDTO): Promise<void> {
    if (this.busyRequestId() !== null || !this.canHide(req)) return;
    this.busyRequestId.set(req.id);
    try {
      await this.store.hideRequest(req.id);
      if (this.focusedExternalRequest()?.id === req.id) {
        this.focusedExternalRequest.set({ ...req, hidden: true });
      } else {
        this.requests.update((list) => list.filter((item) => item.id !== req.id));
      }
      this.toast.show(`Hid "${req.title}"`, 'default', {
        durationMs: 6000,
        action: {
          label: 'Undo',
          onAction: () => {
            void this.undoHideRequest(req);
          },
        },
      });
      void this.loadPage(this.page(), { silent: true });
    } catch (err) {
      this.toast.error(err instanceof ApiError ? err.message : 'Unable to hide request.');
      if (err instanceof ApiError && err.status === 409) {
        void this.loadPage(this.page(), { silent: true });
      }
    } finally {
      this.busyRequestId.set(null);
    }
  }

  protected async undoHideRequest(req: RequestDTO): Promise<void> {
    try {
      const res = await this.store.unhideRequest(req.id);
      if (this.focusedExternalRequest()?.id === req.id) {
        this.focusedExternalRequest.set({ ...req, hidden: false });
      } else if (this.visibilityMode() === 'hidden') {
        this.requests.update((list) => list.filter((item) => item.id !== req.id));
      }
      this.toast.success(`Restored "${req.title}"`);
      if (this.destroyed) return;
      if (this.visibilityMode() === 'hidden' && res.hiddenCount === 0) {
        this.switchVisibilityMode('active');
        this.selectMode.set(false);
        this.page.set(1);
        void this.loadPage(1, { silent: true });
      } else {
        void this.loadPage(this.page(), { silent: true });
      }
    } catch (err) {
      this.toast.error(err instanceof ApiError ? err.message : 'Unable to restore request.');
    }
  }

  protected async restoreRequest(req: RequestDTO): Promise<void> {
    if (this.busyRequestId() !== null) return;
    this.busyRequestId.set(req.id);
    try {
      const res = await this.store.unhideRequest(req.id);
      if (this.focusedExternalRequest()?.id === req.id) {
        this.focusedExternalRequest.set({ ...req, hidden: false });
      } else if (this.visibilityMode() === 'hidden') {
        this.requests.update((list) => list.filter((item) => item.id !== req.id));
      }
      this.toast.success(`Restored "${req.title}"`);
      if (this.destroyed) return;
      if (this.visibilityMode() === 'hidden' && res.hiddenCount === 0) {
        this.switchVisibilityMode('active');
        this.selectMode.set(false);
        this.page.set(1);
        void this.loadPage(1, { silent: true });
      } else {
        void this.loadPage(this.page(), { silent: true });
      }
    } catch (err) {
      this.toast.error(err instanceof ApiError ? err.message : 'Unable to restore request.');
    } finally {
      this.busyRequestId.set(null);
    }
  }

  protected async submitBulkHide(): Promise<void> {
    if (this.bulkBusy()) return;
    const ids = [...this.selectedIds()];
    if (ids.length === 0) return;

    this.bulkBusy.set(true);
    try {
      const res = await this.store.bulkHideRequests(ids);
      const hiddenSet = new Set(res.hiddenIds);
      if (hiddenSet.size > 0) {
        const focused = this.focusedExternalRequest();
        if (focused && hiddenSet.has(focused.id)) {
          this.focusedExternalRequest.set({ ...focused, hidden: true });
        }
        this.requests.update((list) => list.filter((item) => !hiddenSet.has(item.id)));
      }
      this.clearSelection();
      if (hiddenSet.size > 0) {
        this.selectMode.set(false);
      }

      const summary = formatBulkHideSummary(res);
      if (res.hiddenIds.length > 0) {
        const hiddenIdsToUndo = [...res.hiddenIds];
        this.toast.show(summary.message, summary.variant, {
          durationMs: 6000,
          action: {
            label: 'Undo',
            onAction: () => {
              void this.undoBulkHide(hiddenIdsToUndo);
            },
          },
        });
      } else {
        this.toast.show(summary.message, summary.variant);
      }

      if (!this.destroyed) {
        void this.loadPage(this.page(), { silent: true });
      }
    } catch (err) {
      this.toast.error(
        err instanceof ApiError ? err.message : 'Unable to hide selected requests.',
      );
    } finally {
      this.bulkBusy.set(false);
    }
  }

  protected async undoBulkHide(requestIds: readonly number[]): Promise<void> {
    if (requestIds.length === 0) return;
    try {
      const res = await this.store.bulkUnhideRequests(requestIds);
      const restoredSet = new Set(res.unhiddenIds);
      const focused = this.focusedExternalRequest();
      if (focused && restoredSet.has(focused.id)) {
        this.focusedExternalRequest.set({ ...focused, hidden: false });
      }
      if (this.visibilityMode() === 'hidden' && restoredSet.size > 0) {
        this.requests.update((list) => list.filter((item) => !restoredSet.has(item.id)));
      }
      const summary = formatBulkUnhideSummary(res);
      this.toast.show(summary.message, summary.variant);
      if (this.destroyed) return;
      if (this.visibilityMode() === 'hidden' && res.hiddenCount === 0) {
        this.switchVisibilityMode('active');
        this.selectMode.set(false);
        this.page.set(1);
        void this.loadPage(1, { silent: true });
      } else {
        void this.loadPage(this.page(), { silent: true });
      }
    } catch (err) {
      this.toast.error(
        err instanceof ApiError ? err.message : 'Unable to restore hidden requests.',
      );
    }
  }

  protected async submitBulkUnhide(): Promise<void> {
    if (this.bulkBusy()) return;
    const ids = [...this.selectedIds()];
    if (ids.length === 0) return;

    this.bulkBusy.set(true);
    try {
      const res = await this.store.bulkUnhideRequests(ids);
      const restoredSet = new Set(res.unhiddenIds);
      if (restoredSet.size > 0) {
        const focused = this.focusedExternalRequest();
        if (focused && restoredSet.has(focused.id)) {
          this.focusedExternalRequest.set({ ...focused, hidden: false });
        }
        if (this.visibilityMode() === 'hidden') {
          this.requests.update((list) => list.filter((item) => !restoredSet.has(item.id)));
        }
      }
      this.clearSelection();
      this.selectMode.set(false);

      const summary = formatBulkUnhideSummary(res);
      this.toast.show(summary.message, summary.variant);
      if (this.destroyed) return;
      if (this.visibilityMode() === 'hidden' && res.hiddenCount === 0) {
        this.switchVisibilityMode('active');
        this.page.set(1);
        void this.loadPage(1, { silent: true });
      } else {
        void this.loadPage(this.page(), { silent: true });
      }
    } catch (err) {
      this.toast.error(
        err instanceof ApiError ? err.message : 'Unable to restore selected requests.',
      );
    } finally {
      this.bulkBusy.set(false);
    }
  }

  protected async cancelRequest(req: RequestDTO): Promise<void> {
    if (this.busyRequestId() !== null) return;
    this.busyRequestId.set(req.id);
    try {
      await this.store.cancelRequest(req.id);
      this.toast.info(`Cancelled request for ${req.title}`);
      void this.loadPage(this.page(), { silent: true });
    } catch (err) {
      this.toast.error(err instanceof ApiError ? err.message : 'Unable to cancel request.');
    } finally {
      this.busyRequestId.set(null);
    }
  }
}
