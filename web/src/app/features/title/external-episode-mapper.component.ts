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
  lucideAlertTriangle,
  lucideArrowLeft,
  lucideCheck,
  lucideDownload,
  lucideFile,
  lucideFilm,
  lucideFolder,
  lucideRefreshCw,
  lucideSubtitles,
  lucideTrash2,
} from '@ng-icons/lucide';
import { HlmAlert, HlmAlertDescription, HlmAlertTitle } from '@spartan-ng/helm/alert';
import { HlmBadge } from '@spartan-ng/helm/badge';
import { HlmButton } from '@spartan-ng/helm/button';
import { HlmInput } from '@spartan-ng/helm/input';
import { HlmSwitch } from '@spartan-ng/helm/switch';
import { ApiError, ApiService } from '../../core/api.service';
import type {
  CollisionPolicy,
  EpisodeMapResponse,
  EpisodeMapperAction,
  EpisodeMapperRole,
  LibraryRootSetting,
  PreviewPathPayload,
  PreviewPathResponse,
} from '../../core/models';
import { formatBytes, formatEpisodeCode } from '../requests/requests.utils';
import {
  DIRECT_URL_VIDEO_EXTENSION_CHOICES,
  EXTERNAL_SUBTITLE_LANGUAGE_CHOICES,
  MAX_MAP_EPISODES_FILES,
  type EditableExternalMapperRow,
  type ExternalMapperContextInfo,
  type ExternalMapperSubmissionPlan,
  type ExternalSourceCandidate,
  applyMapperRowRoleChange,
  buildEpisodeMapRequest,
  chunkArray,
  isAllowedSubtitleExtension,
  isAllowedVideoExtension,
  mergeMappedEpisodeRows,
  normalizeExtensionWithDot,
  partitionExternalMapperSubmission,
  resolveSubtitlePairingStatus,
} from './external-fulfillment.utils';

const SUBTITLE_EXTENSION_CHOICES: readonly string[] = ['.srt', '.ass', '.ssa', '.vtt', '.sub'];

