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
import { NgIcon, provideIcons } from '@ng-icons/core';
import {
  lucideAlertCircle,
  lucideAlertTriangle,
  lucideArrowRight,
  lucideCheckCircle2,
  lucideChevronDown,
  lucideChevronUp,
  lucideLink,
  lucideRefreshCw,
  lucideSearch,
} from '@ng-icons/lucide';
import { HlmAlert, HlmAlertDescription, HlmAlertTitle } from '@spartan-ng/helm/alert';
import { HlmBadge } from '@spartan-ng/helm/badge';
import { HlmButton } from '@spartan-ng/helm/button';
import { HlmInput } from '@spartan-ng/helm/input';
import { HlmSwitch } from '@spartan-ng/helm/switch';
import { ApiError, ApiService } from '../../core/api.service';
import type {
  CatalogMediaType,
  FulfillmentProviderDTO,
  UrlProbeItemResult,
  UrlProbeResponse,
} from '../../core/models';
import { formatBytes } from '../requests/requests.utils';
import {
  DIRECT_URL_VIDEO_EXTENSION_CHOICES,
  type DirectUrlDraftEntry,
  type ExternalSourceCandidate,
  applyProbeResultsToDirectEntries,
  buildDirectUrlCandidates,
  chunkProbeUrlItems,
  directUrlNeedsVideoExtensionWarning,
  getEffectiveDirectUrlExtension,
  parseDirectUrlLines,
  parseHeaderLines,
} from './external-fulfillment.utils';

