import { ChangeDetectionStrategy, Component, OnInit, computed, inject, signal } from '@angular/core';
import { NgIcon, provideIcons } from '@ng-icons/core';
import {
  lucideAlertCircle,
  lucideBell,
  lucideBookOpen,
  lucideCheckCircle2,
  lucideChevronDown,
  lucideChevronUp,
  lucideClock,
  lucideCloud,
  lucideCoins,
  lucideEyeOff,
  lucideFolder,
  lucideFolderPlus,
  lucideGlobe,
  lucideHardDrive,
  lucideInfo,
  lucideLanguages,
  lucideMail,
  lucidePlus,
  lucideRefreshCw,
  lucideRotateCcw,
  lucideSend,
  lucideServer,
  lucideShieldAlert,
  lucideSubtitles,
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
  DigestMode,
  EmailProviderId,
  EmailTestResult,
  FolderBrowseScope,
  JellyfinLibrariesResponse,
  JellyfinLibraryDTO,
  JellyfinTestResult,
  ManifestTestResult,
  MediaRootInfo,
  MediaRootsMode,
  MediaRootsResponse,
  NotificationTargetDTO,
  NotificationTargetResponse,
  NotificationTargetsListResponse,
  OpenListDownloadMode,
  OpenListTestResult,
  OpenSubtitlesTestResult,
  OutboxJobDTO,
  OutboxListResponse,
  OutboxRetryResponse,
  PublicSettings,
  SettingsResponse,
} from '../../core/models';
import {
  DEFAULT_ADMIN_DIGEST,
  DEFAULT_SUBTITLE_PREFERRED_LANGUAGES,
  DEFAULT_USER_DIGEST,
  MAX_ADMIN_EMAIL_RECIPIENTS,
  MAX_DOWNLOADER_CONCURRENCY,
  MAX_SUBTITLE_PREFERRED_LANGUAGES,
  MIN_DOWNLOADER_CONCURRENCY,
  type LibraryRootDraft,
  type LibraryRootFolderTarget,
  type NotificationsSettingsDraft,
  type OpenListDraft,
  type OpenSubtitlesDraft,
  type SpeedLimitUnit,
  type TestEmailDraft,
  applyPickedLibraryRootPath,
  buildCreditsSettingsUpdatePayload,
  buildDownloaderUpdatePayload,
  buildJellyfinUpdatePayload,
  buildNotificationsSettingsUpdatePayload,
  buildOpenListUpdatePayload,
  buildOpenSubtitlesUpdatePayload,
  buildStorageUpdatePayload,
  buildStreamAddonUpdatePayload,
  buildTestEmailPayload,
  buildTestJellyfinPayload,
  buildTestManifestPayload,
  buildTestOpenListPayload,
  buildTestOpenSubtitlesPayload,
  clampDownloaderConcurrency,
  deriveLibraryRootLabelFromPath,
  formatSpeedLimitSetting,
  normalizeAdminEmailRecipients,
  normalizeExcludedLibraryIds,
  normalizeExcludedTags,
  normalizeSubtitlePreferredLanguages,
  parseAdminEmailRecipientsInput,
  parseExcludedTagInput,
  parseSpeedLimit,
  parseSubtitleLanguagesInput,
  slugifyRootId,
  speedLimitToKbps,
  validateNotificationsSettingsDraft,
  validateOpenListDraft,
  validateOpenSubtitlesDraft,
  validateTestEmailDraft,
  validateTestOpenListDraft,
} from '../../core/settings-payload';
import { ToastService } from '../../core/toast.service';
import { FolderBrowserComponent } from '../title/folder-browser.component';

type OutboxFilter = 'active' | 'dead' | 'all';
type SettingsFolderBrowserTarget = { kind: 'closed' } | LibraryRootFolderTarget;

const SPEED_LIMIT_PATTERN = /^(0|[1-9]\d*[KMG]?)$/i;