@Component({
  selector: 'app-external-episode-mapper',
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
      lucideAlertCircle,
      lucideAlertTriangle,
      lucideArrowLeft,
      lucideCheck,
      lucideDownload,
      lucideFile,
      lucideFilm,
      lucideFolder,
      lucideRefreshCw,
      lucideSubtitles,
      lucideTrash2,
    }),
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="space-y-4">
      <!-- Top Controls Bar -->
      <div class="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-muted/30 px-3.5 py-2.5">
        <div class="flex flex-wrap items-center gap-2">
          <button
            hlmBtn
            type="button"
            variant="outline"
            size="sm"
            class="h-8"
            [disabled]="submitting()"
            (click)="back.emit()"
          >
            <ng-icon name="lucideArrowLeft" size="13" />
            Change Files
          </button>

          <div class="flex flex-wrap items-center gap-1.5 text-xs">
            <span hlmBadge variant="default" class="font-mono text-[10px]">
              {{ submissionPlan().counts.keptVideos }} VIDEO
            </span>
            @if (submissionPlan().counts.pairedSubtitles > 0) {
              <span
                hlmBadge
                variant="secondary"
                class="bg-cyan-500/15 font-mono text-[10px] text-cyan-600 dark:text-cyan-400"
              >
                {{ submissionPlan().counts.pairedSubtitles }} PAIRED SUB
              </span>
            }
            @if (submissionPlan().counts.standaloneSubtitles > 0) {
              <span
                hlmBadge
                variant="secondary"
                class="bg-emerald-500/15 font-mono text-[10px] text-emerald-600 dark:text-emerald-400"
              >
                {{ submissionPlan().counts.standaloneSubtitles }} STANDALONE SUB
              </span>
            }
            @if (submissionPlan().counts.keptUncategorized > 0) {
              <span hlmBadge variant="secondary" class="font-mono text-[10px]">
                {{ submissionPlan().counts.keptUncategorized }} EXTRA
              </span>
            }
            @if (submissionPlan().counts.removed > 0) {
              <span hlmBadge variant="outline" class="font-mono text-[10px]">
                {{ submissionPlan().counts.removed }} REMOVED
              </span>
            }
          </div>
        </div>

        @if (context().mediaType === 'series') {
          <div class="flex flex-wrap items-center gap-2 text-xs">
            <label class="flex items-center gap-1.5 text-muted-foreground">
              Season
              <input
                hlmInput
                type="number"
                min="0"
                max="9999"
                class="h-7 w-16 px-2 font-mono text-xs"
                [value]="seasonHint()"
                (input)="onSeasonHintInput($any($event.target).value)"
                (keydown.enter)="runServerMapping()"
              />
            </label>
            <label
              class="flex items-center gap-1.5 text-muted-foreground"
              title="Subtract this offset from parsed episode numbers (e.g. 12 maps EP13 to E01)"
            >
              Offset
              <input
                hlmInput
                type="number"
                min="-9999"
                max="9999"
                class="h-7 w-16 px-2 font-mono text-xs"
                [value]="episodeOffset()"
                (input)="onEpisodeOffsetInput($any($event.target).value)"
                (keydown.enter)="runServerMapping()"
              />
            </label>
            <button
              hlmBtn
              type="button"
              variant="outline"
              size="sm"
              class="h-7 px-2.5 text-xs"
              [disabled]="mapping()"
              (click)="runServerMapping()"
            >
              <ng-icon name="lucideRefreshCw" size="12" [class.animate-spin]="mapping()" />
              Re-map
            </button>
          </div>
        }
      </div>

      @if (mapError()) {
        <div hlmAlert variant="destructive">
          <ng-icon name="lucideAlertCircle" size="15" />
          <div hlmAlertDescription class="text-xs">{{ mapError() }}</div>
        </div>
      }

      @if (mapping()) {
        <div class="flex items-center justify-center gap-2 rounded-xl border border-border bg-muted/20 py-10 text-xs text-muted-foreground">
          <ng-icon name="lucideRefreshCw" size="15" class="animate-spin" />
          Analyzing filenames, episode targets, and Jellyfin library availability...
        </div>
      } @else {
        <!-- Mapped Files List -->
        <div class="max-h-80 divide-y divide-border overflow-y-auto rounded-xl border border-border">
          @for (row of rows(); track row.id) {
            @let subMode = subtitlePairing().get(row.id);
            <div
              class="space-y-2 px-3.5 py-3 transition-colors"
              [class.opacity-60]="row.action === 'remove'"
            >
              <div class="flex flex-wrap items-start justify-between gap-2.5">
                <div class="min-w-[180px] flex-1 space-y-1">
                  <div class="flex flex-wrap items-center gap-1.5">
                    <ng-icon
                      [name]="
                        row.role === 'video'
                          ? 'lucideFilm'
                          : row.role === 'subtitle'
                            ? 'lucideSubtitles'
                            : 'lucideFile'
                      "
                      size="13"
                      class="shrink-0 text-muted-foreground"
                    />
                    <span class="break-all font-mono text-xs font-medium text-foreground">
                      {{ row.filename }}
                    </span>
                    @if (row.sizeBytes !== null) {
                      <span hlmBadge variant="outline" class="font-mono text-[10px]">
                        {{ formatSize(row.sizeBytes) }}
                      </span>
                    }
                    @if (row.inLibrary) {
                      <span
                        hlmBadge
                        variant="secondary"
                        class="bg-emerald-500/15 font-mono text-[10px] text-emerald-600 dark:text-emerald-400"
                      >
                        IN LIBRARY
                      </span>
                    }
                    @if (row.alreadyDownloaded) {
                      <span
                        hlmBadge
                        variant="secondary"
                        class="bg-amber-500/15 font-mono text-[10px] text-amber-600 dark:text-amber-400"
                      >
                        ALREADY DOWNLOADED
                      </span>
                    }
                    @if (row.role === 'subtitle' && row.action === 'download' && subMode) {
                      <span
                        hlmBadge
                        variant="secondary"
                        class="font-mono text-[10px]"
                        [class.bg-cyan-500/15]="subMode === 'paired'"
                        [class.text-cyan-600]="subMode === 'paired'"
                        [class.dark:text-cyan-400]="subMode === 'paired'"
                        [class.bg-emerald-500/15]="subMode === 'standalone'"
                        [class.text-emerald-600]="subMode === 'standalone'"
                        [class.dark:text-emerald-400]="subMode === 'standalone'"
                      >
                        {{ subMode === 'paired' ? 'PAIRED WITH VIDEO' : 'STANDALONE INSTALL' }}
                      </span>
                    }
                    @if (row.role !== 'uncategorized' && row.confidence !== 'none') {
                      <span hlmBadge variant="outline" class="font-mono text-[10px]">
                        {{ row.confidence.toUpperCase() }}
                      </span>
                    }
                  </div>
                </div>

                <!-- Role & Action Controls -->
                <div class="flex flex-wrap items-center gap-1.5">
                  <select
                    aria-label="File role"
                    class="h-7 rounded-md border border-input bg-background px-2 text-xs text-foreground"
                    [value]="row.role"
                    (change)="changeRowRole(row.id, $any($event.target).value)"
                  >
                    <option value="video">Video</option>
                    <option value="subtitle">Subtitle</option>
                    <option value="uncategorized">Uncategorized</option>
                  </select>

                  @if (row.role === 'uncategorized') {
                    <div class="flex rounded-md border border-input bg-background p-0.5">
                      <button
                        type="button"
                        class="rounded px-2 py-0.5 text-[11px] font-medium transition-colors"
                        [class]="
                          row.action === 'download'
                            ? 'bg-primary text-primary-foreground'
                            : 'text-muted-foreground hover:text-foreground'
                        "
                        (click)="setRowAction(row.id, 'download')"
                      >
                        Download to directory
                      </button>
                      <button
                        type="button"
                        class="rounded px-2 py-0.5 text-[11px] font-medium transition-colors"
                        [class]="
                          row.action === 'remove'
                            ? 'bg-destructive text-destructive-foreground'
                            : 'text-muted-foreground hover:text-foreground'
                        "
                        (click)="setRowAction(row.id, 'remove')"
                      >
                        Remove
                      </button>
                    </div>
                  } @else {
                    <button
                      hlmBtn
                      type="button"
                      size="sm"
                      class="h-7 px-2 text-[11px]"
                      [variant]="row.action === 'download' ? 'secondary' : 'outline'"
                      (click)="setRowAction(row.id, row.action === 'download' ? 'remove' : 'download')"
                    >
                      @if (row.action === 'download') {
                        <ng-icon name="lucideCheck" size="11" />
                        Keep
                      } @else {
                        <ng-icon name="lucideTrash2" size="11" />
                        Skipped
                      }
                    </button>
                  }
                </div>
              </div>

              <!-- Role-Specific Target Controls -->
              @if (row.action === 'download') {
                @if (row.role === 'video' || row.role === 'subtitle') {
                  <div class="flex flex-wrap items-center gap-2 text-xs">
                    @if (context().mediaType === 'series') {
                      @if (episodeChoices().length > 0) {
                        <select
                          aria-label="Target episode preset"
                          class="h-7 max-w-[220px] rounded-md border border-input bg-background px-2 font-mono text-[11px] text-foreground"
                          [value]="episodeSelectKey(row)"
                          (change)="applyEpisodePreset(row.id, $any($event.target).value)"
                        >
                          <option value="">Custom S/E...</option>
                          @for (opt of episodeChoices(); track opt.key) {
                            <option [value]="opt.key">{{ opt.label }}</option>
                          }
                        </select>
                      }
                      <label class="flex items-center gap-1 text-[11px] text-muted-foreground">
                        S
                        <input
                          hlmInput
                          type="number"
                          min="0"
                          max="9999"
                          aria-label="Season number"
                          class="h-7 w-14 px-1.5 font-mono text-xs"
                          [value]="row.season ?? ''"
                          (input)="updateRowSeason(row.id, $any($event.target).value)"
                        />
                      </label>
                      <label class="flex items-center gap-1 text-[11px] text-muted-foreground">
                        E
                        <input
                          hlmInput
                          type="number"
                          min="0"
                          max="9999"
                          aria-label="Episode number"
                          class="h-7 w-16 px-1.5 font-mono text-xs"
                          [value]="row.episode ?? ''"
                          (input)="updateRowEpisode(row.id, $any($event.target).value)"
                        />
                      </label>
                    } @else {
                      <span class="font-mono text-[11px] text-muted-foreground">
                        Target: Movie ({{ context().title }})
                      </span>
                    }

                    @if (row.role === 'video' && needsVideoExt(row)) {
                      <label class="flex items-center gap-1.5 text-[11px] text-amber-600 dark:text-amber-400">
                        Container:
                        <select
                          aria-label="Video container extension"
                          class="h-7 rounded-md border border-amber-500/60 bg-background px-2 font-mono text-[11px] text-foreground"
                          [value]="row.extension ?? ''"
                          (change)="updateRowExtension(row.id, $any($event.target).value)"
                        >
                          <option value="">Select ext...</option>
                          @for (ext of videoExtensionChoices; track ext) {
                            <option [value]="ext">{{ ext }}</option>
                          }
                        </select>
                      </label>
                    }

                    @if (row.role === 'subtitle') {
                      <label class="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                        Language:
                        <select
                          aria-label="Subtitle language"
                          class="h-7 rounded-md border border-input bg-background px-2 font-mono text-[11px] text-foreground"
                          [value]="row.subtitleLanguage ?? ''"
                          (change)="updateRowLanguage(row.id, $any($event.target).value)"
                        >
                          @for (lang of languageOptionsForRow(row); track lang) {
                            <option [value]="lang">{{ lang }}</option>
                          }
                        </select>
                      </label>
                      @if (needsSubtitleExt(row)) {
                        <label class="flex items-center gap-1.5 text-[11px] text-amber-600 dark:text-amber-400">
                          Format:
                          <select
                            aria-label="Subtitle extension"
                            class="h-7 rounded-md border border-amber-500/60 bg-background px-2 font-mono text-[11px] text-foreground"
                            [value]="row.extension ?? ''"
                            (change)="updateRowExtension(row.id, $any($event.target).value)"
                          >
                            <option value="">Select ext...</option>
                            @for (ext of subtitleExtensionChoices; track ext) {
                              <option [value]="ext">{{ ext }}</option>
                            }
                          </select>
                        </label>
                      }
                    }
                  </div>
                } @else {
                  <div class="text-[11px] text-muted-foreground">
                    Will download raw file with its original filename into the destination show/title directory (unrestricted file type).
                  </div>
                }
              } @else if (row.role === 'uncategorized') {
                <div class="text-[11px] text-muted-foreground">
                  Removed from batch — remote source files are never modified or deleted.
                </div>
              }
            </div>
          }
        </div>
      }

      <!-- Destination, Naming & Live Path Preview (V10) -->
      <div class="space-y-3 border-t border-border pt-3.5">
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
          </div>
          <div class="flex flex-wrap items-center gap-3">
            @if (context().mediaType === 'series') {
              <label class="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                <hlm-switch
                  [checked]="smartNaming()"
                  (checkedChange)="smartNamingChange.emit($event)"
                />
                Match existing
              </label>
            }
            <label class="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
              <hlm-switch
                [checked]="useJellyfinNaming()"
                (checkedChange)="useJellyfinNamingChange.emit($event)"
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
              (click)="destinationDirChange.emit(root.containerPath)"
            >
              {{ root.label }} ({{ root.containerPath }})
            </button>
          }
          <button
            hlmBtn
            type="button"
            variant="secondary"
            size="sm"
            (click)="openFolderBrowser.emit()"
          >
            <ng-icon name="lucideFolder" size="14" />
            Browse Folder
          </button>
        </div>

        @if (destinationDir()) {
          <div class="space-y-1.5">
            @if (previewLoading()) {
              <div class="rounded-lg border border-border bg-muted/45 px-3 py-2 font-mono text-xs text-muted-foreground">
                Calculating destination path...
              </div>
            } @else {
              @if (videoPathPreview(); as vPrev) {
                <div class="break-all rounded-lg border border-border bg-muted/45 px-3 py-2 font-mono text-xs text-foreground">
                  <span class="accent-text">Video →</span> {{ vPrev.resolvedPath }}
                </div>
              }
              @if (extraPathPreview(); as ePrev) {
                <div class="break-all rounded-lg border border-border bg-muted/45 px-3 py-2 font-mono text-xs text-foreground">
                  <span class="accent-text">Extra →</span> {{ ePrev.resolvedPath }}
                </div>
              }
              @if (!videoPathPreview() && !extraPathPreview()) {
                <div class="break-all rounded-lg border border-border bg-muted/45 px-3 py-2 font-mono text-xs text-foreground">
                  <span class="accent-text">→</span> {{ destinationDir() }}
                </div>
              }
            }
            @if (collisionPolicy() !== 'error') {
              <div class="flex items-center justify-between text-[11px] text-muted-foreground">
                <span>
                  Collision policy: <strong class="font-mono text-foreground">{{ collisionPolicy().toUpperCase() }}</strong>
                </span>
                <button
                  type="button"
                  class="underline hover:text-foreground"
                  (click)="collisionPolicyChange.emit('error')"
                >
                  Reset to No-Clobber
                </button>
              </div>
            }
          </div>
        } @else {
          <div hlmAlert class="border-amber-500/40 bg-amber-500/10">
            <ng-icon name="lucideAlertTriangle" size="15" class="text-amber-500" />
            <div hlmAlertDescription class="text-xs">
              Select a Library Root preset or click <strong>Browse Folder</strong> to choose a destination directory.
            </div>
          </div>
        }

        @if ((videoPathPreview()?.collision || extraPathPreview()?.collision) && collisionPolicy() === 'error') {
          <div hlmAlert variant="destructive">
            <ng-icon name="lucideAlertTriangle" size="15" />
            <h4 hlmAlertTitle>Destination file already exists</h4>
            <div hlmAlertDescription class="space-y-2 text-xs">
              <p>No-clobber protection detected an existing file at this path. Choose how to proceed:</p>
              <div class="flex flex-wrap gap-1.5">
                <button hlmBtn type="button" size="sm" variant="outline" (click)="collisionPolicyChange.emit('suffix')">
                  Keep Both (Suffix)
                </button>
                <button hlmBtn type="button" size="sm" variant="destructive" (click)="collisionPolicyChange.emit('overwrite')">
                  Overwrite Existing
                </button>
                <button hlmBtn type="button" size="sm" variant="outline" (click)="openFolderBrowser.emit()">
                  Pick Another Folder
                </button>
              </div>
            </div>
          </div>
        }
      </div>

      <!-- Validation / Submit Errors -->
      @if (submissionPlan().errors.length > 0 || submitError()) {
        <div hlmAlert variant="destructive">
          <ng-icon name="lucideAlertCircle" size="15" />
          <div hlmAlertDescription class="space-y-1 text-xs">
            @for (err of submissionPlan().errors; track err) {
              <div>{{ err }}</div>
            }
            @if (submitError()) {
              <div>{{ submitError() }}</div>
            }
          </div>
        </div>
      }

      <!-- Submit Row -->
      <div class="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
        <span class="text-xs text-muted-foreground">
          @let c = submissionPlan().counts;
          {{ c.keptVideos }} video{{ c.keptVideos === 1 ? '' : 's' }}
          @if (c.pairedSubtitles > 0) { · {{ c.pairedSubtitles }} paired sub{{ c.pairedSubtitles === 1 ? '' : 's' }} }
          @if (c.standaloneSubtitles > 0) { · {{ c.standaloneSubtitles }} standalone sub{{ c.standaloneSubtitles === 1 ? '' : 's' }} }
          @if (c.keptUncategorized > 0) { · {{ c.keptUncategorized }} extra{{ c.keptUncategorized === 1 ? '' : 's' }} }
        </span>
        <button
          hlmBtn
          type="button"
          [disabled]="!canSubmit()"
          (click)="emitSubmit()"
        >
          <ng-icon name="lucideDownload" size="14" />
          {{ submitting() ? 'Submitting...' : submitButtonLabel() }}
        </button>
      </div>
    </div>
  `,
})
export class ExternalEpisodeMapperComponent {
  private readonly api = inject(ApiService);

  readonly context = input.required<ExternalMapperContextInfo>();
  readonly candidates = input.required<readonly ExternalSourceCandidate[]>();
  readonly destinationDir = input<string>('');
  readonly rememberedDestinationDir = input<string | null>(null);
  readonly useJellyfinNaming = input<boolean>(true);
  readonly smartNaming = input<boolean>(true);
  readonly collisionPolicy = input<CollisionPolicy>('error');
  readonly rootPresets = input<readonly LibraryRootSetting[]>([]);
  readonly preferredSubtitleLanguages = input<readonly string[]>([]);
  readonly submitting = input<boolean>(false);
  readonly submitError = input<string | null>(null);

  readonly back = output<void>();
  readonly destinationDirChange = output<string>();
  readonly useJellyfinNamingChange = output<boolean>();
  readonly smartNamingChange = output<boolean>();
  readonly collisionPolicyChange = output<CollisionPolicy>();
  readonly openFolderBrowser = output<void>();
  readonly submitPlan = output<ExternalMapperSubmissionPlan>();

  protected readonly videoExtensionChoices = DIRECT_URL_VIDEO_EXTENSION_CHOICES;
  protected readonly subtitleExtensionChoices = SUBTITLE_EXTENSION_CHOICES;

  protected readonly rows = signal<EditableExternalMapperRow[]>([]);
  protected readonly mapping = signal<boolean>(false);
  protected readonly mapError = signal<string | null>(null);
  protected readonly seasonHint = signal<number>(1);
  protected readonly episodeOffset = signal<number>(0);

  protected readonly videoPathPreview = signal<PreviewPathResponse | null>(null);
  protected readonly extraPathPreview = signal<PreviewPathResponse | null>(null);
  protected readonly previewLoading = signal<boolean>(false);

  private mapSeq = 0;
  private previewSeq = 0;
  private lastCandidatesKey = '';

  protected readonly subtitlePairing = computed(() =>
    resolveSubtitlePairingStatus(this.rows(), this.context().mediaType),
  );

  protected readonly submissionPlan = computed<ExternalMapperSubmissionPlan>(() =>
    partitionExternalMapperSubmission(this.rows(), this.context(), {
      destinationDir: this.destinationDir(),
      useJellyfinNaming: this.useJellyfinNaming(),
      smartNaming: this.context().mediaType === 'series' ? this.smartNaming() : undefined,
      collisionPolicy: this.collisionPolicy(),
    }),
  );

  protected readonly episodeChoices = computed(() => {
    const ctx = this.context();
    if (ctx.mediaType !== 'series') return [] as Array<{ key: string; label: string }>;
    const map = new Map<string, string>();
    for (const ep of ctx.episodes) {
      if (ep.season >= 0 && ep.episode >= 0) {
        const key = `${ep.season}:${ep.episode}`;
        const code = formatEpisodeCode(ep.season, ep.episode);
        const title = ep.episodeTitle ? ` — ${ep.episodeTitle}` : '';
        map.set(key, `${code}${title}`);
      }
    }
    for (const row of this.rows()) {
      if (row.season !== null && row.episode !== null && row.season >= 0 && row.episode >= 0) {
        const key = `${row.season}:${row.episode}`;
        if (!map.has(key)) {
          map.set(key, formatEpisodeCode(row.season, row.episode));
        }
      }
    }
    return [...map.entries()].map(([key, label]) => ({ key, label }));
  });

  protected readonly canSubmit = computed(() => {
    if (this.mapping() || this.submitting()) return false;
    const plan = this.submissionPlan();
    if (plan.errors.length > 0 || plan.counts.actionableTotal === 0) return false;
    if (
      (this.videoPathPreview()?.collision || this.extraPathPreview()?.collision) &&
      this.collisionPolicy() === 'error'
    ) {
      return false;
    }
    return true;
  });

  protected readonly submitButtonLabel = computed(() => {
    const c = this.submissionPlan().counts;
    const ctx = this.context();
    if (ctx.requestId && this.submissionPlan().fulfillPayload) {
      return `Apply (${c.actionableTotal} item${c.actionableTotal === 1 ? '' : 's'})`;
    }
    if (c.keptVideos === 0 && c.keptUncategorized === 0 && c.standaloneSubtitles > 0) {
      return `Install ${c.standaloneSubtitles} Subtitle${c.standaloneSubtitles === 1 ? '' : 's'}`;
    }
    return `Queue ${c.actionableTotal} Item${c.actionableTotal === 1 ? '' : 's'}`;
  });

  constructor() {
    effect(() => {
      const ctx = this.context();
      const cands = this.candidates();
      const key = `${ctx.mediaType}:${ctx.imdbId}:${cands.map((c) => `${c.id}:${c.extension ?? ''}`).join('|')}`;
      if (key === this.lastCandidatesKey) return;
      this.lastCandidatesKey = key;

      if (ctx.mediaType === 'series') {
        const firstSeason = ctx.episodes.find((ep) => ep.season >= 0)?.season ?? 1;
        this.seasonHint.set(firstSeason);
      }
      this.episodeOffset.set(0);
      void this.runServerMapping();
    });

    effect(() => {
      const baseDir = this.destinationDir().trim();
      const naming = this.useJellyfinNaming();
      const smart = this.smartNaming();
      const collision = this.collisionPolicy();
      const rows = this.rows();
      const sampleVideo = rows.find((r) => r.role === 'video' && r.action === 'download') ?? null;
      const sampleExtra =
        rows.find((r) => r.role === 'uncategorized' && r.action === 'download') ?? null;
      void this.refreshPathPreviews({
        baseDir,
        useJellyfinNaming: naming,
        smartNaming: smart,
        collisionPolicy: collision,
        sampleVideo,
        sampleExtra,
      });
    });
  }

  protected formatSize(bytes: number): string {
    return formatBytes(bytes);
  }

  protected needsVideoExt(row: EditableExternalMapperRow): boolean {
    return !isAllowedVideoExtension(row.extension);
  }

  protected needsSubtitleExt(row: EditableExternalMapperRow): boolean {
    return !isAllowedSubtitleExtension(row.extension);
  }

  protected episodeSelectKey(row: EditableExternalMapperRow): string {
    if (row.season === null || row.episode === null) return '';
    const key = `${row.season}:${row.episode}`;
    return this.episodeChoices().some((c) => c.key === key) ? key : '';
  }

  protected languageOptionsForRow(row: EditableExternalMapperRow): string[] {
    const set = new Set<string>();
    for (const lang of this.preferredSubtitleLanguages()) {
      const trimmed = lang.trim().toLowerCase();
      if (trimmed) set.add(trimmed);
    }
    if (row.subtitleLanguage?.trim()) {
      set.add(row.subtitleLanguage.trim().toLowerCase());
    }
    for (const lang of EXTERNAL_SUBTITLE_LANGUAGE_CHOICES) {
      set.add(lang);
    }
    return [...set];
  }

  protected onSeasonHintInput(raw: string): void {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 9999) {
      this.seasonHint.set(parsed);
    }
  }

  protected onEpisodeOffsetInput(raw: string): void {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isInteger(parsed) && parsed >= -9999 && parsed <= 9999) {
      this.episodeOffset.set(parsed);
    }
  }

  protected changeRowRole(id: string, nextRole: EpisodeMapperRole): void {
    const defaultLang = this.preferredSubtitleLanguages()[0] ?? 'zh-cn';
    this.rows.update((list) =>
      list.map((row) =>
        row.id === id
          ? applyMapperRowRoleChange(row, nextRole, {
              mediaType: this.context().mediaType,
              defaultSubtitleLanguage: defaultLang,
              defaultSeason: this.seasonHint(),
            })
          : row,
      ),
    );
  }

  protected setRowAction(id: string, action: EpisodeMapperAction): void {
    this.rows.update((list) => list.map((row) => (row.id === id ? { ...row, action } : row)));
  }

  protected applyEpisodePreset(id: string, key: string): void {
    if (!key) return;
    const [sRaw, eRaw] = key.split(':');
    const season = Number.parseInt(sRaw ?? '', 10);
    const episode = Number.parseInt(eRaw ?? '', 10);
    if (!Number.isInteger(season) || !Number.isInteger(episode)) return;
    this.rows.update((list) =>
      list.map((row) => (row.id === id ? { ...row, season, episode } : row)),
    );
  }

  protected updateRowSeason(id: string, raw: string): void {
    const parsed = raw.trim() === '' ? null : Number.parseInt(raw, 10);
    if (parsed !== null && (!Number.isInteger(parsed) || parsed < 0)) return;
    this.rows.update((list) =>
      list.map((row) => (row.id === id ? { ...row, season: parsed } : row)),
    );
  }

  protected updateRowEpisode(id: string, raw: string): void {
    const parsed = raw.trim() === '' ? null : Number.parseInt(raw, 10);
    if (parsed !== null && (!Number.isInteger(parsed) || parsed < 0)) return;
    this.rows.update((list) =>
      list.map((row) => (row.id === id ? { ...row, episode: parsed } : row)),
    );
  }

  protected updateRowExtension(id: string, raw: string): void {
    const normalized = normalizeExtensionWithDot(raw);
    this.rows.update((list) =>
      list.map((row) => (row.id === id ? { ...row, extension: normalized } : row)),
    );
  }

  protected updateRowLanguage(id: string, lang: string): void {
    const normalized = lang.trim().toLowerCase();
    this.rows.update((list) =>
      list.map((row) => (row.id === id ? { ...row, subtitleLanguage: normalized } : row)),
    );
  }

  protected async runServerMapping(): Promise<void> {
    const ctx = this.context();
    const cands = this.candidates();
    if (cands.length === 0) {
      this.rows.set([]);
      return;
    }

    const seq = ++this.mapSeq;
    this.mapping.set(true);
    this.mapError.set(null);

    try {
      const candidateChunks = chunkArray(cands, MAX_MAP_EPISODES_FILES);
      const mergedItems: EpisodeMapResponse['items'] = [];
      let lastRes: EpisodeMapResponse | null = null;
      for (const chunk of candidateChunks) {
        const payload = buildEpisodeMapRequest(ctx, chunk, {
          seasonHint: ctx.mediaType === 'series' ? this.seasonHint() : undefined,
          episodeOffset: ctx.mediaType === 'series' ? this.episodeOffset() : 0,
        });
        const res = await this.api.post<EpisodeMapResponse>('/api/external/map-episodes', payload);
        if (seq !== this.mapSeq) return;
        lastRes = res;
        mergedItems.push(...res.items);
      }
      if (lastRes) {
        this.rows.set(mergeMappedEpisodeRows(cands, { ...lastRes, items: mergedItems }));
      }
    } catch (err) {
      if (seq !== this.mapSeq) return;
      this.mapError.set(
        err instanceof ApiError ? err.message : 'Unable to map episodes on server.',
      );
    } finally {
      if (seq === this.mapSeq) {
        this.mapping.set(false);
      }
    }
  }

  protected emitSubmit(): void {
    if (!this.canSubmit()) return;
    this.submitPlan.emit(this.submissionPlan());
  }

  private async refreshPathPreviews(params: {
    baseDir: string;
    useJellyfinNaming: boolean;
    smartNaming: boolean;
    collisionPolicy: CollisionPolicy;
    sampleVideo: EditableExternalMapperRow | null;
    sampleExtra: EditableExternalMapperRow | null;
  }): Promise<void> {
    const ctx = this.context();
    if (!params.baseDir || (!params.sampleVideo && !params.sampleExtra)) {
      this.videoPathPreview.set(null);
      this.extraPathPreview.set(null);
      return;
    }

    const seq = ++this.previewSeq;
    this.previewLoading.set(true);

    try {
      const fetchPreview = async (
        row: EditableExternalMapperRow,
        fileRole: 'video' | 'uncategorized',
      ): Promise<PreviewPathResponse | null> => {
        const body: PreviewPathPayload = {
          baseDir: params.baseDir,
          mediaType: ctx.mediaType,
          title: ctx.title,
          year: ctx.year ?? null,
          season: fileRole === 'video' && ctx.mediaType === 'series' ? (row.season ?? 1) : null,
          episode: fileRole === 'video' && ctx.mediaType === 'series' ? (row.episode ?? 1) : null,
          originalFilename: row.filename,
          extension: row.extension,
          useJellyfinNaming: params.useJellyfinNaming,
          smartNaming: ctx.mediaType === 'series' ? params.smartNaming : false,
          collisionPolicy: params.collisionPolicy,
          fileRole,
        };
        return this.api
          .post<PreviewPathResponse>('/api/files/preview-path', body)
          .catch(() => null);
      };

      const [vRes, eRes] = await Promise.all([
        params.sampleVideo ? fetchPreview(params.sampleVideo, 'video') : Promise.resolve(null),
        params.sampleExtra
          ? fetchPreview(params.sampleExtra, 'uncategorized')
          : Promise.resolve(null),
      ]);
      if (seq !== this.previewSeq) return;
      this.videoPathPreview.set(vRes);
      this.extraPathPreview.set(eRes);
    } finally {
      if (seq === this.previewSeq) {
        this.previewLoading.set(false);
      }
    }
  }
}
