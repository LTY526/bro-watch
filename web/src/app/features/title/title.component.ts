import { Location } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  signal,
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router } from '@angular/router';
import { NgIcon, provideIcons } from '@ng-icons/core';
import {
  lucideAlertCircle,
  lucideArrowLeft,
  lucideAward,
  lucideCheck,
  lucideClock,
  lucideDownload,
  lucideExternalLink,
  lucideFilm,
  lucideGlobe,
  lucidePlus,
  lucideStar,
  lucideSubtitles,
  lucideTv,
  lucideUsers,
} from '@ng-icons/lucide';
import { HlmAlert, HlmAlertDescription, HlmAlertTitle } from '@spartan-ng/helm/alert';
import { HlmBadge } from '@spartan-ng/helm/badge';
import { HlmButton } from '@spartan-ng/helm/button';
import { HlmCard, HlmCardContent } from '@spartan-ng/helm/card';
import { HlmCheckbox } from '@spartan-ng/helm/checkbox';
import { map } from 'rxjs';
import { ApiError, ApiService } from '../../core/api.service';
import { AuthService } from '../../core/auth.service';
import { DownloadsStoreService } from '../../core/downloads-store.service';
import type {
  CatalogEpisodeDTO,
  CatalogMetaDTO,
  CatalogMetaResponse,
  LibraryAvailabilityResult,
  SubtitleTargetsResponse,
} from '../../core/models';
import {
  SearchStateService,
  buildPersonSearchQueryParams,
  isFromSearchNavigationState,
} from '../../core/search-state.service';
import { formatEpisodeCode } from '../requests/requests.utils';
import { RequestDialogComponent } from './request-dialog.component';
import { SourcePickerComponent, type SourcePickerContext } from './source-picker.component';
import type { BatchEpisodeSelection } from './source-picker.utils';
import { SubtitlePickerComponent, type SubtitlePickerContext } from './subtitle-picker.component';
import {
  shouldRefreshTargetsOnDownloadCompleted,
  summarizeSubtitleTargetsEligibility,
} from './subtitle-picker.utils';