@Component({
  selector: 'app-settings',
  standalone: true,
  imports: [
    FolderBrowserComponent,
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
      lucideBell,
      lucideBookOpen,
      lucideCheckCircle2,
      lucideChevronDown,
      lucideChevronUp,
      lucideClock,
      lucideCloud,
      lucideAlertCircle,
      lucideCoins,
      lucideGlobe,
      lucideInfo,
      lucideLanguages,
      lucideMail,
      lucidePlus,
      lucideSend,
      lucideShieldAlert,
      lucideSubtitles,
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
            Configure stream addon access, OpenList cloud drive, library storage mounts, media server refresh, OpenSubtitles, downloader options, request credits, notifications &amp; email, and background jobs.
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
              <button type="button" hlmTabsTrigger="openlist" class="px-3 text-xs sm:text-sm">
                OpenList
              </button>
              <button type="button" hlmTabsTrigger="storage" class="px-3 text-xs sm:text-sm">
                Storage &amp; Naming
              </button>
              <button type="button" hlmTabsTrigger="jellyfin" class="px-3 text-xs sm:text-sm">
                Jellyfin
              </button>
              <button type="button" hlmTabsTrigger="subtitles" class="px-3 text-xs sm:text-sm">
                Subtitles
              </button>
              <button type="button" hlmTabsTrigger="downloader" class="px-3 text-xs sm:text-sm">
                Downloader
              </button>
              <button type="button" hlmTabsTrigger="credits" class="px-3 text-xs sm:text-sm">
                Request Credits
              </button>
              <button type="button" hlmTabsTrigger="notifications" class="px-3 text-xs sm:text-sm">
                Notifications &amp; Email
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

          <!-- TAB 2: OpenList Cloud Drive -->
          <section hlmTabsContent="openlist" hlmCard class="gap-5 p-5">
            <div class="space-y-1">
              <div class="flex flex-wrap items-center gap-2">
                <ng-icon name="lucideCloud" size="17" class="accent-text" />
                <h2 class="text-base font-semibold">OpenList Cloud Drive</h2>
                @if (s.openlistEnabled && s.openlistUrl) {
                  <span
                    hlmBadge
                    variant="secondary"
                    class="bg-emerald-500/15 font-mono text-[10px] text-emerald-600 dark:text-emerald-400"
                  >
                    ENABLED
                  </span>
                } @else if (s.openlistUrl || s.hasOpenlistToken) {
                  <span hlmBadge variant="secondary" class="font-mono text-[10px]">
                    CONFIGURED (DISABLED)
                  </span>
                } @else {
                  <span hlmBadge variant="secondary" class="font-mono text-[10px]">
                    NOT CONFIGURED
                  </span>
                }
              </div>
              <p class="text-xs text-muted-foreground">
                Connect your OpenList instance to browse mounted cloud drives (such as Baidu Netdisk or Quark) and resolve downloads lazily at dispatch time.
              </p>
            </div>

            @if (openlistError()) {
              <div hlmAlert variant="destructive">
                <ng-icon name="lucideAlertCircle" size="16" />
                <p hlmAlertDescription class="text-xs">{{ openlistError() }}</p>
              </div>
            }

            <div class="flex items-center justify-between gap-4 rounded-xl border border-border bg-muted/30 px-4 py-3">
              <div>
                <div class="text-sm font-semibold">Enable OpenList Integration</div>
                <p class="text-xs text-muted-foreground">
                  Allow admins to browse OpenList folders and fulfill movies or TV shows from mounted cloud drives.
                </p>
              </div>
              <hlm-switch
                aria-label="Toggle OpenList integration"
                [checked]="openlistEnabled()"
                (checkedChange)="onOpenlistEnabledChange($event)"
              />
            </div>

            <div class="space-y-1.5">
              <label for="openlist-url" class="block text-xs font-medium text-foreground">
                OpenList Base URL
              </label>
              <input
                hlmInput
                id="openlist-url"
                type="url"
                placeholder="http://192.168.1.50:5244"
                class="w-full font-mono text-xs"
                [value]="openlistUrl()"
                (input)="onOpenlistUrlInput($event)"
              />
              <p class="text-[11px] text-muted-foreground">
                Use an <code class="font-mono text-foreground">http://</code> or
                <code class="font-mono text-foreground">https://</code> base URL reachable by the server (trailing slashes are trimmed automatically).
              </p>
            </div>

            <div class="space-y-2">
              <div class="flex flex-wrap items-center gap-2">
                <label for="openlist-token" class="text-xs font-medium text-foreground">
                  OpenList Admin Token
                </label>
                @if (s.hasOpenlistToken) {
                  <span
                    hlmBadge
                    variant="secondary"
                    class="bg-emerald-500/15 font-mono text-[10px] text-emerald-600 dark:text-emerald-400"
                  >
                    Configured
                  </span>
                } @else {
                  <span hlmBadge variant="secondary" class="font-mono text-[10px]">
                    Not set
                  </span>
                }
              </div>
              <input
                hlmInput
                id="openlist-token"
                type="password"
                autocomplete="off"
                class="w-full font-mono text-xs"
                [placeholder]="
                  s.hasOpenlistToken
                    ? 'Leave blank to keep saved Admin Token'
                    : 'Paste static OpenList Admin Token'
                "
                [disabled]="clearOpenlistToken()"
                [value]="openlistTokenInput()"
                (input)="onOpenlistTokenInput($event)"
              />
              <p class="text-[11px] text-muted-foreground">
                Static token from OpenList Admin Settings (write-only; never returned to the browser).
              </p>

              @if (s.hasOpenlistToken) {
                <label class="inline-flex cursor-pointer items-center gap-2 pt-1 text-xs text-muted-foreground">
                  <input
                    type="checkbox"
                    class="h-4 w-4 rounded border-border accent-cyan-500"
                    [checked]="clearOpenlistToken()"
                    (change)="onClearOpenlistTokenToggle($event)"
                  />
                  <span>Clear saved token</span>
                </label>
              }
            </div>

            <div class="space-y-3 rounded-xl border border-border bg-muted/20 p-4">
              <div class="space-y-0.5">
                <h3 class="text-sm font-semibold text-foreground">Download Mode</h3>
                <p class="text-xs text-muted-foreground">
                  Choose how <code class="font-mono text-foreground">aria2c</code> fetches files resolved from OpenList.
                </p>
              </div>

              <div class="grid gap-3 sm:grid-cols-2" role="radiogroup" aria-label="OpenList download mode">
                <label
                  class="flex cursor-pointer items-start gap-2.5 rounded-xl border px-3.5 py-3 transition-colors"
                  [class]="
                    openlistDownloadMode() === 'proxy'
                      ? 'border-cyan-500/60 bg-cyan-500/10'
                      : 'border-border bg-background/60 hover:bg-muted/40'
                  "
                >
                  <input
                    type="radio"
                    name="openlist-download-mode"
                    value="proxy"
                    class="mt-0.5 h-4 w-4 border-border accent-cyan-500"
                    [checked]="openlistDownloadMode() === 'proxy'"
                    (change)="selectOpenlistDownloadMode('proxy')"
                  />
                  <div class="min-w-0 space-y-1">
                    <div class="flex flex-wrap items-center gap-1.5">
                      <span class="text-xs font-semibold text-foreground">Local Proxy</span>
                      <span
                        hlmBadge
                        variant="secondary"
                        class="bg-cyan-500/15 font-mono text-[10px] text-cyan-700 dark:text-cyan-300"
                      >
                        DEFAULT
                      </span>
                    </div>
                    <p class="text-[11px] text-muted-foreground">
                      Stream through <code class="font-mono text-foreground">/p/&lt;path&gt;?sign=…</code> over localhost or Docker networking to shield downloads from provider header rules.
                    </p>
                  </div>
                </label>

                <label
                  class="flex cursor-pointer items-start gap-2.5 rounded-xl border px-3.5 py-3 transition-colors"
                  [class]="
                    openlistDownloadMode() === 'direct'
                      ? 'border-cyan-500/60 bg-cyan-500/10'
                      : 'border-border bg-background/60 hover:bg-muted/40'
                  "
                >
                  <input
                    type="radio"
                    name="openlist-download-mode"
                    value="direct"
                    class="mt-0.5 h-4 w-4 border-border accent-cyan-500"
                    [checked]="openlistDownloadMode() === 'direct'"
                    (change)="selectOpenlistDownloadMode('direct')"
                  />
                  <div class="min-w-0 space-y-1">
                    <div class="flex flex-wrap items-center gap-1.5">
                      <span class="text-xs font-semibold text-foreground">Direct URL</span>
                      <span hlmBadge variant="secondary" class="font-mono text-[10px]">
                        DIRECT
                      </span>
                    </div>
                    <p class="text-[11px] text-muted-foreground">
                      Download directly from OpenList's resolved <code class="font-mono text-foreground">raw_url</code> and provider headers when direct 302 transfers are faster.
                    </p>
                  </div>
                </label>
              </div>
            </div>

            @if (openlistTestResult(); as result) {
              @if (result.ok) {
                <div hlmAlert class="border-emerald-500/40 bg-emerald-500/10">
                  <ng-icon name="lucideCheckCircle2" size="16" class="text-emerald-500" />
                  <h3 hlmAlertTitle>Connected to OpenList</h3>
                  <div hlmAlertDescription class="space-y-2 text-xs">
                    @if (result.drives && result.drives.length > 0) {
                      <p>
                        Discovered {{ result.drives.length }} mounted
                        {{ result.drives.length === 1 ? 'drive' : 'drives' }}:
                      </p>
                      <div class="flex flex-wrap gap-1.5">
                        @for (drive of result.drives; track drive.path) {
                          <span
                            hlmBadge
                            variant="secondary"
                            class="inline-flex items-center gap-1.5 bg-background/70 px-2.5 py-1 font-mono text-[11px] text-foreground"
                          >
                            <ng-icon name="lucideHardDrive" size="12" class="text-emerald-500" />
                            <span>{{ drive.path }}</span>
                          </span>
                        }
                      </div>
                    } @else {
                      <p>
                        Connected successfully, but no mounted drives were found at
                        <code class="font-mono text-foreground">/</code>.
                      </p>
                    }
                  </div>
                </div>
              } @else {
                <div hlmAlert variant="destructive">
                  <ng-icon name="lucideAlertCircle" size="16" />
                  <h3 hlmAlertTitle>OpenList connection failed</h3>
                  <p hlmAlertDescription class="text-xs">
                    {{ result.error || 'Could not reach OpenList server.' }}
                  </p>
                </div>
              }
            }

            <div class="flex flex-wrap items-center gap-2 pt-1">
              <button
                hlmBtn
                type="button"
                [disabled]="savingOpenlist()"
                (click)="saveOpenlistSettings()"
              >
                {{ savingOpenlist() ? 'Saving…' : 'Save OpenList Settings' }}
              </button>
              <button
                hlmBtn
                type="button"
                variant="outline"
                [disabled]="testingOpenlist() || !openlistUrl().trim()"
                (click)="testOpenlist()"
              >
                {{ testingOpenlist() ? 'Testing…' : 'Test Connection' }}
              </button>
              <span class="text-[11px] text-muted-foreground">
                Tests your unsaved URL and token (or saved token if blank) without saving.
              </span>
            </div>
          </section>

          <!-- TAB 3: Storage & Naming -->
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
                @if (mediaRootsMode() === 'dynamic') {
                  <p class="text-xs text-muted-foreground">
                    No library roots configured yet. Click <strong>Browse Folder</strong> below to pick mounted folders directly from the container filesystem (no <code class="font-mono">MEDIA_ROOTS</code> env var required).
                  </p>
                } @else {
                  <p class="text-xs text-muted-foreground">
                    No media mount paths reported by the server. Configure <code class="font-mono">MEDIA_ROOTS</code> in your container environment.
                  </p>
                }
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
                <div class="flex flex-wrap items-center gap-2">
                  <button
                    hlmBtn
                    type="button"
                    variant="outline"
                    size="sm"
                    [disabled]="!canBrowseFolders()"
                    (click)="openFolderBrowserForAdd()"
                  >
                    <ng-icon name="lucideFolder" size="14" />
                    Browse Folder
                  </button>
                  <button hlmBtn type="button" variant="outline" size="sm" (click)="addEmptyRoot()">
                    <ng-icon name="lucidePlus" size="14" />
                    Add Library Root
                  </button>
                </div>
              </div>

              @if (storageError()) {
                <div hlmAlert variant="destructive">
                  <ng-icon name="lucideAlertCircle" size="16" />
                  <p hlmAlertDescription class="text-xs">{{ storageError() }}</p>
                </div>
              }

              @if (libraryRoots().length === 0) {
                <div class="rounded-xl border border-dashed border-border bg-muted/20 px-4 py-6 text-center text-xs text-muted-foreground">
                  @if (browseFilesystemAllowed()) {
                    No library root presets configured yet. Click <strong>Browse Folder</strong> to pick a mounted container directory, or <strong>Add Library Root</strong> to enter a path manually.
                  } @else {
                    No library root presets configured yet. Click <strong>Use</strong> on a detected mount or <strong>Add Library Root</strong>.
                  }
                </div>
              } @else {
                <div class="space-y-3">
                  @for (row of libraryRoots(); track $index; let i = $index) {
                    <div class="space-y-3 rounded-xl border border-border bg-muted/20 p-3.5">
                      <div class="grid gap-3 sm:grid-cols-2 lg:grid-cols-12">
                        <div class="space-y-1 lg:col-span-3">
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
                        <div class="space-y-1 lg:col-span-2">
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
                        <div class="space-y-1 lg:col-span-4">
                          <label [for]="'root-container-' + i" class="block text-[11px] font-medium text-muted-foreground">
                            Container Path
                          </label>
                          <div class="flex items-center gap-1.5">
                            <input
                              hlmInput
                              [id]="'root-container-' + i"
                              type="text"
                              placeholder="/media/movies"
                              class="min-w-0 flex-1 font-mono text-xs"
                              [value]="row.containerPath"
                              (input)="updateRootField(i, 'containerPath', asInputValue($event))"
                            />
                            <button
                              hlmBtn
                              type="button"
                              variant="outline"
                              size="sm"
                              class="shrink-0"
                              [disabled]="!canBrowseFolders()"
                              [attr.aria-label]="'Browse container path for library root ' + (i + 1)"
                              (click)="openFolderBrowserForRow(i)"
                            >
                              <ng-icon name="lucideFolder" size="13" />
                              Browse
                            </button>
                          </div>
                        </div>
                        <div class="space-y-1 lg:col-span-3">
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
              <button
                hlmBtn
                type="button"
                variant="outline"
                class="gap-1.5"
                [disabled]="refreshingJellyfin() || (!jellyfinUrl().trim() && !s.jellyfinUrl)"
                (click)="refreshJellyfinLibrary()"
              >
                <ng-icon
                  name="lucideRefreshCw"
                  size="14"
                  [class.animate-spin]="refreshingJellyfin()"
                />
                <span>{{ refreshingJellyfin() ? 'Refreshing…' : 'Refresh Library' }}</span>
              </button>
              <span class="text-[11px] text-muted-foreground">
                Uses your unsaved URL/key or stored credentials without saving.
              </span>
            </div>
          </section>

          <!-- TAB 4: Subtitles (OpenSubtitles) -->
          <section hlmTabsContent="subtitles" hlmCard class="gap-5 p-5">
            <div class="space-y-1">
              <div class="flex flex-wrap items-center gap-2">
                <ng-icon name="lucideSubtitles" size="17" class="accent-text" />
                <h2 class="text-base font-semibold">OpenSubtitles</h2>
                @if (s.hasOpensubtitlesApiKey) {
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
              <p class="text-xs text-muted-foreground">
                Search and download sidecar subtitles from OpenSubtitles REST API v1. Saved files strictly follow
                <code class="rounded bg-muted px-1 py-0.5 font-mono text-foreground">&lt;videoStem&gt;.&lt;lang&gt;.&lt;ext&gt;</code>
                (collisions use Jellyfin-safe suffixing
                <code class="rounded bg-muted px-1 py-0.5 font-mono text-foreground">&lt;videoStem&gt;.2.&lt;lang&gt;.&lt;ext&gt;</code>).
              </p>
            </div>

            @if (subtitlesError()) {
              <div hlmAlert variant="destructive">
                <ng-icon name="lucideAlertCircle" size="16" />
                <p hlmAlertDescription class="text-xs">{{ subtitlesError() }}</p>
              </div>
            }

            <div class="space-y-2">
              <div class="flex flex-wrap items-center gap-2">
                <label for="opensubtitles-api-key" class="text-xs font-medium text-foreground">
                  OpenSubtitles API Key
                </label>
                @if (s.hasOpensubtitlesApiKey) {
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
                id="opensubtitles-api-key"
                type="password"
                autocomplete="off"
                class="w-full font-mono text-xs"
                [placeholder]="
                  s.hasOpensubtitlesApiKey
                    ? 'Leave blank to keep stored OpenSubtitles API key'
                    : 'Paste OpenSubtitles API key'
                "
                [disabled]="clearOpensubtitlesApiKey()"
                [value]="opensubtitlesApiKeyInput()"
                (input)="onOpensubtitlesApiKeyInput($event)"
              />

              @if (s.hasOpensubtitlesApiKey) {
                <label class="inline-flex cursor-pointer items-center gap-2 pt-1 text-xs text-muted-foreground">
                  <input
                    type="checkbox"
                    class="h-4 w-4 rounded border-border accent-cyan-500"
                    [checked]="clearOpensubtitlesApiKey()"
                    (change)="onClearOpensubtitlesApiKeyToggle($event)"
                  />
                  <span>Clear stored OpenSubtitles API key on save</span>
                </label>
              }
            </div>

            <div class="space-y-4 rounded-xl border border-border bg-muted/20 p-4">
              <div class="space-y-0.5">
                <h3 class="text-sm font-semibold text-foreground">Optional Account Login (Higher Daily Quota)</h3>
                <p class="text-xs text-muted-foreground">
                  API-key-only requests share a small anonymous daily quota (~5 downloads/day). Adding your OpenSubtitles username and password unlocks free-account (~10–20/day) or VIP (1,000/day) quotas.
                </p>
              </div>

              <div class="grid gap-4 sm:grid-cols-2">
                <div class="space-y-1.5">
                  <label for="opensubtitles-username" class="block text-xs font-medium text-foreground">
                    OpenSubtitles Username (optional)
                  </label>
                  <input
                    hlmInput
                    id="opensubtitles-username"
                    type="text"
                    autocomplete="off"
                    placeholder="Leave blank for anonymous API key usage"
                    class="w-full font-mono text-xs"
                    [value]="opensubtitlesUsername()"
                    (input)="opensubtitlesUsername.set(asInputValue($event)); subtitlesError.set(null); opensubtitlesTestResult.set(null)"
                  />
                </div>

                <div class="space-y-1.5">
                  <div class="flex flex-wrap items-center gap-2">
                    <label for="opensubtitles-password" class="text-xs font-medium text-foreground">
                      OpenSubtitles Password (optional)
                    </label>
                    @if (s.hasOpensubtitlesPassword) {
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
                    id="opensubtitles-password"
                    type="password"
                    autocomplete="off"
                    class="w-full font-mono text-xs"
                    [placeholder]="
                      s.hasOpensubtitlesPassword
                        ? 'Leave blank to keep stored password'
                        : 'Optional OpenSubtitles password'
                    "
                    [disabled]="clearOpensubtitlesPassword()"
                    [value]="opensubtitlesPasswordInput()"
                    (input)="onOpensubtitlesPasswordInput($event)"
                  />

                  @if (s.hasOpensubtitlesPassword) {
                    <label class="inline-flex cursor-pointer items-center gap-2 pt-1 text-xs text-muted-foreground">
                      <input
                        type="checkbox"
                        class="h-4 w-4 rounded border-border accent-cyan-500"
                        [checked]="clearOpensubtitlesPassword()"
                        (change)="onClearOpensubtitlesPasswordToggle($event)"
                      />
                      <span>Clear stored OpenSubtitles password on save</span>
                    </label>
                  }
                </div>
              </div>
            </div>

            <div class="space-y-3 rounded-xl border border-border bg-muted/20 p-4">
              <div class="space-y-0.5">
                <div class="flex items-center gap-2">
                  <ng-icon name="lucideLanguages" size="15" class="text-muted-foreground" />
                  <h3 class="text-sm font-semibold text-foreground">
                    Preferred Subtitle Languages (max {{ maxSubtitleLanguages }})
                  </h3>
                </div>
                <p class="text-xs text-muted-foreground">
                  Default language filters pre-selected in Find Subtitles and Source Picker (for example
                  <code class="font-mono text-foreground">en</code>,
                  <code class="font-mono text-foreground">zh-cn</code>,
                  <code class="font-mono text-foreground">zh-tw</code>).
                </p>
              </div>

              <div class="flex flex-wrap gap-1.5">
                @for (preset of commonSubtitleLanguagePresets; track preset.code) {
                  @let active = subtitlePreferredLanguages().includes(preset.code);
                  <button
                    hlmBtn
                    type="button"
                    size="xs"
                    class="rounded-full"
                    [variant]="active ? 'default' : 'outline'"
                    (click)="toggleSubtitleLanguagePreset(preset.code)"
                  >
                    {{ preset.label }}
                    <span class="font-mono text-[10px] opacity-80">({{ preset.code }})</span>
                  </button>
                }
              </div>

              <div class="flex flex-wrap items-center gap-2">
                <input
                  hlmInput
                  id="subtitle-language-input"
                  type="text"
                  autocomplete="off"
                  placeholder="Add ISO code (e.g. es, fr, ja, pt-br)"
                  class="min-w-[200px] flex-1 font-mono text-xs"
                  [value]="subtitleLanguageInput()"
                  (input)="onSubtitleLanguageInput($event)"
                  (keydown)="onSubtitleLanguageKeydown($event)"
                />
                <button
                  hlmBtn
                  type="button"
                  variant="outline"
                  size="sm"
                  [disabled]="subtitleLanguageInput().trim().length === 0"
                  (click)="addSubtitleLanguagesFromInput()"
                >
                  <ng-icon name="lucidePlus" size="13" />
                  Add
                </button>
              </div>

              @if (subtitleLanguageError()) {
                <p class="text-xs text-destructive">{{ subtitleLanguageError() }}</p>
              }

              @if (subtitlePreferredLanguages().length === 0) {
                <p class="text-[11px] text-muted-foreground">
                  No preferred languages selected. Searches will default to <code class="font-mono">en</code> when none are selected.
                </p>
              } @else {
                <div class="flex flex-wrap gap-1.5">
                  @for (lang of subtitlePreferredLanguages(); track lang) {
                    <span
                      hlmBadge
                      variant="secondary"
                      class="inline-flex items-center gap-1.5 py-1 pl-2.5 pr-1.5 font-mono text-[11px]"
                    >
                      <span>{{ lang }}</span>
                      <button
                        type="button"
                        class="rounded-sm p-0.5 text-muted-foreground transition-colors hover:bg-destructive/15 hover:text-destructive"
                        [attr.aria-label]="'Remove subtitle language ' + lang"
                        (click)="removeSubtitleLanguage(lang)"
                      >
                        <ng-icon name="lucideX" size="12" />
                      </button>
                    </span>
                  }
                </div>
              }
            </div>

            @if (opensubtitlesTestResult(); as result) {
              @if (result.ok) {
                <div hlmAlert class="border-emerald-500/40 bg-emerald-500/10">
                  <ng-icon name="lucideCheckCircle2" size="16" class="text-emerald-500" />
                  <h3 hlmAlertTitle>Connected to OpenSubtitles</h3>
                  <p hlmAlertDescription class="text-xs">
                    {{ result.authenticated ? 'Authenticated account' : 'API key verified (anonymous)' }}
                    @if (result.userLevel) {
                      <span> · Tier: {{ result.userLevel }}</span>
                    }
                    @if (result.remaining !== undefined) {
                      <span>
                        · Daily quota: {{ result.remaining }}
                        @if (result.allowedDownloads !== undefined) {
                          /{{ result.allowedDownloads }}
                        }
                        remaining
                      </span>
                    }
                  </p>
                </div>
              } @else {
                <div hlmAlert variant="destructive">
                  <ng-icon name="lucideAlertCircle" size="16" />
                  <h3 hlmAlertTitle>OpenSubtitles connection failed</h3>
                  <p hlmAlertDescription class="text-xs">
                    {{ result.error || 'Could not reach OpenSubtitles.' }}
                  </p>
                </div>
              }
            }

            <div class="flex flex-wrap items-center gap-2 pt-1">
              <button
                hlmBtn
                type="button"
                [disabled]="savingSubtitles()"
                (click)="saveSubtitlesSettings()"
              >
                {{ savingSubtitles() ? 'Saving…' : 'Save Subtitles Settings' }}
              </button>
              <button
                hlmBtn
                type="button"
                variant="outline"
                [disabled]="
                  testingOpensubtitles() ||
                  (!opensubtitlesApiKeyInput().trim() && (!s.hasOpensubtitlesApiKey || clearOpensubtitlesApiKey()))
                "
                (click)="testOpensubtitles()"
              >
                {{ testingOpensubtitles() ? 'Testing…' : 'Test Connection' }}
              </button>
              <span class="text-[11px] text-muted-foreground">
                Tests your unsaved credentials (or stored secrets if blank) without saving.
              </span>
            </div>
          </section>

          <!-- TAB 5: Downloader -->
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

            <!-- Concurrency & Connections (Sliders + Number Inputs) -->
            <div class="space-y-4 rounded-xl border border-border bg-muted/20 p-4">
              <div class="space-y-0.5">
                <h3 class="text-sm font-semibold text-foreground">Concurrency &amp; Connections</h3>
                <p class="text-xs text-muted-foreground">
                  Control how many downloads run simultaneously and how many parallel connections each file uses ({{ minDownloaderConcurrency }}–{{ maxDownloaderConcurrency }}).
                </p>
              </div>

              <!-- Max Concurrent Downloads -->
              <div class="space-y-2">
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <label for="dl-concurrent" class="text-xs font-medium text-foreground">
                    Max Concurrent Downloads ({{ minDownloaderConcurrency }}–{{ maxDownloaderConcurrency }})
                  </label>
                  <span
                    hlmBadge
                    variant="secondary"
                    class="font-mono text-[10.5px] accent-tint-bg accent-text"
                  >
                    {{ maxConcurrentDownloads() }} active
                  </span>
                </div>

                <div class="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:gap-3">
                  <div class="flex-1 space-y-1">
                    <input
                      id="dl-concurrent-slider"
                      type="range"
                      [min]="minDownloaderConcurrency"
                      [max]="maxDownloaderConcurrency"
                      step="1"
                      aria-label="Max concurrent downloads slider"
                      class="h-2 w-full cursor-pointer appearance-none rounded-lg bg-muted accent-cyan-500"
                      [value]="maxConcurrentDownloads()"
                      (input)="onMaxConcurrentDownloadsInput(asNumber($event, maxConcurrentDownloads()))"
                    />
                    <div class="flex justify-between font-mono text-[10px] text-muted-foreground">
                      <span>1</span>
                      <span>4</span>
                      <span>8</span>
                      <span>12</span>
                      <span>16</span>
                    </div>
                  </div>

                  <div class="flex shrink-0 items-center gap-1.5">
                    <input
                      hlmInput
                      id="dl-concurrent"
                      type="number"
                      [min]="minDownloaderConcurrency"
                      [max]="maxDownloaderConcurrency"
                      step="1"
                      aria-label="Max concurrent downloads value"
                      class="w-24 font-mono text-xs text-right"
                      [value]="maxConcurrentDownloads()"
                      (input)="onConcurrencyNumberInput($event, 'concurrent')"
                      (change)="syncConcurrencyInputValue($event, maxConcurrentDownloads())"
                      (blur)="syncConcurrencyInputValue($event, maxConcurrentDownloads())"
                    />
                  </div>
                </div>
              </div>

              <!-- Connections per File / Split -->
              <div class="space-y-2 border-t border-border/60 pt-3.5">
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <label for="dl-split" class="text-xs font-medium text-foreground">
                    Connections per File / Split ({{ minDownloaderConcurrency }}–{{ maxDownloaderConcurrency }})
                  </label>
                  <span
                    hlmBadge
                    variant="secondary"
                    class="font-mono text-[10.5px] accent-tint-bg accent-text"
                  >
                    {{ formatSplitBadge(downloadSplit()) }}
                  </span>
                </div>

                <div class="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:gap-3">
                  <div class="flex-1 space-y-1">
                    <input
                      id="dl-split-slider"
                      type="range"
                      [min]="minDownloaderConcurrency"
                      [max]="maxDownloaderConcurrency"
                      step="1"
                      aria-label="Connections per file slider"
                      class="h-2 w-full cursor-pointer appearance-none rounded-lg bg-muted accent-cyan-500"
                      [value]="downloadSplit()"
                      (input)="onDownloadSplitInput(asNumber($event, downloadSplit()))"
                    />
                    <div class="flex justify-between font-mono text-[10px] text-muted-foreground">
                      <span>1</span>
                      <span>4</span>
                      <span>8</span>
                      <span>12</span>
                      <span>16</span>
                    </div>
                  </div>

                  <div class="flex shrink-0 items-center gap-1.5">
                    <input
                      hlmInput
                      id="dl-split"
                      type="number"
                      [min]="minDownloaderConcurrency"
                      [max]="maxDownloaderConcurrency"
                      step="1"
                      aria-label="Connections per file value"
                      class="w-24 font-mono text-xs text-right"
                      [value]="downloadSplit()"
                      (input)="onConcurrencyNumberInput($event, 'split')"
                      (change)="syncConcurrencyInputValue($event, downloadSplit())"
                      (blur)="syncConcurrencyInputValue($event, downloadSplit())"
                    />
                  </div>
                </div>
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

          <section hlmTabsContent="notifications" hlmCard class="gap-5 p-5">
            <div class="space-y-1">
              <div class="flex flex-wrap items-center gap-2">
                <ng-icon name="lucideMail" size="17" class="accent-text" />
                <h2 class="text-base font-semibold">Notifications &amp; Email</h2>
                <span
                  hlmBadge
                  variant="secondary"
                  class="font-mono text-[10px]"
                  [class]="
                    emailEnabled()
                      ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                      : ''
                  "
                >
                  {{ emailEnabled() ? 'EMAIL ENABLED' : 'IN-APP ONLY' }}
                </span>
              </div>
              <p class="text-xs text-muted-foreground">
                In-app bell notifications always stream live via SSE. Enable outbound email to send batched digests via Resend or SMTP.
              </p>
            </div>

            <div class="flex items-center justify-between gap-4 rounded-xl border border-border bg-muted/30 px-4 py-3">
              <div>
                <div class="text-sm font-semibold">Enable Outbound Email Delivery</div>
                <p class="text-xs text-muted-foreground">
                  Send debounced or scheduled email digests to opted-in users and admin recipients.
                </p>
              </div>
              <hlm-switch
                aria-label="Enable outbound email delivery"
                [checked]="emailEnabled()"
                (checkedChange)="emailEnabled.set($event); notificationsError.set(null)"
              />
            </div>

            @if (notificationsError()) {
              <div hlmAlert variant="destructive">
                <ng-icon name="lucideAlertCircle" size="16" />
                <p hlmAlertDescription class="text-xs">{{ notificationsError() }}</p>
              </div>
            }

            <div class="space-y-4 rounded-xl border border-border bg-muted/20 p-4">
              <div class="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h3 class="text-sm font-semibold text-foreground">Email Provider &amp; Sender</h3>
                  <p class="text-xs text-muted-foreground">
                    Choose Resend HTTPS API (recommended for Cloudflare-managed domains) or any generic SMTP relay.
                  </p>
                </div>
                <div class="inline-flex rounded-lg border border-border bg-background/70 p-1">
                  <button
                    hlmBtn
                    type="button"
                    size="xs"
                    [variant]="emailProvider() === 'resend' ? 'default' : 'ghost'"
                    (click)="selectEmailProvider('resend')"
                  >
                    Resend API
                  </button>
                  <button
                    hlmBtn
                    type="button"
                    size="xs"
                    [variant]="emailProvider() === 'smtp' ? 'default' : 'ghost'"
                    (click)="selectEmailProvider('smtp')"
                  >
                    Generic SMTP
                  </button>
                </div>
              </div>

              <div class="grid gap-4 sm:grid-cols-2">
                <div class="space-y-1.5">
                  <label for="email-from-name" class="block text-xs font-medium text-foreground">
                    From Name
                  </label>
                  <input
                    hlmInput
                    id="email-from-name"
                    type="text"
                    placeholder="bro-watch"
                    class="w-full text-xs"
                    [value]="emailFromName()"
                    (input)="emailFromName.set(asInputValue($event)); notificationsError.set(null); testEmailResult.set(null)"
                  />
                </div>
                <div class="space-y-1.5">
                  <label for="email-from-address" class="block text-xs font-medium text-foreground">
                    From Address {{ emailEnabled() ? '(required)' : '(optional while disabled)' }}
                  </label>
                  <input
                    hlmInput
                    id="email-from-address"
                    type="email"
                    autocomplete="off"
                    placeholder="noreply@yourdomain.com"
                    class="w-full font-mono text-xs"
                    [value]="emailFromAddress()"
                    (input)="emailFromAddress.set(asInputValue($event)); notificationsError.set(null); testEmailResult.set(null)"
                  />
                </div>
              </div>

              @if (emailProvider() === 'resend') {
                <div class="space-y-3 border-t border-border/60 pt-3.5">
                  <div class="space-y-2">
                    <div class="flex flex-wrap items-center gap-2">
                      <label for="resend-api-key" class="text-xs font-medium text-foreground">
                        Resend API Key
                      </label>
                      @if (s.hasResendApiKey) {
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
                      id="resend-api-key"
                      type="password"
                      autocomplete="off"
                      class="w-full font-mono text-xs"
                      [placeholder]="
                        s.hasResendApiKey
                          ? 'Leave blank to keep stored Resend API key'
                          : 're_xxxxxxxxxxxxxxxxxxxxxxxxx'
                      "
                      [disabled]="clearResendApiKey()"
                      [value]="resendApiKeyInput()"
                      (input)="onResendApiKeyInput($event)"
                    />
                    @if (s.hasResendApiKey) {
                      <label class="inline-flex cursor-pointer items-center gap-2 pt-1 text-xs text-muted-foreground">
                        <input
                          type="checkbox"
                          class="h-4 w-4 rounded border-border accent-cyan-500"
                          [checked]="clearResendApiKey()"
                          (change)="onClearResendApiKeyToggle($event)"
                        />
                        <span>Clear stored Resend API key on save</span>
                      </label>
                    }
                  </div>

                  <div class="rounded-xl border border-border bg-background/60">
                    <button
                      type="button"
                      class="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left text-xs font-semibold text-foreground transition-colors hover:bg-muted/40"
                      [attr.aria-expanded]="showCloudflareGuide()"
                      (click)="showCloudflareGuide.set(!showCloudflareGuide())"
                    >
                      <span class="flex items-center gap-2">
                        <ng-icon name="lucideBookOpen" size="14" class="accent-text shrink-0" />
                        Cloudflare + Resend Domain Setup Guide (2 min)
                      </span>
                      <ng-icon
                        [name]="showCloudflareGuide() ? 'lucideChevronUp' : 'lucideChevronDown'"
                        size="14"
                        class="text-muted-foreground"
                      />
                    </button>

                    @if (showCloudflareGuide()) {
                      <div class="space-y-2.5 border-t border-border/60 px-3.5 py-3 text-xs text-muted-foreground">
                        <p>
                          Cloudflare Email Routing only forwards inbound mail. For outbound notifications from your own domain without ISP port 25/587 blocks, pair Cloudflare DNS with Resend's HTTPS API (free tier: 3,000 emails/month, 100/day):
                        </p>
                        <ol class="list-decimal space-y-1.5 pl-4 text-foreground/90">
                          <li>
                            <strong>Add your domain in Resend:</strong> Sign in to Resend → <em>Domains</em> → <em>Add Domain</em> and enter your Cloudflare domain or a dedicated subdomain such as <code class="rounded bg-muted px-1 py-0.5 font-mono text-[11px]">mail.yourdomain.com</code>.
                          </li>
                          <li>
                            <strong>Approve Cloudflare DNS records:</strong> Click <em>Sign in to Cloudflare</em> inside Resend to publish the required <code class="font-mono text-[11px]">SPF</code> (TXT), <code class="font-mono text-[11px]">DKIM</code> (TXT), and optional <code class="font-mono text-[11px]">DMARC</code> records automatically, then wait for <strong>Verified</strong> status.
                          </li>
                          <li>
                            <strong>Create a sending API key:</strong> Go to Resend → <em>API Keys</em> → <em>Create API Key</em> with <strong>Sending access</strong> scoped to your verified domain and copy the <code class="font-mono text-[11px]">re_…</code> token.
                          </li>
                          <li>
                            <strong>Configure &amp; test below:</strong> Paste the key above, set <strong>From Address</strong> to a matching address on that domain (for example <code class="font-mono text-[11px]">noreply&#64;mail.yourdomain.com</code>), click <strong>Send Test Email</strong>, and save.
                          </li>
                        </ol>
                      </div>
                    }
                  </div>
                </div>
              } @else {
                <div class="space-y-3 border-t border-border/60 pt-3.5">
                  <div class="grid gap-4 sm:grid-cols-3">
                    <div class="space-y-1.5 sm:col-span-2">
                      <label for="smtp-host" class="block text-xs font-medium text-foreground">
                        SMTP Host
                      </label>
                      <input
                        hlmInput
                        id="smtp-host"
                        type="text"
                        autocomplete="off"
                        placeholder="smtp.example.com"
                        class="w-full font-mono text-xs"
                        [value]="smtpHost()"
                        (input)="smtpHost.set(asInputValue($event)); notificationsError.set(null); testEmailResult.set(null)"
                      />
                    </div>
                    <div class="space-y-1.5">
                      <label for="smtp-port" class="block text-xs font-medium text-foreground">
                        SMTP Port (1–65535)
                      </label>
                      <input
                        hlmInput
                        id="smtp-port"
                        type="number"
                        min="1"
                        max="65535"
                        step="1"
                        class="w-full font-mono text-xs"
                        [value]="smtpPortInput()"
                        (input)="smtpPortInput.set(asInputValue($event)); notificationsError.set(null); testEmailResult.set(null)"
                      />
                    </div>
                  </div>

                  <div class="flex items-center justify-between gap-4 rounded-lg border border-border bg-background/60 px-3.5 py-2.5">
                    <div>
                      <div class="text-xs font-semibold text-foreground">Use Implicit TLS / SSL (SMTPS)</div>
                      <p class="text-[11px] text-muted-foreground">
                        Enable for port 465 (SMTPS). Leave off for port 587 (STARTTLS) or local relays.
                      </p>
                    </div>
                    <hlm-switch
                      aria-label="Use implicit TLS for SMTP"
                      [checked]="smtpSecure()"
                      (checkedChange)="smtpSecure.set($event); notificationsError.set(null); testEmailResult.set(null)"
                    />
                  </div>

                  <div class="grid gap-4 sm:grid-cols-2">
                    <div class="space-y-1.5">
                      <label for="smtp-user" class="block text-xs font-medium text-foreground">
                        SMTP Username (optional)
                      </label>
                      <input
                        hlmInput
                        id="smtp-user"
                        type="text"
                        autocomplete="off"
                        placeholder="Leave blank for unauthenticated relay"
                        class="w-full font-mono text-xs"
                        [value]="smtpUser()"
                        (input)="smtpUser.set(asInputValue($event)); notificationsError.set(null); testEmailResult.set(null)"
                      />
                    </div>

                    <div class="space-y-1.5">
                      <div class="flex flex-wrap items-center gap-2">
                        <label for="smtp-pass" class="text-xs font-medium text-foreground">
                          SMTP Password (optional)
                        </label>
                        @if (s.hasSmtpPassword) {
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
                        id="smtp-pass"
                        type="password"
                        autocomplete="off"
                        class="w-full font-mono text-xs"
                        [placeholder]="
                          s.hasSmtpPassword
                            ? 'Leave blank to keep stored SMTP password'
                            : 'Optional SMTP password'
                        "
                        [disabled]="clearSmtpPassword()"
                        [value]="smtpPassInput()"
                        (input)="onSmtpPassInput($event)"
                      />
                      @if (s.hasSmtpPassword) {
                        <label class="inline-flex cursor-pointer items-center gap-2 pt-1 text-xs text-muted-foreground">
                          <input
                            type="checkbox"
                            class="h-4 w-4 rounded border-border accent-cyan-500"
                            [checked]="clearSmtpPassword()"
                            (change)="onClearSmtpPasswordToggle($event)"
                          />
                          <span>Clear stored SMTP password on save</span>
                        </label>
                      }
                    </div>
                  </div>
                </div>
              }
            </div>

            <div class="space-y-3 rounded-xl border border-border bg-muted/20 p-4">
              <div class="space-y-0.5">
                <div class="flex items-center gap-2">
                  <ng-icon name="lucideSend" size="14" class="text-muted-foreground" />
                  <h3 class="text-sm font-semibold text-foreground">Send Test Email</h3>
                </div>
                <p class="text-xs text-muted-foreground">
                  Tests your current unsaved provider, sender, and credential fields (or stored secrets if blank) without saving.
                </p>
              </div>

              <div class="flex flex-wrap items-center gap-2">
                <input
                  hlmInput
                  id="test-email-to"
                  type="email"
                  autocomplete="off"
                  placeholder="recipient@example.com"
                  class="min-w-[220px] flex-1 font-mono text-xs"
                  [value]="testEmailTo()"
                  (input)="testEmailTo.set(asInputValue($event)); testEmailValidationError.set(null); testEmailResult.set(null)"
                  (keydown.enter)="sendTestEmail()"
                />
                <button
                  hlmBtn
                  type="button"
                  variant="outline"
                  [disabled]="testingEmail() || testEmailTo().trim().length === 0"
                  (click)="sendTestEmail()"
                >
                  <ng-icon name="lucideSend" size="13" />
                  {{ testingEmail() ? 'Sending…' : 'Send Test Email' }}
                </button>
              </div>

              @if (myAdminEmailTargets().length > 0) {
                <div class="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                  <span>Quick fill:</span>
                  @for (target of myAdminEmailTargets(); track target.id) {
                    <button
                      type="button"
                      class="rounded-md border border-border bg-background/70 px-2 py-0.5 font-mono text-[11px] text-foreground transition-colors hover:bg-muted"
                      (click)="testEmailTo.set(target.target); testEmailValidationError.set(null); testEmailResult.set(null)"
                    >
                      {{ target.target }}
                    </button>
                  }
                </div>
              }

              @if (testEmailValidationError()) {
                <div hlmAlert variant="destructive">
                  <ng-icon name="lucideAlertCircle" size="15" />
                  <p hlmAlertDescription class="text-xs">{{ testEmailValidationError() }}</p>
                </div>
              }

              @if (testEmailResult(); as result) {
                @if (result.ok) {
                  <div hlmAlert class="border-emerald-500/40 bg-emerald-500/10">
                    <ng-icon name="lucideCheckCircle2" size="16" class="text-emerald-500" />
                    <h4 hlmAlertTitle>Test email sent</h4>
                    <p hlmAlertDescription class="text-xs">
                      Delivered via {{ result.provider === 'smtp' ? 'SMTP' : 'Resend' }} to
                      <code class="font-mono text-foreground">{{ testEmailTo().trim() }}</code>.
                    </p>
                  </div>
                } @else {
                  <div hlmAlert variant="destructive">
                    <ng-icon name="lucideAlertCircle" size="16" />
                    <h4 hlmAlertTitle>Test email failed</h4>
                    <p hlmAlertDescription class="text-xs">
                      {{ result.error || 'Unable to send test email.' }}
                    </p>
                  </div>
                }
              }
            </div>

            <div class="space-y-4 rounded-xl border border-border bg-muted/20 p-4">
              <div class="space-y-1">
                <div class="flex items-center gap-2">
                  <ng-icon name="lucideBell" size="15" class="text-muted-foreground" />
                  <h3 class="text-sm font-semibold text-foreground">Admin Alert Recipients</h3>
                </div>
                <p class="text-xs text-muted-foreground">
                  New media request alerts (and optional download-failure alerts) are sent to admin saved email targets opted into alerts, plus any static fallback addresses below.
                </p>
              </div>

              <div class="space-y-2">
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div class="text-xs font-semibold text-foreground">
                      Your Saved Email Targets ({{ optedInAdminTargetsCount() }}/{{ myAdminEmailTargets().length }} opted into admin alerts)
                    </div>
                    <p class="text-[11px] text-muted-foreground">
                      Per-admin alerts are suppressed automatically when you read them in the notification bell. Add or remove addresses in the topbar <strong>Account</strong> menu; other admin accounts manage their own alert targets there too.
                    </p>
                  </div>
                  <button
                    hlmBtn
                    type="button"
                    variant="ghost"
                    size="xs"
                    [disabled]="loadingAdminTargets()"
                    (click)="loadAdminEmailTargets()"
                  >
                    <ng-icon
                      name="lucideRefreshCw"
                      size="12"
                      [class.animate-spin]="loadingAdminTargets()"
                    />
                    Refresh
                  </button>
                </div>

                @if (myAdminEmailTargets().length === 0) {
                  <div class="rounded-lg border border-dashed border-border bg-background/50 px-3 py-3 text-xs text-muted-foreground">
                    You have no saved email addresses yet. Open the <strong>Account</strong> menu in the top bar to save up to 5 email addresses and opt them into admin alerts.
                  </div>
                } @else {
                  <div class="space-y-2">
                    @for (target of myAdminEmailTargets(); track target.id) {
                      <div class="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-background/60 px-3 py-2.5">
                        <div class="min-w-0 flex-1 space-y-0.5">
                          <div class="flex flex-wrap items-center gap-1.5">
                            <span class="truncate font-mono text-xs font-medium text-foreground">
                              {{ target.target }}
                            </span>
                            @if (target.label) {
                              <span hlmBadge variant="secondary" class="text-[10px]">
                                {{ target.label }}
                              </span>
                            }
                            @if (target.isDefault) {
                              <span hlmBadge variant="secondary" class="font-mono text-[10px]">
                                DEFAULT
                              </span>
                            }
                          </div>
                        </div>
                        <div class="flex items-center gap-2">
                          <span class="text-[11px] text-muted-foreground">Admin alerts</span>
                          <hlm-switch
                            [attr.aria-label]="'Toggle admin alerts for ' + target.target"
                            [checked]="target.receiveAdminAlerts"
                            [disabled]="updatingTargetId() === target.id"
                            (checkedChange)="toggleMyAdminTargetAlert(target, $event)"
                          />
                        </div>
                      </div>
                    }
                  </div>
                }
              </div>

              <div class="space-y-2.5 border-t border-border/60 pt-3.5">
                <div>
                  <label for="static-admin-recipient-input" class="block text-xs font-semibold text-foreground">
                    Static Fallback Email Recipients (optional, max {{ maxAdminRecipients }})
                  </label>
                  <p class="text-[11px] text-muted-foreground">
                    Shared addresses (such as a household alias or ops inbox) deduplicated case-insensitively against admin saved targets. Suppressed if any admin reads the alert in-app or acts on the request.
                  </p>
                </div>

                <div class="flex flex-wrap items-center gap-2">
                  <input
                    hlmInput
                    id="static-admin-recipient-input"
                    type="text"
                    autocomplete="off"
                    placeholder="ops@yourdomain.com, admin@yourdomain.com"
                    class="min-w-[220px] flex-1 font-mono text-xs"
                    [value]="staticRecipientInput()"
                    (input)="onStaticRecipientInput($event)"
                    (keydown)="onStaticRecipientKeydown($event)"
                  />
                  <button
                    hlmBtn
                    type="button"
                    variant="outline"
                    size="sm"
                    [disabled]="staticRecipientInput().trim().length === 0"
                    (click)="addStaticRecipientsFromInput()"
                  >
                    <ng-icon name="lucidePlus" size="13" />
                    Add
                  </button>
                </div>

                @if (staticRecipientError()) {
                  <p class="text-xs text-destructive">{{ staticRecipientError() }}</p>
                }

                @if (adminEmailRecipients().length === 0) {
                  <p class="text-[11px] text-muted-foreground">
                    No static fallback recipients configured. Press Enter or comma to add addresses.
                  </p>
                } @else {
                  <div class="flex flex-wrap gap-1.5">
                    @for (email of adminEmailRecipients(); track email) {
                      <span
                        hlmBadge
                        variant="secondary"
                        class="inline-flex items-center gap-1.5 py-1 pl-2.5 pr-1.5 font-mono text-[11px]"
                      >
                        <ng-icon name="lucideMail" size="11" class="text-muted-foreground" />
                        <span>{{ email }}</span>
                        <button
                          type="button"
                          class="rounded-sm p-0.5 text-muted-foreground transition-colors hover:bg-destructive/15 hover:text-destructive"
                          [attr.aria-label]="'Remove fallback recipient ' + email"
                          (click)="removeStaticRecipient(email)"
                        >
                          <ng-icon name="lucideX" size="12" />
                        </button>
                      </span>
                    }
                  </div>
                }
              </div>
            </div>

            <div class="grid gap-4 lg:grid-cols-2">
              <div class="space-y-3.5 rounded-xl border border-border bg-muted/20 p-4">
                <div class="space-y-0.5">
                  <div class="flex items-center gap-2">
                    <ng-icon name="lucideClock" size="14" class="accent-text" />
                    <h3 class="text-sm font-semibold text-foreground">Admin Digest Schedule</h3>
                  </div>
                  <p class="text-xs text-muted-foreground">
                    Batch incoming request and failure alerts to reduce inbox noise.
                  </p>
                </div>

                <div class="grid grid-cols-3 gap-1.5 rounded-lg border border-border bg-background/70 p-1">
                  <button
                    hlmBtn
                    type="button"
                    size="xs"
                    [variant]="adminDigestMode() === 'debounce' ? 'default' : 'ghost'"
                    (click)="adminDigestMode.set('debounce'); notificationsError.set(null)"
                  >
                    Smart Debounce
                  </button>
                  <button
                    hlmBtn
                    type="button"
                    size="xs"
                    [variant]="adminDigestMode() === 'interval' ? 'default' : 'ghost'"
                    (click)="adminDigestMode.set('interval'); notificationsError.set(null)"
                  >
                    Every X Hours
                  </button>
                  <button
                    hlmBtn
                    type="button"
                    size="xs"
                    [variant]="adminDigestMode() === 'daily' ? 'default' : 'ghost'"
                    (click)="adminDigestMode.set('daily'); notificationsError.set(null)"
                  >
                    Daily Digest
                  </button>
                </div>

                @if (adminDigestMode() === 'debounce') {
                  <div class="grid gap-3 sm:grid-cols-2">
                    <div class="space-y-1">
                      <label for="admin-debounce-min" class="block text-xs font-medium text-foreground">
                        Quiet Window (min, 0–1440)
                      </label>
                      <input
                        hlmInput
                        id="admin-debounce-min"
                        type="number"
                        min="0"
                        max="1440"
                        step="1"
                        class="w-full font-mono text-xs"
                        [value]="adminDebounceMinutesInput()"
                        (input)="adminDebounceMinutesInput.set(asInputValue($event)); notificationsError.set(null)"
                      />
                    </div>
                    <div class="space-y-1">
                      <label for="admin-maxwait-min" class="block text-xs font-medium text-foreground">
                        Max Wait Cap (min, ≥ quiet)
                      </label>
                      <input
                        hlmInput
                        id="admin-maxwait-min"
                        type="number"
                        min="0"
                        max="1440"
                        step="1"
                        class="w-full font-mono text-xs"
                        [value]="adminMaxWaitMinutesInput()"
                        (input)="adminMaxWaitMinutesInput.set(asInputValue($event)); notificationsError.set(null)"
                      />
                    </div>
                  </div>
                  <p class="text-[11px] text-muted-foreground">
                    Waits for quiet minutes after the last alert (capped at max wait). Set quiet window to <code class="font-mono">0</code> to send immediately.
                  </p>
                } @else if (adminDigestMode() === 'interval') {
                  <div class="space-y-1">
                    <label for="admin-interval-hours" class="block text-xs font-medium text-foreground">
                      Interval (hours, 1–24)
                    </label>
                    <input
                      hlmInput
                      id="admin-interval-hours"
                      type="number"
                      min="1"
                      max="24"
                      step="1"
                      class="w-full font-mono text-xs"
                      [value]="adminIntervalHoursInput()"
                      (input)="adminIntervalHoursInput.set(asInputValue($event)); notificationsError.set(null)"
                    />
                    <p class="text-[11px] text-muted-foreground">
                      Bundles unread alerts every N hours. Skips sending if 0 unsuppressed items remain.
                    </p>
                  </div>
                } @else {
                  <div class="space-y-1">
                    <div class="flex flex-wrap items-center justify-between gap-2">
                      <label for="admin-daily-time" class="text-xs font-medium text-foreground">
                        Daily Send Time (24h HH:MM)
                      </label>
                      <span hlmBadge variant="secondary" class="font-mono text-[10px]">
                        TZ: {{ serverTimezone() }}
                      </span>
                    </div>
                    <input
                      hlmInput
                      id="admin-daily-time"
                      type="text"
                      inputmode="numeric"
                      placeholder="09:00"
                      class="w-full font-mono text-xs"
                      [value]="adminDailyTime()"
                      (input)="adminDailyTime.set(asInputValue($event)); notificationsError.set(null)"
                    />
                    <p class="text-[11px] text-muted-foreground">
                      Uses Server Timezone (configured in <em>Request Credits</em>). DST-safe and sends nothing on quiet days.
                    </p>
                  </div>
                }
              </div>

              <div class="space-y-3.5 rounded-xl border border-border bg-muted/20 p-4">
                <div class="space-y-0.5">
                  <div class="flex items-center gap-2">
                    <ng-icon name="lucideClock" size="14" class="accent-text" />
                    <h3 class="text-sm font-semibold text-foreground">User Digest Schedule</h3>
                  </div>
                  <p class="text-xs text-muted-foreground">
                    Batch terminal request resolution emails (available, partial, declined, failed, or cancelled).
                  </p>
                </div>

                <div class="grid grid-cols-3 gap-1.5 rounded-lg border border-border bg-background/70 p-1">
                  <button
                    hlmBtn
                    type="button"
                    size="xs"
                    [variant]="userDigestMode() === 'debounce' ? 'default' : 'ghost'"
                    (click)="userDigestMode.set('debounce'); notificationsError.set(null)"
                  >
                    Smart Debounce
                  </button>
                  <button
                    hlmBtn
                    type="button"
                    size="xs"
                    [variant]="userDigestMode() === 'interval' ? 'default' : 'ghost'"
                    (click)="userDigestMode.set('interval'); notificationsError.set(null)"
                  >
                    Every X Hours
                  </button>
                  <button
                    hlmBtn
                    type="button"
                    size="xs"
                    [variant]="userDigestMode() === 'daily' ? 'default' : 'ghost'"
                    (click)="userDigestMode.set('daily'); notificationsError.set(null)"
                  >
                    Daily Digest
                  </button>
                </div>

                @if (userDigestMode() === 'debounce') {
                  <div class="grid gap-3 sm:grid-cols-2">
                    <div class="space-y-1">
                      <label for="user-debounce-min" class="block text-xs font-medium text-foreground">
                        Quiet Window (min, 0–1440)
                      </label>
                      <input
                        hlmInput
                        id="user-debounce-min"
                        type="number"
                        min="0"
                        max="1440"
                        step="1"
                        class="w-full font-mono text-xs"
                        [value]="userDebounceMinutesInput()"
                        (input)="userDebounceMinutesInput.set(asInputValue($event)); notificationsError.set(null)"
                      />
                    </div>
                    <div class="space-y-1">
                      <label for="user-maxwait-min" class="block text-xs font-medium text-foreground">
                        Max Wait Cap (min, ≥ quiet)
                      </label>
                      <input
                        hlmInput
                        id="user-maxwait-min"
                        type="number"
                        min="0"
                        max="1440"
                        step="1"
                        class="w-full font-mono text-xs"
                        [value]="userMaxWaitMinutesInput()"
                        (input)="userMaxWaitMinutesInput.set(asInputValue($event)); notificationsError.set(null)"
                      />
                    </div>
                  </div>
                  <p class="text-[11px] text-muted-foreground">
                    Combines multiple resolved requests into a single email. Set quiet window to <code class="font-mono">0</code> to send immediately.
                  </p>
                } @else if (userDigestMode() === 'interval') {
                  <div class="space-y-1">
                    <label for="user-interval-hours" class="block text-xs font-medium text-foreground">
                      Interval (hours, 1–24)
                    </label>
                    <input
                      hlmInput
                      id="user-interval-hours"
                      type="number"
                      min="1"
                      max="24"
                      step="1"
                      class="w-full font-mono text-xs"
                      [value]="userIntervalHoursInput()"
                      (input)="userIntervalHoursInput.set(asInputValue($event)); notificationsError.set(null)"
                    />
                    <p class="text-[11px] text-muted-foreground">
                      Sends terminal request summaries every N hours when unsuppressed updates exist.
                    </p>
                  </div>
                } @else {
                  <div class="space-y-1">
                    <div class="flex flex-wrap items-center justify-between gap-2">
                      <label for="user-daily-time" class="text-xs font-medium text-foreground">
                        Daily Send Time (24h HH:MM)
                      </label>
                      <span hlmBadge variant="secondary" class="font-mono text-[10px]">
                        TZ: {{ serverTimezone() }}
                      </span>
                    </div>
                    <input
                      hlmInput
                      id="user-daily-time"
                      type="text"
                      inputmode="numeric"
                      placeholder="09:00"
                      class="w-full font-mono text-xs"
                      [value]="userDailyTime()"
                      (input)="userDailyTime.set(asInputValue($event)); notificationsError.set(null)"
                    />
                    <p class="text-[11px] text-muted-foreground">
                      Uses Server Timezone (configured in <em>Request Credits</em>). DST-safe and sends nothing on quiet days.
                    </p>
                  </div>
                }
              </div>
            </div>

            <div class="space-y-3">
              <div class="flex items-center justify-between gap-4 rounded-xl border border-border bg-muted/30 px-4 py-3">
                <div>
                  <div class="text-sm font-medium">Suppress Email If Already Read In-App</div>
                  <p class="text-xs text-muted-foreground">
                    Skip sending pending digest items when the recipient already read the in-app bell notification before the digest fires.
                  </p>
                </div>
                <hlm-switch
                  aria-label="Suppress email if already read in-app"
                  [checked]="suppressEmailIfReadInApp()"
                  (checkedChange)="suppressEmailIfReadInApp.set($event)"
                />
              </div>

              <div class="flex items-center justify-between gap-4 rounded-xl border border-border bg-muted/30 px-4 py-3">
                <div class="flex items-start gap-2.5">
                  <ng-icon name="lucideShieldAlert" size="16" class="mt-0.5 shrink-0 text-amber-500" />
                  <div>
                    <div class="text-sm font-medium">Notify Admin on Download Failure</div>
                    <p class="text-xs text-muted-foreground">
                      Emit in-app and batched admin email alerts when a download enters <code class="font-mono">failed</code> status (suppressed if retried and recovered before the digest sends).
                    </p>
                  </div>
                </div>
                <hlm-switch
                  aria-label="Notify admin on download failure"
                  [checked]="notifyAdminOnDownloadFailed()"
                  (checkedChange)="notifyAdminOnDownloadFailed.set($event)"
                />
              </div>
            </div>

            <div class="pt-1">
              <button
                hlmBtn
                type="button"
                [disabled]="savingNotifications()"
                (click)="saveNotificationsSettings()"
              >
                {{ savingNotifications() ? 'Saving…' : 'Save Notifications & Email' }}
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

      <app-folder-browser
        [open]="folderBrowserOpen()"
        [initialPath]="folderBrowserInitialPath()"
        [presetRoots]="settings()?.libraryRoots ?? []"
        [browseScope]="folderBrowseScope()"
        [title]="folderBrowserTitle()"
        (closed)="closeFolderBrowser()"
        (selected)="onLibraryRootFolderSelected($event)"
      />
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
  protected readonly minDownloaderConcurrency = MIN_DOWNLOADER_CONCURRENCY;
  protected readonly maxDownloaderConcurrency = MAX_DOWNLOADER_CONCURRENCY;
  protected readonly maxAdminRecipients = MAX_ADMIN_EMAIL_RECIPIENTS;
  protected readonly maxSubtitleLanguages = MAX_SUBTITLE_PREFERRED_LANGUAGES;
  protected readonly commonSubtitleLanguagePresets: ReadonlyArray<{ code: string; label: string }> = [
    { code: 'en', label: 'English' },
    { code: 'zh-cn', label: 'Chinese (Simplified)' },
    { code: 'zh-tw', label: 'Chinese (Traditional)' },
    { code: 'es', label: 'Spanish' },
    { code: 'fr', label: 'French' },
    { code: 'de', label: 'German' },
    { code: 'ja', label: 'Japanese' },
    { code: 'ko', label: 'Korean' },
    { code: 'pt-br', label: 'Portuguese (BR)' },
  ];

  protected readonly settings = signal<PublicSettings | null>(null);
  protected readonly detectedRoots = signal<MediaRootInfo[]>([]);
  protected readonly mediaRootsMode = signal<MediaRootsMode>('explicit');
  protected readonly browseFilesystemAllowed = signal<boolean>(false);
  protected readonly loading = signal<boolean>(false);
  protected readonly loadError = signal<string | null>(null);

  // Stream Addon form state (write-only secret)
  protected readonly manifestUrlInput = signal<string>('');
  protected readonly clearManifestUrl = signal<boolean>(false);
  protected readonly cachedOnlyDefault = signal<boolean>(true);
  protected readonly savingAddon = signal<boolean>(false);
  protected readonly testingManifest = signal<boolean>(false);
  protected readonly manifestTestResult = signal<ManifestTestResult | null>(null);

  // OpenList form state (write-only static Admin Token)
  protected readonly openlistEnabled = signal<boolean>(false);
  protected readonly openlistUrl = signal<string>('');
  protected readonly openlistTokenInput = signal<string>('');
  protected readonly clearOpenlistToken = signal<boolean>(false);
  protected readonly openlistDownloadMode = signal<OpenListDownloadMode>('proxy');
  protected readonly openlistError = signal<string | null>(null);
  protected readonly savingOpenlist = signal<boolean>(false);
  protected readonly testingOpenlist = signal<boolean>(false);
  protected readonly openlistTestResult = signal<OpenListTestResult | null>(null);

  // Storage & Naming state
  protected readonly jellyfinNamingEnabled = signal<boolean>(true);
  protected readonly libraryRoots = signal<LibraryRootDraft[]>([]);
  protected readonly storageError = signal<string | null>(null);
  protected readonly savingStorage = signal<boolean>(false);
  protected readonly folderBrowserTarget = signal<SettingsFolderBrowserTarget>({ kind: 'closed' });

  protected readonly folderBrowserOpen = computed(
    () => this.folderBrowserTarget().kind !== 'closed',
  );
  protected readonly folderBrowseScope = computed<FolderBrowseScope>(() =>
    this.browseFilesystemAllowed() ? 'filesystem' : 'roots',
  );
  protected readonly canBrowseFolders = computed(
    () => this.browseFilesystemAllowed() || this.detectedRoots().length > 0,
  );
  protected readonly folderBrowserTitle = computed(() =>
    this.browseFilesystemAllowed() ? 'Browse Container Folders' : 'Browse Media Roots',
  );
  protected readonly folderBrowserInitialPath = computed<string | null>(() => {
    const target = this.folderBrowserTarget();
    if (target.kind !== 'row') return null;
    const path = this.libraryRoots()[target.index]?.containerPath.trim();
    return path && path.length > 0 ? path : null;
  });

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
  protected readonly refreshingJellyfin = signal<boolean>(false);
  protected readonly jellyfinTestResult = signal<JellyfinTestResult | null>(null);

  // OpenSubtitles form state (write-only API key & password)
  protected readonly opensubtitlesApiKeyInput = signal<string>('');
  protected readonly clearOpensubtitlesApiKey = signal<boolean>(false);
  protected readonly opensubtitlesUsername = signal<string>('');
  protected readonly opensubtitlesPasswordInput = signal<string>('');
  protected readonly clearOpensubtitlesPassword = signal<boolean>(false);
  protected readonly subtitlePreferredLanguages = signal<string[]>([
    ...DEFAULT_SUBTITLE_PREFERRED_LANGUAGES,
  ]);
  protected readonly subtitleLanguageInput = signal<string>('');
  protected readonly subtitleLanguageError = signal<string | null>(null);
  protected readonly subtitlesError = signal<string | null>(null);
  protected readonly savingSubtitles = signal<boolean>(false);
  protected readonly testingOpensubtitles = signal<boolean>(false);
  protected readonly opensubtitlesTestResult = signal<OpenSubtitlesTestResult | null>(null);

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

  protected readonly emailEnabled = signal<boolean>(false);
  protected readonly emailProvider = signal<EmailProviderId>('resend');
  protected readonly emailFromAddress = signal<string>('');
  protected readonly emailFromName = signal<string>('bro-watch');
  protected readonly resendApiKeyInput = signal<string>('');
  protected readonly clearResendApiKey = signal<boolean>(false);
  protected readonly showCloudflareGuide = signal<boolean>(false);
  protected readonly smtpHost = signal<string>('');
  protected readonly smtpPortInput = signal<string>('587');
  protected readonly smtpSecure = signal<boolean>(false);
  protected readonly smtpUser = signal<string>('');
  protected readonly smtpPassInput = signal<string>('');
  protected readonly clearSmtpPassword = signal<boolean>(false);

  protected readonly myAdminEmailTargets = signal<NotificationTargetDTO[]>([]);
  protected readonly loadingAdminTargets = signal<boolean>(false);
  protected readonly updatingTargetId = signal<number | null>(null);
  protected readonly optedInAdminTargetsCount = computed(
    () => this.myAdminEmailTargets().filter((item) => item.receiveAdminAlerts).length,
  );

  protected readonly adminEmailRecipients = signal<string[]>([]);
  protected readonly staticRecipientInput = signal<string>('');
  protected readonly staticRecipientError = signal<string | null>(null);

  protected readonly adminDigestMode = signal<DigestMode>(DEFAULT_ADMIN_DIGEST.mode);
  protected readonly adminDebounceMinutesInput = signal<string>(
    String(DEFAULT_ADMIN_DIGEST.debounceMinutes),
  );
  protected readonly adminMaxWaitMinutesInput = signal<string>(
    String(DEFAULT_ADMIN_DIGEST.maxWaitMinutes),
  );
  protected readonly adminIntervalHoursInput = signal<string>(
    String(DEFAULT_ADMIN_DIGEST.intervalHours),
  );
  protected readonly adminDailyTime = signal<string>(DEFAULT_ADMIN_DIGEST.dailyTime);

  protected readonly userDigestMode = signal<DigestMode>(DEFAULT_USER_DIGEST.mode);
  protected readonly userDebounceMinutesInput = signal<string>(
    String(DEFAULT_USER_DIGEST.debounceMinutes),
  );
  protected readonly userMaxWaitMinutesInput = signal<string>(
    String(DEFAULT_USER_DIGEST.maxWaitMinutes),
  );
  protected readonly userIntervalHoursInput = signal<string>(
    String(DEFAULT_USER_DIGEST.intervalHours),
  );
  protected readonly userDailyTime = signal<string>(DEFAULT_USER_DIGEST.dailyTime);

  protected readonly suppressEmailIfReadInApp = signal<boolean>(true);
  protected readonly notifyAdminOnDownloadFailed = signal<boolean>(false);
  protected readonly notificationsError = signal<string | null>(null);
  protected readonly savingNotifications = signal<boolean>(false);

  protected readonly testEmailTo = signal<string>('');
  protected readonly testingEmail = signal<boolean>(false);
  protected readonly testEmailValidationError = signal<string | null>(null);
  protected readonly testEmailResult = signal<EmailTestResult | null>(null);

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
      const [settingsRes, rootsRes, targetsRes] = await Promise.all([
        this.api.get<SettingsResponse>('/api/settings'),
        this.api
          .get<MediaRootsResponse>('/api/files/roots')
          .catch(
            (): MediaRootsResponse => ({
              roots: [],
              mode: 'explicit',
              browseFilesystemAllowed: false,
            }),
          ),
        this.api
          .get<NotificationTargetsListResponse>('/api/me/notification-targets', {
            channel: 'email',
          })
          .catch(() => ({ targets: [], maxPerChannel: 5 })),
      ]);

      this.hydrateFromPublicSettings(settingsRes.settings);
      this.applyMediaRootsResponse(rootsRes);
      this.myAdminEmailTargets.set(targetsRes.targets);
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

  protected onOpenlistEnabledChange(enabled: boolean): void {
    this.openlistEnabled.set(enabled);
    this.openlistError.set(null);
  }

  protected onOpenlistUrlInput(event: Event): void {
    this.openlistUrl.set(this.asInputValue(event));
    this.openlistError.set(null);
    this.openlistTestResult.set(null);
  }

  protected onOpenlistTokenInput(event: Event): void {
    const val = this.asInputValue(event);
    this.openlistTokenInput.set(val);
    if (val.trim().length > 0) {
      this.clearOpenlistToken.set(false);
    }
    this.openlistError.set(null);
    this.openlistTestResult.set(null);
  }

  protected onClearOpenlistTokenToggle(event: Event): void {
    const checked = (event.target as HTMLInputElement).checked;
    this.clearOpenlistToken.set(checked);
    if (checked) {
      this.openlistTokenInput.set('');
    }
    this.openlistError.set(null);
    this.openlistTestResult.set(null);
  }

  protected selectOpenlistDownloadMode(mode: OpenListDownloadMode): void {
    this.openlistDownloadMode.set(mode === 'direct' ? 'direct' : 'proxy');
    this.openlistError.set(null);
  }

  protected async saveOpenlistSettings(): Promise<void> {
    this.openlistError.set(null);
    const draft: OpenListDraft = {
      openlistEnabled: this.openlistEnabled(),
      openlistUrl: this.openlistUrl(),
      tokenInput: this.openlistTokenInput(),
      clearToken: this.clearOpenlistToken(),
      openlistDownloadMode: this.openlistDownloadMode(),
    };

    const validationError = validateOpenListDraft(draft);
    if (validationError) {
      this.openlistError.set(validationError);
      return;
    }

    this.savingOpenlist.set(true);
    try {
      const payload = buildOpenListUpdatePayload(draft);
      const res = await this.api.put<SettingsResponse>('/api/settings', payload);
      this.hydrateFromPublicSettings(res.settings);
      this.toast.success('OpenList settings saved');
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : 'Failed to save OpenList settings.';
      this.openlistError.set(msg);
      this.toast.error(msg);
    } finally {
      this.savingOpenlist.set(false);
    }
  }

  protected async testOpenlist(): Promise<void> {
    this.openlistError.set(null);
    this.openlistTestResult.set(null);
    const draft = {
      openlistUrl: this.openlistUrl(),
      tokenInput: this.openlistTokenInput(),
      clearToken: this.clearOpenlistToken(),
    };

    const validationError = validateTestOpenListDraft(draft);
    if (validationError) {
      this.openlistError.set(validationError);
      return;
    }

    this.testingOpenlist.set(true);
    try {
      const payload = buildTestOpenListPayload(draft);
      const res = await this.api.post<OpenListTestResult>('/api/settings/test-openlist', payload);
      this.openlistTestResult.set(res);
    } catch (err) {
      this.openlistTestResult.set({
        ok: false,
        error: err instanceof ApiError ? err.message : 'OpenList connection test failed.',
      });
    } finally {
      this.testingOpenlist.set(false);
    }
  }

  protected hasRootPath(containerPath: string): boolean {
    return this.libraryRoots().some((r) => r.containerPath.trim() === containerPath.trim());
  }

  protected addDetectedRoot(root: MediaRootInfo): void {
    const label = deriveLibraryRootLabelFromPath(root.path);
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

  protected openFolderBrowserForAdd(): void {
    if (!this.canBrowseFolders()) return;
    this.folderBrowserTarget.set({ kind: 'add' });
  }

  protected openFolderBrowserForRow(index: number): void {
    if (!this.canBrowseFolders()) return;
    if (index < 0 || index >= this.libraryRoots().length) return;
    this.folderBrowserTarget.set({ kind: 'row', index });
  }

  protected closeFolderBrowser(): void {
    this.folderBrowserTarget.set({ kind: 'closed' });
  }

  protected onLibraryRootFolderSelected(pickedPath: string): void {
    const target = this.folderBrowserTarget();
    if (target.kind === 'closed') return;
    this.libraryRoots.update((list) => applyPickedLibraryRootPath(list, target, pickedPath));
    this.storageError.set(null);
    this.folderBrowserTarget.set({ kind: 'closed' });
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
      await this.refreshMediaRoots();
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

  protected async refreshJellyfinLibrary(): Promise<void> {
    this.refreshingJellyfin.set(true);
    try {
      const payload = buildTestJellyfinPayload(this.jellyfinUrl(), this.jellyfinApiKeyInput());
      await this.api.post<{ ok: boolean }>('/api/jellyfin/refresh', payload);
      this.toast.success('Jellyfin library refresh triggered');
    } catch (err) {
      this.toast.error(
        err instanceof ApiError ? err.message : 'Failed to trigger Jellyfin library refresh',
      );
    } finally {
      this.refreshingJellyfin.set(false);
    }
  }

  protected onOpensubtitlesApiKeyInput(event: Event): void {
    const val = this.asInputValue(event);
    this.opensubtitlesApiKeyInput.set(val);
    if (val.trim().length > 0) {
      this.clearOpensubtitlesApiKey.set(false);
    }
    this.subtitlesError.set(null);
    this.opensubtitlesTestResult.set(null);
  }

  protected onClearOpensubtitlesApiKeyToggle(event: Event): void {
    const checked = (event.target as HTMLInputElement).checked;
    this.clearOpensubtitlesApiKey.set(checked);
    if (checked) {
      this.opensubtitlesApiKeyInput.set('');
    }
    this.subtitlesError.set(null);
    this.opensubtitlesTestResult.set(null);
  }

  protected onOpensubtitlesPasswordInput(event: Event): void {
    const val = this.asInputValue(event);
    this.opensubtitlesPasswordInput.set(val);
    if (val.trim().length > 0) {
      this.clearOpensubtitlesPassword.set(false);
    }
    this.subtitlesError.set(null);
    this.opensubtitlesTestResult.set(null);
  }

  protected onClearOpensubtitlesPasswordToggle(event: Event): void {
    const checked = (event.target as HTMLInputElement).checked;
    this.clearOpensubtitlesPassword.set(checked);
    if (checked) {
      this.opensubtitlesPasswordInput.set('');
    }
    this.subtitlesError.set(null);
    this.opensubtitlesTestResult.set(null);
  }

  protected toggleSubtitleLanguagePreset(code: string): void {
    this.subtitleLanguageError.set(null);
    this.subtitlesError.set(null);
    const current = this.subtitlePreferredLanguages();
    if (current.includes(code)) {
      this.subtitlePreferredLanguages.set(current.filter((item) => item !== code));
      return;
    }
    const merged = normalizeSubtitlePreferredLanguages([...current, code]);
    if (merged.length > MAX_SUBTITLE_PREFERRED_LANGUAGES) {
      this.subtitleLanguageError.set(
        `At most ${MAX_SUBTITLE_PREFERRED_LANGUAGES} preferred languages are allowed.`,
      );
      return;
    }
    this.subtitlePreferredLanguages.set(merged);
  }

  protected onSubtitleLanguageInput(event: Event): void {
    const val = this.asInputValue(event);
    this.subtitleLanguageError.set(null);
    this.subtitlesError.set(null);
    if (val.includes(',') || val.includes(';')) {
      const parts = val.split(/[,;]/);
      const trailing = parts.pop() ?? '';
      const parsed = parseSubtitleLanguagesInput(parts.join(','));
      if (parsed.valid.length > 0) {
        const merged = normalizeSubtitlePreferredLanguages([
          ...this.subtitlePreferredLanguages(),
          ...parsed.valid,
        ]);
        if (merged.length > MAX_SUBTITLE_PREFERRED_LANGUAGES) {
          this.subtitleLanguageError.set(
            `At most ${MAX_SUBTITLE_PREFERRED_LANGUAGES} preferred languages are allowed.`,
          );
        } else {
          this.subtitlePreferredLanguages.set(merged);
        }
      }
      if (parsed.invalid.length > 0) {
        this.subtitleLanguageError.set(`Invalid language code: "${parsed.invalid[0]}"`);
        this.subtitleLanguageInput.set(
          [...parsed.invalid, trailing].filter((item) => item.trim().length > 0).join(', '),
        );
        return;
      }
      this.subtitleLanguageInput.set(trailing);
      return;
    }
    this.subtitleLanguageInput.set(val);
  }

  protected onSubtitleLanguageKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter' || event.key === ',' || event.key === ';') {
      event.preventDefault();
      this.addSubtitleLanguagesFromInput();
    }
  }

  protected addSubtitleLanguagesFromInput(): boolean {
    this.subtitleLanguageError.set(null);
    const raw = this.subtitleLanguageInput().trim();
    if (raw.length === 0) return true;

    const parsed = parseSubtitleLanguagesInput(raw);
    if (parsed.invalid.length > 0) {
      this.subtitleLanguageError.set(`Invalid language code: "${parsed.invalid[0]}"`);
      return false;
    }
    if (parsed.valid.length > 0) {
      const merged = normalizeSubtitlePreferredLanguages([
        ...this.subtitlePreferredLanguages(),
        ...parsed.valid,
      ]);
      if (merged.length > MAX_SUBTITLE_PREFERRED_LANGUAGES) {
        this.subtitleLanguageError.set(
          `At most ${MAX_SUBTITLE_PREFERRED_LANGUAGES} preferred languages are allowed.`,
        );
        return false;
      }
      this.subtitlePreferredLanguages.set(merged);
    }
    this.subtitleLanguageInput.set('');
    return true;
  }

  protected removeSubtitleLanguage(lang: string): void {
    this.subtitlePreferredLanguages.update((list) => list.filter((item) => item !== lang));
    this.subtitleLanguageError.set(null);
    this.subtitlesError.set(null);
  }

  protected async saveSubtitlesSettings(): Promise<void> {
    this.subtitlesError.set(null);
    if (this.subtitleLanguageInput().trim().length > 0) {
      const ok = this.addSubtitleLanguagesFromInput();
      if (!ok) {
        this.subtitlesError.set(
          this.subtitleLanguageError() ?? 'Fix invalid subtitle language codes before saving.',
        );
        return;
      }
    }

    const draft: OpenSubtitlesDraft = {
      apiKeyInput: this.opensubtitlesApiKeyInput(),
      clearApiKey: this.clearOpensubtitlesApiKey(),
      username: this.opensubtitlesUsername(),
      passwordInput: this.opensubtitlesPasswordInput(),
      clearPassword: this.clearOpensubtitlesPassword(),
      preferredLanguages: this.subtitlePreferredLanguages(),
    };

    const validationError = validateOpenSubtitlesDraft(draft);
    if (validationError) {
      this.subtitlesError.set(validationError);
      return;
    }

    this.savingSubtitles.set(true);
    try {
      const payload = buildOpenSubtitlesUpdatePayload(draft);
      const res = await this.api.put<SettingsResponse>('/api/settings', payload);
      this.hydrateFromPublicSettings(res.settings);
      this.toast.success('OpenSubtitles settings saved');
    } catch (err) {
      const msg =
        err instanceof ApiError ? err.message : 'Failed to save OpenSubtitles settings.';
      this.subtitlesError.set(msg);
      this.toast.error(msg);
    } finally {
      this.savingSubtitles.set(false);
    }
  }

  protected async testOpensubtitles(): Promise<void> {
    this.testingOpensubtitles.set(true);
    this.opensubtitlesTestResult.set(null);
    try {
      const payload = buildTestOpenSubtitlesPayload({
        apiKeyInput: this.opensubtitlesApiKeyInput(),
        clearApiKey: this.clearOpensubtitlesApiKey(),
        username: this.opensubtitlesUsername(),
        passwordInput: this.opensubtitlesPasswordInput(),
        clearPassword: this.clearOpensubtitlesPassword(),
      });
      const res = await this.api.post<OpenSubtitlesTestResult>(
        '/api/settings/test-opensubtitles',
        payload,
      );
      this.opensubtitlesTestResult.set(res);
    } catch (err) {
      this.opensubtitlesTestResult.set({
        ok: false,
        error: err instanceof ApiError ? err.message : 'OpenSubtitles connection test failed.',
      });
    } finally {
      this.testingOpensubtitles.set(false);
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

  protected formatSplitBadge(value: number): string {
    return value === 1 ? '1 connection' : `${value} connections`;
  }

  protected onMaxConcurrentDownloadsInput(val: number): void {
    this.maxConcurrentDownloads.set(
      clampDownloaderConcurrency(val, this.maxConcurrentDownloads()),
    );
    this.downloaderError.set(null);
  }

  protected onDownloadSplitInput(val: number): void {
    this.downloadSplit.set(clampDownloaderConcurrency(val, this.downloadSplit()));
    this.downloaderError.set(null);
  }

  protected onConcurrencyNumberInput(event: Event, field: 'concurrent' | 'split'): void {
    const raw = (event.target as HTMLInputElement).value.trim();
    if (raw.length === 0) {
      this.downloaderError.set(null);
      return;
    }
    const current =
      field === 'concurrent' ? this.maxConcurrentDownloads() : this.downloadSplit();
    const clamped = clampDownloaderConcurrency(raw, current);
    if (field === 'concurrent') {
      this.maxConcurrentDownloads.set(clamped);
    } else {
      this.downloadSplit.set(clamped);
    }
    this.downloaderError.set(null);
  }

  protected syncConcurrencyInputValue(event: Event, value: number): void {
    (event.target as HTMLInputElement).value = String(value);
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

  protected selectEmailProvider(provider: EmailProviderId): void {
    this.emailProvider.set(provider);
    this.notificationsError.set(null);
    this.testEmailValidationError.set(null);
    this.testEmailResult.set(null);
  }

  protected onResendApiKeyInput(event: Event): void {
    const val = this.asInputValue(event);
    this.resendApiKeyInput.set(val);
    if (val.trim().length > 0) {
      this.clearResendApiKey.set(false);
    }
    this.notificationsError.set(null);
    this.testEmailResult.set(null);
  }

  protected onClearResendApiKeyToggle(event: Event): void {
    const checked = (event.target as HTMLInputElement).checked;
    this.clearResendApiKey.set(checked);
    if (checked) {
      this.resendApiKeyInput.set('');
    }
    this.notificationsError.set(null);
    this.testEmailResult.set(null);
  }

  protected onSmtpPassInput(event: Event): void {
    const val = this.asInputValue(event);
    this.smtpPassInput.set(val);
    if (val.trim().length > 0) {
      this.clearSmtpPassword.set(false);
    }
    this.notificationsError.set(null);
    this.testEmailResult.set(null);
  }

  protected onClearSmtpPasswordToggle(event: Event): void {
    const checked = (event.target as HTMLInputElement).checked;
    this.clearSmtpPassword.set(checked);
    if (checked) {
      this.smtpPassInput.set('');
    }
    this.notificationsError.set(null);
    this.testEmailResult.set(null);
  }

  protected async loadAdminEmailTargets(): Promise<void> {
    this.loadingAdminTargets.set(true);
    try {
      const res = await this.api.get<NotificationTargetsListResponse>(
        '/api/me/notification-targets',
        { channel: 'email' },
      );
      this.myAdminEmailTargets.set(res.targets);
    } catch (err) {
      this.toast.error(
        err instanceof ApiError ? err.message : 'Failed to refresh your saved email targets.',
      );
    } finally {
      this.loadingAdminTargets.set(false);
    }
  }

  protected async toggleMyAdminTargetAlert(
    target: NotificationTargetDTO,
    receiveAdminAlerts: boolean,
  ): Promise<void> {
    this.updatingTargetId.set(target.id);
    try {
      const res = await this.api.patch<NotificationTargetResponse>(
        `/api/me/notification-targets/${target.id}`,
        { receiveAdminAlerts },
      );
      this.myAdminEmailTargets.update((list) =>
        list.map((item) => (item.id === res.target.id ? res.target : item)),
      );
      this.toast.success(
        receiveAdminAlerts
          ? `Enabled admin alerts for ${res.target.target}`
          : `Disabled admin alerts for ${res.target.target}`,
      );
    } catch (err) {
      this.toast.error(
        err instanceof ApiError ? err.message : 'Failed to update admin alert preference.',
      );
    } finally {
      this.updatingTargetId.set(null);
    }
  }

  protected onStaticRecipientInput(event: Event): void {
    const val = this.asInputValue(event);
    this.staticRecipientError.set(null);
    this.notificationsError.set(null);
    if (val.includes(',') || val.includes(';')) {
      const parts = val.split(/[,;]/);
      const trailing = parts.pop() ?? '';
      const parsed = parseAdminEmailRecipientsInput(parts.join(','));
      if (parsed.valid.length > 0) {
        const merged = normalizeAdminEmailRecipients([
          ...this.adminEmailRecipients(),
          ...parsed.valid,
        ]);
        if (merged.length > MAX_ADMIN_EMAIL_RECIPIENTS) {
          this.staticRecipientError.set(
            `At most ${MAX_ADMIN_EMAIL_RECIPIENTS} static fallback recipients are allowed.`,
          );
        } else {
          this.adminEmailRecipients.set(merged);
        }
      }
      if (parsed.invalid.length > 0) {
        this.staticRecipientError.set(`Invalid email address: "${parsed.invalid[0]}"`);
        this.staticRecipientInput.set(
          [...parsed.invalid, trailing].filter((item) => item.trim().length > 0).join(', '),
        );
        return;
      }
      this.staticRecipientInput.set(trailing);
      return;
    }
    this.staticRecipientInput.set(val);
  }

  protected onStaticRecipientKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter' || event.key === ',' || event.key === ';') {
      event.preventDefault();
      this.addStaticRecipientsFromInput();
    }
  }

  protected addStaticRecipientsFromInput(): boolean {
    this.staticRecipientError.set(null);
    const raw = this.staticRecipientInput().trim();
    if (raw.length === 0) return true;

    const parsed = parseAdminEmailRecipientsInput(raw);
    if (parsed.invalid.length > 0) {
      this.staticRecipientError.set(`Invalid email address: "${parsed.invalid[0]}"`);
      return false;
    }
    if (parsed.valid.length > 0) {
      const merged = normalizeAdminEmailRecipients([
        ...this.adminEmailRecipients(),
        ...parsed.valid,
      ]);
      if (merged.length > MAX_ADMIN_EMAIL_RECIPIENTS) {
        this.staticRecipientError.set(
          `At most ${MAX_ADMIN_EMAIL_RECIPIENTS} static fallback recipients are allowed.`,
        );
        return false;
      }
      this.adminEmailRecipients.set(merged);
    }
    this.staticRecipientInput.set('');
    return true;
  }

  protected removeStaticRecipient(email: string): void {
    this.adminEmailRecipients.update((list) => list.filter((item) => item !== email));
    this.staticRecipientError.set(null);
    this.notificationsError.set(null);
  }

  protected async sendTestEmail(): Promise<void> {
    this.testEmailValidationError.set(null);
    this.testEmailResult.set(null);

    const draft: TestEmailDraft = {
      to: this.testEmailTo(),
      emailProvider: this.emailProvider(),
      emailFromAddress: this.emailFromAddress(),
      emailFromName: this.emailFromName(),
      resendApiKeyInput: this.resendApiKeyInput(),
      clearResendApiKey: this.clearResendApiKey(),
      smtpHost: this.smtpHost(),
      smtpPort: this.parseStrictInt(this.smtpPortInput()),
      smtpSecure: this.smtpSecure(),
      smtpUser: this.smtpUser(),
      smtpPassInput: this.smtpPassInput(),
      clearSmtpPassword: this.clearSmtpPassword(),
    };

    const validationError = validateTestEmailDraft(draft);
    if (validationError) {
      this.testEmailValidationError.set(validationError);
      return;
    }

    this.testingEmail.set(true);
    try {
      const payload = buildTestEmailPayload(draft);
      const res = await this.api.post<EmailTestResult>('/api/settings/test-email', payload);
      this.testEmailResult.set(res);
    } catch (err) {
      this.testEmailResult.set({
        ok: false,
        provider: this.emailProvider(),
        error: err instanceof ApiError ? err.message : 'Test email request failed.',
      });
    } finally {
      this.testingEmail.set(false);
    }
  }

  protected async saveNotificationsSettings(): Promise<void> {
    this.notificationsError.set(null);

    if (this.staticRecipientInput().trim().length > 0) {
      const addedOk = this.addStaticRecipientsFromInput();
      if (!addedOk) {
        this.notificationsError.set(
          this.staticRecipientError() ?? 'Fix invalid static fallback email recipients before saving.',
        );
        return;
      }
    }

    const draft: NotificationsSettingsDraft = {
      emailEnabled: this.emailEnabled(),
      emailProvider: this.emailProvider(),
      emailFromAddress: this.emailFromAddress(),
      emailFromName: this.emailFromName(),
      resendApiKeyInput: this.resendApiKeyInput(),
      clearResendApiKey: this.clearResendApiKey(),
      smtpHost: this.smtpHost(),
      smtpPort: this.parseStrictInt(this.smtpPortInput()),
      smtpSecure: this.smtpSecure(),
      smtpUser: this.smtpUser(),
      smtpPassInput: this.smtpPassInput(),
      clearSmtpPassword: this.clearSmtpPassword(),
      adminEmailRecipients: this.adminEmailRecipients(),
      adminDigest: {
        mode: this.adminDigestMode(),
        debounceMinutes: this.parseStrictInt(this.adminDebounceMinutesInput()),
        maxWaitMinutes: this.parseStrictInt(this.adminMaxWaitMinutesInput()),
        intervalHours: this.parseStrictInt(this.adminIntervalHoursInput()),
        dailyTime: this.adminDailyTime(),
      },
      userDigest: {
        mode: this.userDigestMode(),
        debounceMinutes: this.parseStrictInt(this.userDebounceMinutesInput()),
        maxWaitMinutes: this.parseStrictInt(this.userMaxWaitMinutesInput()),
        intervalHours: this.parseStrictInt(this.userIntervalHoursInput()),
        dailyTime: this.userDailyTime(),
      },
      suppressEmailIfReadInApp: this.suppressEmailIfReadInApp(),
      notifyAdminOnDownloadFailed: this.notifyAdminOnDownloadFailed(),
    };

    const validationError = validateNotificationsSettingsDraft(draft);
    if (validationError) {
      this.notificationsError.set(validationError);
      return;
    }

    this.savingNotifications.set(true);
    try {
      const payload = buildNotificationsSettingsUpdatePayload(draft);
      const res = await this.api.put<SettingsResponse>('/api/settings', payload);
      this.hydrateFromPublicSettings(res.settings);
      this.downloadsStore.applyEmailConfigEnabled(res.settings.emailEnabled ?? false);
      this.toast.success('Notification and email settings saved');
    } catch (err) {
      const msg =
        err instanceof ApiError
          ? err.message
          : 'Failed to save notification and email settings.';
      this.notificationsError.set(msg);
      this.toast.error(msg);
    } finally {
      this.savingNotifications.set(false);
    }
  }

  private parseStrictInt(raw: string): number {
    const trimmed = raw.trim();
    if (!/^-?\d+$/.test(trimmed)) return Number.NaN;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) ? parsed : Number.NaN;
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

  private applyMediaRootsResponse(res: MediaRootsResponse): void {
    this.detectedRoots.set(res.roots);
    const allowed = res.browseFilesystemAllowed === true;
    this.browseFilesystemAllowed.set(allowed);
    this.mediaRootsMode.set(res.mode ?? (allowed ? 'dynamic' : 'explicit'));
  }

  private async refreshMediaRoots(): Promise<void> {
    try {
      const rootsRes = await this.api.get<MediaRootsResponse>('/api/files/roots');
      this.applyMediaRootsResponse(rootsRes);
    } catch {
      // Non-fatal: keep existing roots state if refresh fails after a successful save
    }
  }

  private hydrateFromPublicSettings(s: PublicSettings): void {
    this.settings.set(s);
    // Write-only inputs are always reset to blank after loading or saving
    this.manifestUrlInput.set('');
    this.clearManifestUrl.set(false);
    this.cachedOnlyDefault.set(s.cachedOnlyDefault);

    this.openlistEnabled.set(s.openlistEnabled ?? false);
    this.openlistUrl.set(s.openlistUrl ?? '');
    this.openlistTokenInput.set('');
    this.clearOpenlistToken.set(false);
    this.openlistDownloadMode.set(s.openlistDownloadMode === 'direct' ? 'direct' : 'proxy');
    this.openlistError.set(null);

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

    this.opensubtitlesApiKeyInput.set('');
    this.clearOpensubtitlesApiKey.set(false);
    this.opensubtitlesUsername.set(s.opensubtitlesUsername ?? '');
    this.opensubtitlesPasswordInput.set('');
    this.clearOpensubtitlesPassword.set(false);
    this.subtitlePreferredLanguages.set(
      Array.isArray(s.subtitlePreferredLanguages)
        ? normalizeSubtitlePreferredLanguages(s.subtitlePreferredLanguages)
        : [...DEFAULT_SUBTITLE_PREFERRED_LANGUAGES],
    );
    this.subtitleLanguageInput.set('');
    this.subtitleLanguageError.set(null);
    this.subtitlesError.set(null);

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

    this.emailEnabled.set(s.emailEnabled ?? false);
    this.emailProvider.set(s.emailProvider === 'smtp' ? 'smtp' : 'resend');
    this.emailFromAddress.set(s.emailFromAddress ?? '');
    this.emailFromName.set(s.emailFromName || 'bro-watch');
    this.resendApiKeyInput.set('');
    this.clearResendApiKey.set(false);
    this.smtpHost.set(s.smtpHost ?? '');
    this.smtpPortInput.set(String(s.smtpPort ?? 587));
    this.smtpSecure.set(s.smtpSecure ?? false);
    this.smtpUser.set(s.smtpUser ?? '');
    this.smtpPassInput.set('');
    this.clearSmtpPassword.set(false);
    this.adminEmailRecipients.set(normalizeAdminEmailRecipients(s.adminEmailRecipients ?? []));
    this.staticRecipientInput.set('');
    this.staticRecipientError.set(null);

    const adminDigest = s.adminDigest ?? DEFAULT_ADMIN_DIGEST;
    this.adminDigestMode.set(adminDigest.mode);
    this.adminDebounceMinutesInput.set(String(adminDigest.debounceMinutes));
    this.adminMaxWaitMinutesInput.set(String(adminDigest.maxWaitMinutes));
    this.adminIntervalHoursInput.set(String(adminDigest.intervalHours));
    this.adminDailyTime.set(adminDigest.dailyTime);

    const userDigest = s.userDigest ?? DEFAULT_USER_DIGEST;
    this.userDigestMode.set(userDigest.mode);
    this.userDebounceMinutesInput.set(String(userDigest.debounceMinutes));
    this.userMaxWaitMinutesInput.set(String(userDigest.maxWaitMinutes));
    this.userIntervalHoursInput.set(String(userDigest.intervalHours));
    this.userDailyTime.set(userDigest.dailyTime);

    this.suppressEmailIfReadInApp.set(s.suppressEmailIfReadInApp ?? true);
    this.notifyAdminOnDownloadFailed.set(s.notifyAdminOnDownloadFailed ?? false);
    this.notificationsError.set(null);
  }
}