@Component({
  selector: 'app-direct-urls-input',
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
      lucideArrowRight,
      lucideCheckCircle2,
      lucideChevronDown,
      lucideChevronUp,
      lucideLink,
      lucideRefreshCw,
      lucideSearch,
    }),
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="space-y-3.5">
      <!-- URL Editor -->
      <div class="space-y-1.5">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <label for="direct-urls-textarea" class="text-xs font-semibold text-foreground">
            {{ providerName() }}
          </label>
          <span class="text-[11px] text-muted-foreground">
            One per line: <code class="font-mono">https://...</code> or <code class="font-mono">filename.mp4 | https://...</code>
          </span>
        </div>
        <textarea
          id="direct-urls-textarea"
          rows="5"
          class="w-full rounded-lg border border-input bg-background px-3 py-2 font-mono text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
          placeholder="https://cdn.example.com/Show.S01E01.mp4&#10;Episode 02.mkv | https://cdn.example.com/dl/928374?token=..."
          [value]="rawUrlsText()"
          (input)="onUrlsTextChange($any($event.target).value)"
        ></textarea>
      </div>

      <!-- Optional Shared Headers -->
      <div class="rounded-xl border border-border bg-muted/20">
        <button
          type="button"
          class="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left text-xs font-semibold text-foreground transition-colors hover:bg-muted/40"
          [attr.aria-expanded]="headersOpen()"
          (click)="headersOpen.set(!headersOpen())"
        >
          <span class="flex items-center gap-2">
            Optional Request Headers
            @if (parsedHeaders().headers; as h) {
              <span hlmBadge variant="secondary" class="font-mono text-[10px]">
                {{ headerCount(h) }} SET
              </span>
            }
          </span>
          <ng-icon
            [name]="headersOpen() ? 'lucideChevronUp' : 'lucideChevronDown'"
            size="14"
            class="text-muted-foreground"
          />
        </button>

        @if (headersOpen()) {
          <div class="space-y-2.5 border-t border-border/70 p-3.5">
            <div class="grid gap-2.5 sm:grid-cols-3">
              <div class="space-y-1">
                <label for="direct-ua" class="text-[11px] font-medium text-muted-foreground">
                  User-Agent
                </label>
                <input
                  id="direct-ua"
                  hlmInput
                  class="h-8 text-xs"
                  placeholder="Mozilla/5.0 ..."
                  [value]="userAgent()"
                  (input)="userAgent.set($any($event.target).value)"
                />
              </div>
              <div class="space-y-1">
                <label for="direct-cookie" class="text-[11px] font-medium text-muted-foreground">
                  Cookie
                </label>
                <input
                  id="direct-cookie"
                  hlmInput
                  type="password"
                  class="h-8 text-xs"
                  placeholder="Optional cookie string..."
                  [value]="cookie()"
                  (input)="cookie.set($any($event.target).value)"
                />
              </div>
              <div class="space-y-1">
                <label for="direct-referer" class="text-[11px] font-medium text-muted-foreground">
                  Referer
                </label>
                <input
                  id="direct-referer"
                  hlmInput
                  class="h-8 text-xs"
                  placeholder="https://..."
                  [value]="referer()"
                  (input)="referer.set($any($event.target).value)"
                />
              </div>
            </div>

            <div class="space-y-1">
              <label for="direct-custom-headers" class="text-[11px] font-medium text-muted-foreground">
                Additional Headers (<code class="font-mono">Header-Name: value</code>, one per line)
              </label>
              <textarea
                id="direct-custom-headers"
                rows="2"
                class="w-full rounded-lg border border-input bg-background px-3 py-1.5 font-mono text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                placeholder="Authorization: Bearer ..."
                [value]="customHeaders()"
                (input)="customHeaders.set($any($event.target).value)"
              ></textarea>
            </div>
          </div>
        }
      </div>

      <!-- Redirect Probe Toggle & Explicit Probe URLs Button (D10, D11) -->
      <div class="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-border bg-muted/30 px-3.5 py-2.5">
        <label class="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
          <hlm-switch
            [checked]="skipRedirectResolve()"
            (checkedChange)="skipRedirectResolve.set($event)"
          />
          <span>Skip redirect pre-probe (recommended for signed / single-use links)</span>
        </label>

        @if (supportsProbe()) {
          <button
            hlmBtn
            type="button"
            variant="outline"
            size="sm"
            class="h-8"
            [disabled]="probing() || entries().length === 0 || parsedHeaders().errors.length > 0"
            (click)="probeUrls()"
          >
            <ng-icon name="lucideRefreshCw" size="13" [class.animate-spin]="probing()" />
            {{ probing() ? 'Probing...' : 'Probe URLs' }}
          </button>
        }
      </div>

      @if (parseErrors().length > 0 || parsedHeaders().errors.length > 0 || probeError()) {
        <div hlmAlert variant="destructive">
          <ng-icon name="lucideAlertCircle" size="15" />
          <div hlmAlertDescription class="space-y-1 text-xs">
            @for (err of parseErrors(); track err) {
              <div>{{ err }}</div>
            }
            @for (err of parsedHeaders().errors; track err) {
              <div>{{ err }}</div>
            }
            @if (probeError()) {
              <div>{{ probeError() }}</div>
            }
          </div>
        </div>
      }

      <!-- Missing Extension Warning (V01, D10) -->
      @if (missingExtensionCount() > 0) {
        <div hlmAlert class="border-amber-500/40 bg-amber-500/10">
          <ng-icon name="lucideAlertTriangle" size="16" class="text-amber-500" />
          <h4 hlmAlertTitle>
            {{ missingExtensionCount() }} URL{{ missingExtensionCount() === 1 ? '' : 's' }} missing a file extension
          </h4>
          <div hlmAlertDescription class="text-xs">
            Extensionless video links can fail media validation unless an extension is provided.
            Click <strong>Probe URLs</strong> to detect headers on demand, or pick a container extension
            (<code class="font-mono">.mp4</code> / <code class="font-mono">.mkv</code>) below before mapping.
          </div>
        </div>
      }

      <!-- Parsed Entries Preview -->
      @if (entries().length > 0) {
        <div class="max-h-60 divide-y divide-border overflow-y-auto rounded-xl border border-border">
          @for (entry of entries(); track entry.id) {
            @let needsExt = needsExtensionWarning(entry);
            @let effExt = effectiveExtension(entry);
            <div class="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs">
              <div class="min-w-[180px] flex-1 space-y-0.5">
                <div class="flex flex-wrap items-center gap-1.5">
                  <span class="break-all font-mono font-medium text-foreground">
                    {{ entry.filename }}
                  </span>
                  @if (effExt) {
                    <span hlmBadge variant="secondary" class="font-mono text-[10px]">
                      {{ effExt }}
                    </span>
                  } @else {
                    <span
                      hlmBadge
                      variant="secondary"
                      class="bg-amber-500/15 font-mono text-[10px] text-amber-600 dark:text-amber-400"
                    >
                      NO EXT
                    </span>
                  }
                  @if (entry.sizeBytes !== null) {
                    <span hlmBadge variant="outline" class="font-mono text-[10px]">
                      {{ formatSize(entry.sizeBytes) }}
                    </span>
                  }
                  @if (entry.probeStatus === 'ok') {
                    <span
                      hlmBadge
                      variant="secondary"
                      class="gap-1 bg-emerald-500/15 font-mono text-[10px] text-emerald-600 dark:text-emerald-400"
                    >
                      <ng-icon name="lucideCheckCircle2" size="10" />
                      PROBED
                    </span>
                  } @else if (entry.probeStatus === 'error') {
                    <span hlmBadge variant="destructive" class="font-mono text-[10px]">
                      PROBE FAILED
                    </span>
                  }
                </div>
                @if (entry.probeError) {
                  <div class="text-[11px] text-destructive">{{ entry.probeError }}</div>
                }
              </div>

              @if (needsExt || entry.extensionOverride) {
                <select
                  aria-label="Container extension override"
                  class="h-7 rounded-md border border-input bg-background px-2 font-mono text-[11px] text-foreground"
                  [value]="entry.extensionOverride ?? ''"
                  (change)="setExtensionOverride(entry.id, $any($event.target).value)"
                >
                  <option value="">Keep as-is</option>
                  @for (choice of videoExtensionChoices; track choice) {
                    <option [value]="choice">{{ choice }}</option>
                  }
                </select>
              }
            </div>
          }
        </div>
      }

      <!-- Continue Footer -->
      <div class="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-muted/30 px-3.5 py-2.5">
        <span class="text-xs text-muted-foreground">
          @if (entries().length > 0) {
            <strong class="text-foreground">{{ entries().length }}</strong>
            valid URL{{ entries().length === 1 ? '' : 's' }} ready to map
          } @else {
            Paste one or more HTTP(S) links above. Probing only runs when you click <strong>Probe URLs</strong>.
          }
        </span>
        <button
          hlmBtn
          type="button"
          size="sm"
          [disabled]="!canProceed()"
          (click)="proceed()"
        >
          Map {{ entries().length }} URL{{ entries().length === 1 ? '' : 's' }}
          <ng-icon name="lucideArrowRight" size="14" />
        </button>
      </div>
    </div>
  `,
})
export class DirectUrlsInputComponent {
  private readonly api = inject(ApiService);

  readonly provider = input.required<FulfillmentProviderDTO>();
  readonly mediaType = input<CatalogMediaType>('series');
  readonly proceedToMapper = output<ExternalSourceCandidate[]>();

  protected readonly videoExtensionChoices = DIRECT_URL_VIDEO_EXTENSION_CHOICES;

  protected readonly providerName = computed(
    () => this.provider().displayName || this.provider().shortLabel || 'Direct HTTP(S) URLs',
  );
  protected readonly probeEndpoint = computed(
    () => this.provider().endpoints.probe?.trim() || null,
  );
  protected readonly supportsProbe = computed(() => Boolean(this.probeEndpoint()));

  protected readonly rawUrlsText = signal<string>('');
  protected readonly headersOpen = signal<boolean>(false);
  protected readonly userAgent = signal<string>('');
  protected readonly cookie = signal<string>('');
  protected readonly referer = signal<string>('');
  protected readonly customHeaders = signal<string>('');
  protected readonly skipRedirectResolve = signal<boolean>(true);

  protected readonly entries = signal<DirectUrlDraftEntry[]>([]);
  protected readonly parseErrors = signal<string[]>([]);
  protected readonly probing = signal<boolean>(false);
  protected readonly probeError = signal<string | null>(null);

  private activeProviderId: string | null = null;
  private probeSeq = 0;

  constructor() {
    effect(() => {
      const id = this.provider().id;
      untracked(() => {
        if (this.activeProviderId !== null && this.activeProviderId !== id) {
          this.probeSeq += 1;
          this.rawUrlsText.set('');
          this.entries.set([]);
          this.parseErrors.set([]);
          this.probeError.set(null);
          this.probing.set(false);
        }
        this.activeProviderId = id;
      });
    });
  }

  protected readonly parsedHeaders = computed(() =>
    parseHeaderLines({
      userAgent: this.userAgent(),
      cookie: this.cookie(),
      referer: this.referer(),
      customLines: this.customHeaders(),
    }),
  );

  protected readonly missingExtensionCount = computed(
    () => this.entries().filter((entry) => directUrlNeedsVideoExtensionWarning(entry)).length,
  );

  protected readonly canProceed = computed(
    () =>
      this.entries().length > 0 &&
      this.parseErrors().length === 0 &&
      this.parsedHeaders().errors.length === 0 &&
      !this.probing(),
  );

  protected formatSize(bytes: number): string {
    return formatBytes(bytes);
  }

  protected headerCount(headers: Record<string, string>): number {
    return Object.keys(headers).length;
  }

  protected needsExtensionWarning(entry: DirectUrlDraftEntry): boolean {
    return directUrlNeedsVideoExtensionWarning(entry);
  }

  protected effectiveExtension(entry: DirectUrlDraftEntry): string | null {
    return getEffectiveDirectUrlExtension(entry);
  }

  protected onUrlsTextChange(text: string): void {
    this.rawUrlsText.set(text);
    this.probeError.set(null);
    const prevByUrl = new Map<string, DirectUrlDraftEntry>();
    for (const prev of this.entries()) {
      prevByUrl.set(`${prev.explicitLabel ?? ''}|${prev.url}`, prev);
    }

    const parsed = parseDirectUrlLines(text);
    this.parseErrors.set(parsed.errors);
    this.entries.set(
      parsed.entries.map((entry) => {
        const prev = prevByUrl.get(`${entry.explicitLabel ?? ''}|${entry.url}`);
        if (!prev) return entry;
        return {
          ...entry,
          filename: prev.probeStatus === 'ok' ? prev.filename : entry.filename,
          extension: prev.probeStatus === 'ok' ? prev.extension : entry.extension,
          extensionOverride: prev.extensionOverride,
          sizeBytes: prev.sizeBytes,
          contentType: prev.contentType,
          probeStatus: prev.probeStatus,
          probeError: prev.probeError,
        };
      }),
    );
  }

  protected setExtensionOverride(id: string, ext: string): void {
    const normalized = ext.trim() || null;
    this.entries.update((list) =>
      list.map((entry) => (entry.id === id ? { ...entry, extensionOverride: normalized } : entry)),
    );
  }

  protected async probeUrls(): Promise<void> {
    const endpoint = this.probeEndpoint();
    const current = this.entries();
    const headerRes = this.parsedHeaders();
    if (!endpoint || current.length === 0 || headerRes.errors.length > 0 || this.probing()) return;

    const seq = ++this.probeSeq;
    const providerIdAtStart = this.provider().id;
    this.probing.set(true);
    this.probeError.set(null);

    try {
      const chunks = chunkProbeUrlItems(current, headerRes.headers);
      const allResults: UrlProbeItemResult[] = [];
      for (const items of chunks) {
        const res = await this.api.post<UrlProbeResponse>(endpoint, { items });
        if (seq !== this.probeSeq || this.provider().id !== providerIdAtStart) return;
        allResults.push(...res.results);
      }
      this.entries.update((list) => applyProbeResultsToDirectEntries(list, allResults));
    } catch (err) {
      if (seq !== this.probeSeq || this.provider().id !== providerIdAtStart) return;
      this.probeError.set(err instanceof ApiError ? err.message : 'Unable to probe URLs.');
    } finally {
      if (seq === this.probeSeq && this.provider().id === providerIdAtStart) {
        this.probing.set(false);
      }
    }
  }

  protected proceed(): void {
    if (!this.canProceed()) return;
    const candidates = buildDirectUrlCandidates(this.entries(), {
      headers: this.parsedHeaders().headers,
      skipRedirectResolve: this.skipRedirectResolve(),
      providerId: this.provider().id,
    });
    this.proceedToMapper.emit(candidates);
  }
}