@Component({
  selector: 'app-title',
  standalone: true,
  imports: [
    HlmAlert,
    HlmAlertTitle,
    HlmAlertDescription,
    HlmBadge,
    HlmButton,
    HlmCard,
    HlmCardContent,
    HlmCheckbox,
    NgIcon,
    RequestDialogComponent,
    SourcePickerComponent,
    SubtitlePickerComponent,
  ],
  viewProviders: [
    provideIcons({
      lucideArrowLeft,
      lucideAlertCircle,
      lucideAward,
      lucideCheck,
      lucideClock,
      lucideDownload,
      lucideExternalLink,
      lucideFilm,
      lucideGlobe,
      lucidePlus,
      lucideStar,
      lucideSubtitles,
      lucideTv,
      lucideUsers,
    }),
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="space-y-5">
      <div>
        <button hlmBtn type="button" variant="outline" size="sm" (click)="goBackToSearch()">
          <ng-icon name="lucideArrowLeft" size="15" />
          Back to Search
        </button>
      </div>

      @if (loading()) {
        <div class="overflow-hidden rounded-2xl border border-border bg-card p-5 space-y-4">
          <div class="flex items-start gap-4">
            <div class="aspect-[2/3] w-24 shrink-0 animate-pulse rounded-xl bg-muted sm:w-36"></div>
            <div class="flex-1 space-y-3">
              <div class="h-6 w-2/3 animate-pulse rounded bg-muted"></div>
              <div class="h-4 w-1/3 animate-pulse rounded bg-muted"></div>
              <div class="h-16 w-full animate-pulse rounded bg-muted"></div>
            </div>
          </div>
        </div>
      } @else if (errorMessage()) {
        <div hlmAlert variant="destructive">
          <ng-icon name="lucideAlertCircle" size="16" />
          <h4 hlmAlertTitle>Unable to load title details</h4>
          <div hlmAlertDescription>{{ errorMessage() }}</div>
        </div>
      } @else if (meta(); as title) {
        <!-- Mobile-First Hero Card -->
        <div class="relative overflow-hidden rounded-2xl border border-border bg-card shadow-sm">
          @if (title.backgroundUrl && !backdropBroken()) {
            <img
              [src]="title.backgroundUrl"
              [alt]="title.title + ' backdrop'"
              class="pointer-events-none absolute inset-0 h-full w-full scale-110 object-cover opacity-20 blur-2xl dark:opacity-30"
              (error)="backdropBroken.set(true)"
            />
          }
          <div class="pointer-events-none absolute inset-0 bg-gradient-to-b from-card/90 via-card/85 to-card/95 sm:bg-gradient-to-r sm:to-card/75"></div>

          <div class="relative z-10 space-y-4 p-4 sm:p-6">
            <div class="flex items-start gap-4 sm:gap-5">
              <div
                class="aspect-[2/3] w-24 shrink-0 overflow-hidden rounded-xl border border-border bg-muted shadow-lg sm:w-36"
                style="background: linear-gradient(135deg, #0e4d64 0%, #0b1120 100%)"
              >
                @if (title.posterUrl && !posterBroken()) {
                  <img
                    [src]="title.posterUrl"
                    [alt]="title.title"
                    class="h-full w-full object-cover"
                    (error)="posterBroken.set(true)"
                  />
                } @else {
                  <div class="flex h-full w-full items-center justify-center text-white/75">
                    <ng-icon [name]="title.mediaType === 'movie' ? 'lucideFilm' : 'lucideTv'" size="28" />
                  </div>
                }
              </div>

              <div class="min-w-0 flex-1 space-y-2.5">
                <h1 class="text-xl font-bold leading-tight tracking-tight text-foreground sm:text-2xl">
                  {{ title.title }}
                </h1>

                <div class="flex flex-wrap items-center gap-1.5">
                  @if (title.year) {
                    <span hlmBadge variant="secondary" class="font-mono text-[11px]">{{ title.year }}</span>
                  }
                  @if (title.imdbRating) {
                    <span hlmBadge variant="secondary" class="gap-1 font-mono text-[11px]">
                      <ng-icon name="lucideStar" size="12" class="text-amber-500" />
                      {{ title.imdbRating }}
                    </span>
                  }
                  @if (title.runtime) {
                    <span hlmBadge variant="secondary" class="gap-1 font-mono text-[11px]">
                      <ng-icon name="lucideClock" size="11" />
                      {{ title.runtime }}
                    </span>
                  }
                  @if (title.country) {
                    <span hlmBadge variant="secondary" class="max-w-full gap-1 text-[11px]">
                      <ng-icon name="lucideGlobe" size="11" class="shrink-0" />
                      <span class="truncate">{{ title.country }}</span>
                    </span>
                  }
                  @if (imdbUrl(title.imdbId); as href) {
                    <a
                      [href]="href"
                      target="_blank"
                      rel="noopener noreferrer"
                      hlmBadge
                      variant="outline"
                      class="gap-1.5 pl-1 pr-2 font-mono text-[10.5px] transition hover:border-amber-400/70 hover:bg-amber-400/10"
                      [attr.aria-label]="'Open ' + title.title + ' on IMDb in a new tab'"
                    >
                      <span
                        aria-hidden="true"
                        class="inline-flex items-center rounded-[3px] bg-[#F5C518] px-1 py-[1px] font-sans text-[9px] font-black leading-none tracking-tight text-black"
                      >
                        IMDb
                      </span>
                      <span>{{ title.imdbId }}</span>
                      <ng-icon name="lucideExternalLink" size="10" class="opacity-65" />
                    </a>
                  } @else {
                    <span hlmBadge variant="outline" class="font-mono text-[10.5px]">{{ title.imdbId }}</span>
                  }

                  @if (title.mediaType === 'movie' && isMovieInLibrary()) {
                    <span
                      hlmBadge
                      variant="secondary"
                      class="bg-emerald-500/15 font-mono text-[10.5px] text-emerald-600 dark:text-emerald-400"
                    >
                      IN JELLYFIN
                    </span>
                  }
                </div>

                @if (title.genres.length > 0) {
                  <div class="flex flex-wrap gap-1.5">
                    @for (genre of title.genres; track genre) {
                      <span hlmBadge variant="secondary" class="text-[11px]">{{ genre }}</span>
                    }
                  </div>
                }

                <!-- Desktop Awards, Overview & CTAs -->
                <div class="hidden space-y-3 pt-1 sm:block">
                  @if (title.awards) {
                    <div
                      class="inline-flex max-w-full items-start gap-1.5 rounded-lg border border-amber-500/20 bg-amber-500/10 px-2.5 py-1.5 text-xs text-amber-700 dark:text-amber-300"
                    >
                      <ng-icon name="lucideAward" size="14" class="mt-0.5 shrink-0" />
                      <span class="break-words leading-snug">{{ title.awards }}</span>
                    </div>
                  }
                  @if (title.overview) {
                    <p class="max-w-2xl text-sm leading-relaxed text-muted-foreground">{{ title.overview }}</p>
                  }
                  <div class="flex flex-wrap items-center gap-2">
                    @if (auth.isAdmin()) {
                      <div class="flex flex-col items-start gap-2">
                        @if (title.mediaType === 'movie') {
                          <button
                            hlmBtn
                            type="button"
                            class="min-w-[230px]"
                            (click)="openAdminMoviePicker()"
                          >
                            <ng-icon name="lucideDownload" size="15" />
                            Find Sources &amp; Download
                          </button>
                          <div class="flex flex-wrap items-center gap-2">
                            <button
                              hlmBtn
                              type="button"
                              variant="outline"
                              class="min-w-[230px]"
                              [disabled]="!subtitleEligibility().canOpen"
                              [title]="subtitleEligibility().disabledHint ?? ''"
                              (click)="openSubtitlePicker()"
                            >
                              <ng-icon name="lucideSubtitles" size="15" />
                              Find Subtitles
                            </button>
                            @if (subtitleEligibility().disabledHint; as hint) {
                              <span class="text-xs text-muted-foreground">{{ hint }}</span>
                            }
                          </div>
                        } @else {
                          <div class="flex flex-wrap items-center gap-2">
                            <button
                              hlmBtn
                              type="button"
                              class="min-w-[250px]"
                              [disabled]="selectedEpisodesList().length === 0"
                              (click)="openAdminBatchPicker()"
                            >
                              <ng-icon name="lucideDownload" size="15" />
                              Find Sources &amp; Download ({{ selectedEpisodesList().length }})
                            </button>
                            <button hlmBtn type="button" variant="outline" (click)="selectCurrentSeason()">
                              Select Season
                            </button>
                          </div>
                          <div class="flex flex-wrap items-center gap-2">
                            <button
                              hlmBtn
                              type="button"
                              variant="outline"
                              class="min-w-[250px]"
                              [disabled]="!subtitleEligibility().canOpen"
                              [title]="subtitleEligibility().disabledHint ?? ''"
                              (click)="openSubtitlePicker()"
                            >
                              <ng-icon name="lucideSubtitles" size="15" />
                              Find Subtitles
                            </button>
                            @if (subtitleEligibility().disabledHint; as hint) {
                              <span class="text-xs text-muted-foreground">{{ hint }}</span>
                            }
                          </div>
                        }
                      </div>
                    } @else {
                      @if (title.mediaType === 'movie') {
                        @if (isMovieInLibrary()) {
                          <button hlmBtn type="button" variant="secondary" [disabled]="true">
                            <ng-icon name="lucideCheck" size="15" />
                            Already in Jellyfin
                          </button>
                        } @else {
                          <button hlmBtn type="button" (click)="openUserRequestDialog()">
                            <ng-icon [name]="hasActiveUserMovieRequest() ? 'lucideCheck' : 'lucidePlus'" size="15" />
                            {{ hasActiveUserMovieRequest() ? 'Already Requested' : 'Request Movie' }}
                          </button>
                        }
                      } @else {
                        <button
                          hlmBtn
                          type="button"
                          [disabled]="selectedEpisodesList().length === 0"
                          (click)="openUserRequestDialog()"
                        >
                          <ng-icon name="lucidePlus" size="15" />
                          Request Selected Episodes ({{ selectedEpisodesList().length }})
                        </button>
                        <button hlmBtn type="button" variant="outline" (click)="selectCurrentSeason()">
                          Select Season
                        </button>
                      }
                    }
                  </div>
                </div>
              </div>
            </div>

            <!-- Mobile Full-Width Awards, Overview & Touch CTAs -->
            <div class="space-y-3 sm:hidden">
              @if (title.awards) {
                <div
                  class="flex w-full items-start gap-1.5 rounded-lg border border-amber-500/20 bg-amber-500/10 px-2.5 py-1.5 text-xs text-amber-700 dark:text-amber-300"
                >
                  <ng-icon name="lucideAward" size="14" class="mt-0.5 shrink-0" />
                  <span class="break-words leading-snug">{{ title.awards }}</span>
                </div>
              }
              @if (title.overview) {
                <p class="text-sm leading-relaxed text-muted-foreground">{{ title.overview }}</p>
              }
              <div class="flex flex-col gap-2">
                @if (auth.isAdmin()) {
                  @if (title.mediaType === 'movie') {
                    <button hlmBtn type="button" class="h-11 w-full" (click)="openAdminMoviePicker()">
                      <ng-icon name="lucideDownload" size="15" />
                      Find Sources &amp; Download
                    </button>
                    <button
                      hlmBtn
                      type="button"
                      variant="outline"
                      class="h-11 w-full"
                      [disabled]="!subtitleEligibility().canOpen"
                      (click)="openSubtitlePicker()"
                    >
                      <ng-icon name="lucideSubtitles" size="15" />
                      Find Subtitles
                    </button>
                    @if (subtitleEligibility().disabledHint; as hint) {
                      <p class="text-xs text-muted-foreground">{{ hint }}</p>
                    }
                  } @else {
                    <button
                      hlmBtn
                      type="button"
                      class="h-11 w-full"
                      [disabled]="selectedEpisodesList().length === 0"
                      (click)="openAdminBatchPicker()"
                    >
                      <ng-icon name="lucideDownload" size="15" />
                      Find Sources &amp; Download ({{ selectedEpisodesList().length }})
                    </button>
                    <button
                      hlmBtn
                      type="button"
                      variant="outline"
                      class="h-11 w-full"
                      [disabled]="!subtitleEligibility().canOpen"
                      (click)="openSubtitlePicker()"
                    >
                      <ng-icon name="lucideSubtitles" size="15" />
                      Find Subtitles
                    </button>
                    @if (subtitleEligibility().disabledHint; as hint) {
                      <p class="text-xs text-muted-foreground">{{ hint }}</p>
                    }
                    <button hlmBtn type="button" variant="outline" class="h-10 w-full" (click)="selectCurrentSeason()">
                      Select Season
                    </button>
                  }
                } @else {
                  @if (title.mediaType === 'movie') {
                    @if (isMovieInLibrary()) {
                      <button hlmBtn type="button" variant="secondary" class="h-11 w-full" [disabled]="true">
                        <ng-icon name="lucideCheck" size="15" />
                        Already in Jellyfin
                      </button>
                    } @else {
                      <button hlmBtn type="button" class="h-11 w-full" (click)="openUserRequestDialog()">
                        <ng-icon [name]="hasActiveUserMovieRequest() ? 'lucideCheck' : 'lucidePlus'" size="15" />
                        {{ hasActiveUserMovieRequest() ? 'Already Requested' : 'Request Movie' }}
                      </button>
                    }
                  } @else {
                    <button
                      hlmBtn
                      type="button"
                      class="h-11 w-full"
                      [disabled]="selectedEpisodesList().length === 0"
                      (click)="openUserRequestDialog()"
                    >
                      <ng-icon name="lucidePlus" size="15" />
                      Request Selected Episodes ({{ selectedEpisodesList().length }})
                    </button>
                    <button hlmBtn type="button" variant="outline" class="h-10 w-full" (click)="selectCurrentSeason()">
                      Select Season
                    </button>
                  }
                }
              </div>
            </div>
          </div>
        </div>

        <!-- Cast & Crew -->
        @if (hasCredits()) {
          <section hlmCard class="gap-0 overflow-hidden py-0">
            <div class="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/40 px-4 py-3">
              <div class="flex items-center gap-2">
                <ng-icon name="lucideUsers" size="16" class="text-muted-foreground" />
                <h2 class="text-sm font-semibold text-foreground">Cast &amp; Crew</h2>
              </div>
              <span class="text-xs text-muted-foreground">
                Select any person to browse their movies &amp; TV shows
              </span>
            </div>

            <div hlmCardContent class="space-y-4 p-4">
              @if (title.directors.length > 0) {
                <div class="space-y-1.5">
                  <div class="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                    {{ title.directors.length === 1 ? 'Director' : 'Directors' }}
                  </div>
                  <div class="flex flex-wrap gap-1.5">
                    @for (person of title.directors; track person) {
                      <button
                        type="button"
                        class="inline-flex min-h-8 items-center rounded-full border border-border bg-secondary/70 px-3 py-1 text-xs font-medium text-foreground transition hover:border-ring/60 hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        [attr.aria-label]="'Browse credits for ' + person"
                        (click)="openPersonCredits(person)"
                      >
                        {{ person }}
                      </button>
                    }
                  </div>
                </div>
              }

              @if (title.writers.length > 0) {
                <div class="space-y-1.5">
                  <div class="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                    {{ title.writers.length === 1 ? 'Writer' : 'Writers' }}
                  </div>
                  <div class="flex flex-wrap gap-1.5">
                    @for (person of title.writers; track person) {
                      <button
                        type="button"
                        class="inline-flex min-h-8 items-center rounded-full border border-border bg-secondary/70 px-3 py-1 text-xs font-medium text-foreground transition hover:border-ring/60 hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        [attr.aria-label]="'Browse credits for ' + person"
                        (click)="openPersonCredits(person)"
                      >
                        {{ person }}
                      </button>
                    }
                  </div>
                </div>
              }

              @if (title.cast.length > 0) {
                <div class="space-y-1.5">
                  <div class="flex items-center justify-between gap-2">
                    <div class="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                      Cast
                    </div>
                    @if (title.cast.length > defaultCastLimit) {
                      <button
                        type="button"
                        class="text-xs font-medium text-muted-foreground transition hover:text-foreground"
                        (click)="showAllCast.set(!showAllCast())"
                      >
                        {{ showAllCast() ? 'Show fewer' : 'Show all (' + title.cast.length + ')' }}
                      </button>
                    }
                  </div>
                  <div class="flex flex-wrap gap-1.5">
                    @for (person of visibleCast(); track person) {
                      <button
                        type="button"
                        class="inline-flex min-h-8 items-center rounded-full border border-border bg-secondary/70 px-3 py-1 text-xs font-medium text-foreground transition hover:border-ring/60 hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        [attr.aria-label]="'Browse credits for ' + person"
                        (click)="openPersonCredits(person)"
                      >
                        {{ person }}
                      </button>
                    }
                  </div>
                </div>
              }
            </div>
          </section>
        }

        <!-- Series Seasons & Episodes -->
        @if (title.mediaType === 'series') {
          <section hlmCard class="gap-0 overflow-hidden py-0">
            <div class="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/40 px-4 py-3">
              <div class="flex gap-1.5 overflow-x-auto no-scrollbar">
                @for (seasonObj of seasons(); track seasonObj.season) {
                  @let selCount = selectedCountInSeason(seasonObj.season);
                  <button
                    hlmBtn
                    type="button"
                    size="sm"
                    class="shrink-0 rounded-full"
                    [variant]="activeSeasonNumber() === seasonObj.season ? 'default' : 'outline'"
                    (click)="activeSeasonNumber.set(seasonObj.season)"
                  >
                    {{ seasonObj.isSpecials ? 'Season 00 · Specials' : seasonObj.label }}
                    @if (selCount > 0) {
                      <span class="ml-1 rounded-full bg-background/25 px-1.5 font-mono text-[10px]">
                        {{ selCount }}
                      </span>
                    }
                  </button>
                }
              </div>

              <div class="flex items-center gap-1.5">
                <button hlmBtn type="button" variant="outline" size="sm" (click)="selectCurrentSeason()">
                  Select Season
                </button>
                <button
                  hlmBtn
                  type="button"
                  variant="ghost"
                  size="sm"
                  [disabled]="selectedEpisodesList().length === 0"
                  (click)="clearSelection()"
                >
                  Clear
                </button>
              </div>
            </div>

            <div hlmCardContent class="divide-y divide-border p-0">
              @for (ep of currentSeasonEpisodes(); track ep.stremioId) {
                @let inLib = isEpisodeInLibrary(ep.season, ep.episode);
                @let key = episodeKey(ep.season, ep.episode);
                <div class="flex flex-wrap items-center gap-3 px-4 py-2.5 transition hover:bg-muted/35">
                  <hlm-checkbox
                    [checked]="selectedKeys().has(key)"
                    [disabled]="!auth.isAdmin() && inLib"
                    (checkedChange)="toggleEpisode(ep, $event)"
                  />

                  <span class="w-16 shrink-0 font-mono text-xs text-muted-foreground">
                    {{ formatEp(ep.season, ep.episode) }}
                  </span>

                  <div class="min-w-[160px] flex-1">
                    <div class="truncate text-sm font-medium text-foreground">{{ ep.title }}</div>
                    <div class="text-xs text-muted-foreground">
                      @if (ep.released) {
                        Air date: {{ formatReleaseDate(ep.released) }}
                      } @else {
                        Air date: TBA
                      }
                      @if (ep.isUnreleased) {
                        · Not yet aired
                      }
                    </div>
                  </div>

                  <div class="flex flex-wrap items-center gap-1.5">
                    @if (inLib) {
                      <span
                        hlmBadge
                        variant="secondary"
                        class="bg-emerald-500/15 font-mono text-[10px] text-emerald-600 dark:text-emerald-400"
                      >
                        IN JELLYFIN
                      </span>
                    }
                    @if (ep.isUnreleased) {
                      <span
                        hlmBadge
                        variant="secondary"
                        class="bg-amber-500/15 font-mono text-[10px] text-amber-600 dark:text-amber-400"
                      >
                        UNRELEASED
                      </span>
                    }
                    @if (auth.isAdmin()) {
                      <button
                        hlmBtn
                        type="button"
                        variant="outline"
                        size="sm"
                        (click)="openAdminEpisodePicker(ep)"
                      >
                        Sources
                      </button>
                    }
                  </div>
                </div>
              } @empty {
                <div class="px-4 py-8 text-center text-xs text-muted-foreground">
                  No episodes found for this season.
                </div>
              }
            </div>
          </section>
        }

        <!-- Normal User Request Dialog -->
        <app-request-dialog
          [open]="requestDialogOpen()"
          [meta]="title"
          [selectedEpisodes]="selectedEpisodesList()"
          (closed)="requestDialogOpen.set(false)"
          (submitted)="onRequestSubmitted()"
        />

        <!-- Admin Source Picker & Batch Matcher -->
        @if (auth.isAdmin()) {
          <app-source-picker
            [context]="sourcePickerContext()"
            (closed)="sourcePickerContext.set(null)"
            (completed)="onDownloadCompleted()"
          />

          <app-subtitle-picker
            [context]="subtitlePickerContext()"
            (closed)="subtitlePickerContext.set(null)"
            (targetsUpdated)="subtitleTargets.set($event)"
          />
        }
      }
    </div>
  `,
})
export class TitleComponent {
  protected readonly auth = inject(AuthService);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly location = inject(Location);
  private readonly api = inject(ApiService);
  private readonly store = inject(DownloadsStoreService);
  private readonly searchState = inject(SearchStateService);

  protected readonly defaultCastLimit = 12;

  private readonly routeParams = toSignal(
    this.route.paramMap.pipe(
      map((params) => ({
        type: (params.get('type') ?? '').trim().toLowerCase(),
        id: (params.get('id') ?? '').trim(),
      })),
    ),
    { initialValue: { type: '', id: '' } },
  );

  protected readonly loading = signal<boolean>(true);
  protected readonly errorMessage = signal<string | null>(null);
  protected readonly meta = signal<CatalogMetaDTO | null>(null);
  protected readonly availability = signal<LibraryAvailabilityResult | null>(null);
  protected readonly activeSeasonNumber = signal<number>(1);
  protected readonly selectedMap = signal<Map<string, BatchEpisodeSelection>>(new Map());
  protected readonly posterBroken = signal<boolean>(false);
  protected readonly backdropBroken = signal<boolean>(false);
  protected readonly requestDialogOpen = signal<boolean>(false);
  protected readonly sourcePickerContext = signal<SourcePickerContext | null>(null);
  protected readonly subtitlePickerContext = signal<SubtitlePickerContext | null>(null);
  protected readonly subtitleTargets = signal<SubtitleTargetsResponse | null>(null);
  protected readonly loadingSubtitleTargets = signal<boolean>(false);
  protected readonly showAllCast = signal<boolean>(false);

  private loadSeq = 0;
  private subtitleTargetsSeq = 0;
  private lastHandledCompletedSeq = this.store.lastCompletedDownload()?.seq ?? 0;

  protected readonly hasCredits = computed(() => {
    const title = this.meta();
    if (!title) return false;
    return (
      title.directors.length > 0 ||
      title.writers.length > 0 ||
      title.cast.length > 0
    );
  });

  protected readonly visibleCast = computed(() => {
    const cast = this.meta()?.cast ?? [];
    if (this.showAllCast() || cast.length <= this.defaultCastLimit) {
      return cast;
    }
    return cast.slice(0, this.defaultCastLimit);
  });

  protected readonly seasons = computed(() => {
    const raw = this.meta()?.seasons ?? [];
    return [...raw].sort((a, b) => {
      if (a.season === 0 && b.season !== 0) return 1;
      if (b.season === 0 && a.season !== 0) return -1;
      return a.season - b.season;
    });
  });

  protected readonly currentSeasonEpisodes = computed<CatalogEpisodeDTO[]>(() => {
    const num = this.activeSeasonNumber();
    return this.seasons().find((s) => s.season === num)?.episodes ?? [];
  });

  protected readonly selectedKeys = computed(() => new Set(this.selectedMap().keys()));

  protected readonly selectedEpisodesList = computed<BatchEpisodeSelection[]>(() =>
    [...this.selectedMap().values()].sort((a, b) => {
      if (a.season !== b.season) {
        if (a.season === 0) return 1;
        if (b.season === 0) return -1;
        return a.season - b.season;
      }
      return a.episode - b.episode;
    }),
  );

  protected readonly availableEpisodeSet = computed(() => {
    const set = new Set<string>();
    for (const ep of this.availability()?.episodes ?? []) {
      set.add(this.episodeKey(ep.season, ep.episode));
    }
    return set;
  });

  protected readonly isMovieInLibrary = computed(() =>
    Boolean(this.availability()?.movieAvailable),
  );

  protected readonly subtitleEligibility = computed(() => {
    const mediaType = this.meta()?.mediaType ?? 'movie';
    return summarizeSubtitleTargetsEligibility(
      this.subtitleTargets(),
      mediaType,
      this.loadingSubtitleTargets(),
    );
  });

  protected readonly hasActiveUserMovieRequest = computed(() => {
    const title = this.meta();
    if (!title || title.mediaType !== 'movie') return false;
    return this.store
      .requests()
      .some(
        (r) =>
          r.imdbId === title.imdbId &&
          ['pending', 'downloading', 'partial'].includes(r.status),
      );
  });

  constructor() {
    effect(() => {
      const { type, id } = this.routeParams();
      if (!type || !id) return;
      void this.loadTitle(type, id);
    });

    effect(() => {
      const completed = this.store.lastCompletedDownload();
      const title = this.meta();
      if (!completed || !title || !this.auth.isAdmin()) return;
      if (completed.seq <= this.lastHandledCompletedSeq) return;
      this.lastHandledCompletedSeq = completed.seq;
      if (
        shouldRefreshTargetsOnDownloadCompleted(
          completed,
          title.imdbId,
          this.subtitleTargets()?.targets ?? [],
        )
      ) {
        void this.refreshSubtitleTargets(title.mediaType, title.imdbId);
      }
    });
  }

  protected goBackToSearch(): void {
    if (isFromSearchNavigationState(this.location.getState())) {
      this.location.back();
      return;
    }
    const savedParams = this.searchState.getLastRouteQueryParams();
    void this.router.navigate(
      ['/search'],
      savedParams ? { queryParams: savedParams } : {},
    );
  }

  protected openPersonCredits(personName: string): void {
    const trimmed = personName.trim();
    if (!trimmed) return;
    this.searchState.preparePersonSearch(trimmed);
    void this.router.navigate(['/search'], {
      queryParams: buildPersonSearchQueryParams(trimmed),
    });
  }

  protected imdbUrl(imdbId: string): string | null {
    const trimmed = imdbId.trim();
    if (!/^tt\d+$/i.test(trimmed)) return null;
    return `https://www.imdb.com/title/${encodeURIComponent(trimmed)}/`;
  }

  protected episodeKey(season: number, episode: number): string {
    return `${season}:${episode}`;
  }

  protected formatEp(season: number, episode: number): string {
    return formatEpisodeCode(season, episode);
  }

  protected formatReleaseDate(released: string): string {
    const parsed = Date.parse(released);
    if (!Number.isFinite(parsed)) return released.slice(0, 10);
    return new Date(parsed).toISOString().slice(0, 10);
  }

  protected isEpisodeInLibrary(season: number, episode: number): boolean {
    return this.availableEpisodeSet().has(this.episodeKey(season, episode));
  }

  protected selectedCountInSeason(season: number): number {
    let count = 0;
    for (const item of this.selectedMap().values()) {
      if (item.season === season) count += 1;
    }
    return count;
  }

  protected toggleEpisode(ep: CatalogEpisodeDTO, checked: boolean): void {
    if (!this.auth.isAdmin() && this.isEpisodeInLibrary(ep.season, ep.episode)) {
      return;
    }
    const key = this.episodeKey(ep.season, ep.episode);
    this.selectedMap.update((prev) => {
      const next = new Map(prev);
      if (checked) {
        next.set(key, {
          season: ep.season,
          episode: ep.episode,
          episodeTitle: ep.title,
        });
      } else {
        next.delete(key);
      }
      return next;
    });
  }

  protected selectCurrentSeason(): void {
    const episodes = this.currentSeasonEpisodes();
    const isAdmin = this.auth.isAdmin();

    this.selectedMap.update((prev) => {
      const next = new Map(prev);
      for (const ep of episodes) {
        // Normal users automatically skip episodes already available in Jellyfin (D08)
        if (!isAdmin && this.isEpisodeInLibrary(ep.season, ep.episode)) {
          continue;
        }
        next.set(this.episodeKey(ep.season, ep.episode), {
          season: ep.season,
          episode: ep.episode,
          episodeTitle: ep.title,
        });
      }
      return next;
    });
  }

  protected clearSelection(): void {
    this.selectedMap.set(new Map());
  }

  protected openUserRequestDialog(): void {
    this.requestDialogOpen.set(true);
  }

  protected onRequestSubmitted(): void {
    this.clearSelection();
  }

  protected openAdminMoviePicker(): void {
    const title = this.meta();
    if (!title) return;
    this.sourcePickerContext.set({
      mediaType: 'movie',
      imdbId: title.imdbId,
      title: title.title,
      year: title.year,
      posterUrl: title.posterUrl,
      episodes: [],
      requestId: null,
    });
  }

  protected openAdminEpisodePicker(ep: CatalogEpisodeDTO): void {
    const title = this.meta();
    if (!title) return;
    this.sourcePickerContext.set({
      mediaType: 'series',
      imdbId: title.imdbId,
      title: title.title,
      year: title.year,
      posterUrl: title.posterUrl,
      episodes: [
        {
          season: ep.season,
          episode: ep.episode,
          episodeTitle: ep.title,
        },
      ],
      requestId: null,
    });
  }

  protected openAdminBatchPicker(): void {
    const title = this.meta();
    const selected = this.selectedEpisodesList();
    if (!title || selected.length === 0) return;
    this.sourcePickerContext.set({
      mediaType: 'series',
      imdbId: title.imdbId,
      title: title.title,
      year: title.year,
      posterUrl: title.posterUrl,
      episodes: selected,
      requestId: null,
    });
  }

  protected openSubtitlePicker(): void {
    const title = this.meta();
    if (!title || !this.auth.isAdmin() || !this.subtitleEligibility().canOpen) return;
    this.subtitlePickerContext.set({
      mediaType: title.mediaType,
      imdbId: title.imdbId,
      title: title.title,
      year: title.year,
      posterUrl: title.posterUrl,
      initialTargets: this.subtitleTargets(),
    });
  }

  protected onDownloadCompleted(): void {
    this.clearSelection();
    const title = this.meta();
    if (title && this.auth.isAdmin()) {
      void this.refreshSubtitleTargets(title.mediaType, title.imdbId);
    }
  }

  private async refreshSubtitleTargets(
    mediaType: 'movie' | 'series',
    imdbId: string,
  ): Promise<void> {
    if (!this.auth.isAdmin()) return;
    const seq = ++this.subtitleTargetsSeq;
    this.loadingSubtitleTargets.set(true);
    try {
      const res = await this.api.get<SubtitleTargetsResponse>('/api/subtitles/targets', {
        mediaType,
        imdbId,
      });
      if (seq !== this.subtitleTargetsSeq) return;
      this.subtitleTargets.set(res);
    } catch {
      // Keep prior targets state on transient failure
    } finally {
      if (seq === this.subtitleTargetsSeq) {
        this.loadingSubtitleTargets.set(false);
      }
    }
  }

  private async loadTitle(type: string, id: string): Promise<void> {
    const seq = ++this.loadSeq;
    this.subtitleTargetsSeq += 1;
    if (typeof globalThis.window?.scrollTo === 'function') {
      globalThis.window.scrollTo(0, 0);
    }
    this.loading.set(true);
    this.errorMessage.set(null);
    this.meta.set(null);
    this.availability.set(null);
    this.subtitleTargets.set(null);
    this.loadingSubtitleTargets.set(false);
    this.posterBroken.set(false);
    this.backdropBroken.set(false);
    this.showAllCast.set(false);
    this.selectedMap.set(new Map());
    this.sourcePickerContext.set(null);
    this.subtitlePickerContext.set(null);
    this.requestDialogOpen.set(false);

    try {
      const [metaRes, availRes] = await Promise.all([
        this.api.get<CatalogMetaResponse>(
          `/api/catalog/meta/${encodeURIComponent(type)}/${encodeURIComponent(id)}`,
        ),
        this.api
          .get<LibraryAvailabilityResult>(`/api/library/availability/${encodeURIComponent(id)}`)
          .catch(() => null),
      ]);

      if (seq !== this.loadSeq) return;
      this.meta.set(metaRes.meta);
      this.availability.set(availRes);

      const firstSeason = this.seasons()[0]?.season ?? 1;
      this.activeSeasonNumber.set(firstSeason);

      if (this.auth.isAdmin()) {
        void this.refreshSubtitleTargets(metaRes.meta.mediaType, metaRes.meta.imdbId);
      }
    } catch (err) {
      if (seq !== this.loadSeq) return;
      this.errorMessage.set(
        err instanceof ApiError ? err.message : 'Could not load metadata for this title.',
      );
    } finally {
      if (seq === this.loadSeq) {
        this.loading.set(false);
      }
    }
  }
}
