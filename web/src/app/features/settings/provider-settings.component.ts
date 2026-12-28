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
  lucideCheckCircle2,
  lucideCloud,
  lucideFolder,
  lucideGauge,
  lucideGlobe,
  lucideHardDrive,
  lucideLink2,
  lucideSparkles,
  lucideTrash2,
} from '@ng-icons/lucide';
import { HlmAlert, HlmAlertDescription, HlmAlertTitle } from '@spartan-ng/helm/alert';
import { HlmBadge } from '@spartan-ng/helm/badge';
import { HlmButton } from '@spartan-ng/helm/button';
import { HlmCard } from '@spartan-ng/helm/card';
import { HlmInput } from '@spartan-ng/helm/input';
import { HlmSwitch } from '@spartan-ng/helm/switch';
import { ApiError, ApiService } from '../../core/api.service';
import type {
  FulfillmentProviderDTO,
  ProviderConfigFieldSchema,
  ProviderGlobalLimitsDTO,
  ProviderTestResult,
  UpdateProviderResponse,
} from '../../core/models';
import {
  type ProviderFormDraft,
  type ProviderPerFileSpeedMode,
  buildProviderTestPayload,
  buildProviderUpdatePayload,
  canTestProviderDraft,
  createProviderFormDraft,
  formatSpeedRateDisplay,
  getProviderStatusBadge,
  isProviderFieldSensitive,
  validateProviderDraft,
  validateProviderTestDraft,
} from '../../core/provider-settings.utils';
import {
  MAX_DOWNLOADER_CONCURRENCY,
  MIN_DOWNLOADER_CONCURRENCY,
  type SpeedLimitUnit,
} from '../../core/settings-payload';
import { ToastService } from '../../core/toast.service';

@Component({
  selector: 'app-provider-settings',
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
    NgIcon,
  ],
  viewProviders: [
    provideIcons({
      lucideAlertCircle,
      lucideCheckCircle2,
      lucideCloud,
      lucideFolder,
      lucideGauge,
      lucideGlobe,
      lucideHardDrive,
      lucideLink2,
      lucideSparkles,
      lucideTrash2,
    }),
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section
      hlmCard
      tabindex="-1"
      [id]="'provider-card-' + provider().id"
      class="gap-5 p-5 transition-shadow focus:outline-none"
      [class.ring-2]="highlighted()"
      [class.ring-cyan-500/70]="highlighted()"
    >
      <!-- Provider Header & Enable Toggle -->
      <div class="flex flex-wrap items-start justify-between gap-4">
        <div class="min-w-0 flex-1 space-y-1">
          <div class="flex flex-wrap items-center gap-2">
            <span
              class="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border"
              [class]="accentIconClasses()"
            >
              <ng-icon [name]="providerIconName()" size="15" />
            </span>
            <h2 class="text-base font-semibold text-foreground">{{ provider().displayName }}</h2>
            <span
              hlmBadge
              variant="secondary"
              class="font-mono text-[10px]"
              [class]="statusBadgeClasses()"
            >
              {{ statusBadge().label }}
            </span>
          </div>
          <p class="text-xs text-muted-foreground">
            {{ provider().description }}
          </p>
        </div>

        <div class="flex shrink-0 items-center gap-2.5 rounded-xl border border-border bg-muted/30 px-3.5 py-2">
          <span class="text-xs font-medium text-foreground">
            {{ draft().enabled ? 'Enabled' : 'Disabled' }}
          </span>
          <hlm-switch
            [attr.aria-label]="'Enable ' + provider().displayName"
            [checked]="draft().enabled"
            (checkedChange)="onEnabledChange($event)"
          />
        </div>
      </div>

      @if (error()) {
        <div hlmAlert variant="destructive">
          <ng-icon name="lucideAlertCircle" size="16" />
          <p hlmAlertDescription class="text-xs">{{ error() }}</p>
        </div>
      }

      <!-- Schema-Driven Config Fields -->
      @if (provider().configSchema.length === 0) {
        <div class="rounded-xl border border-dashed border-border bg-muted/20 px-4 py-3 text-xs text-muted-foreground">
          No credentials or connection settings required for {{ provider().displayName }}. Toggle availability above or configure per-provider download limits below.
        </div>
      } @else {
        <div class="space-y-4">
          @for (field of provider().configSchema; track field.key) {
            @if (isSensitive(field)) {
              <!-- Write-Only Sensitive Field (orthogonal to field.type) -->
              <div class="space-y-2">
                <div class="flex flex-wrap items-center gap-2">
                  <label
                    [for]="fieldInputId(field.key)"
                    class="text-xs font-medium text-foreground"
                  >
                    {{ field.label }}
                  </label>
                  @if (secretState(field.key).hasValue) {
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

                @if (secretState(field.key).hasValue && secretState(field.key).hint) {
                  <p class="text-xs text-muted-foreground">
                    Configured:
                    <code class="rounded bg-muted px-1.5 py-0.5 font-mono text-foreground">
                      {{ secretState(field.key).hint }}
                    </code>
                    — stored value is write-only and never returned to the browser.
                  </p>
                }

                <input
                  hlmInput
                  [id]="fieldInputId(field.key)"
                  type="password"
                  autocomplete="off"
                  class="w-full font-mono text-xs"
                  [attr.maxlength]="field.maxLength ?? null"
                  [placeholder]="secretPlaceholder(field)"
                  [disabled]="isClearConfirmed(field.key)"
                  [value]="stringValue(field.key)"
                  (input)="onTextFieldInput(field.key, asInputValue($event))"
                />

                @if (field.helpText) {
                  <p class="text-[11px] text-muted-foreground">{{ field.helpText }}</p>
                }

                @if (secretState(field.key).hasValue) {
                  @if (isClearConfirmed(field.key)) {
                    <div class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                      <span>Stored {{ field.label }} will be permanently cleared when you save.</span>
                      <button
                        hlmBtn
                        type="button"
                        variant="ghost"
                        size="xs"
                        (click)="cancelClearSecret(field.key)"
                      >
                        Undo
                      </button>
                    </div>
                  } @else if (isClearPendingConfirm(field.key)) {
                    <div class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
                      <span>Clear stored {{ field.label }} on save?</span>
                      <div class="flex items-center gap-1.5">
                        <button
                          hlmBtn
                          type="button"
                          variant="destructive"
                          size="xs"
                          (click)="confirmClearSecret(field.key)"
                        >
                          Confirm Clear
                        </button>
                        <button
                          hlmBtn
                          type="button"
                          variant="outline"
                          size="xs"
                          (click)="cancelClearSecret(field.key)"
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  } @else {
                    <div class="pt-0.5">
                      <button
                        hlmBtn
                        type="button"
                        variant="outline"
                        size="xs"
                        (click)="requestClearSecret(field.key)"
                      >
                        <ng-icon name="lucideTrash2" size="12" />
                        Clear stored {{ field.label }}
                      </button>
                    </div>
                  }
                }
              </div>
            } @else if (field.type === 'boolean') {
              <div class="flex items-center justify-between gap-4 rounded-xl border border-border bg-muted/30 px-4 py-3">
                <div class="min-w-0">
                  <div class="text-sm font-medium text-foreground">{{ field.label }}</div>
                  @if (field.helpText) {
                    <p class="text-xs text-muted-foreground">{{ field.helpText }}</p>
                  }
                </div>
                <hlm-switch
                  [attr.aria-label]="field.label"
                  [checked]="booleanValue(field.key)"
                  (checkedChange)="onBooleanFieldChange(field.key, $event)"
                />
              </div>
            } @else if (field.type === 'select') {
              <div class="space-y-2.5 rounded-xl border border-border bg-muted/20 p-4">
                <div class="space-y-0.5">
                  <div class="text-xs font-semibold text-foreground">{{ field.label }}</div>
                  @if (field.helpText) {
                    <p class="text-[11px] text-muted-foreground">{{ field.helpText }}</p>
                  }
                </div>
                <div
                  class="grid gap-2.5 sm:grid-cols-2"
                  role="radiogroup"
                  [attr.aria-label]="field.label"
                >
                  @for (opt of field.options ?? []; track opt.value) {
                    <label
                      class="flex cursor-pointer items-start gap-2.5 rounded-xl border px-3.5 py-3 transition-colors"
                      [class]="
                        stringValue(field.key) === opt.value
                          ? 'border-cyan-500/60 bg-cyan-500/10'
                          : 'border-border bg-background/60 hover:bg-muted/40'
                      "
                    >
                      <input
                        type="radio"
                        class="mt-0.5 h-4 w-4 border-border accent-cyan-500"
                        [name]="fieldInputId(field.key)"
                        [value]="opt.value"
                        [checked]="stringValue(field.key) === opt.value"
                        (change)="onSelectFieldChange(field.key, opt.value)"
                      />
                      <div class="min-w-0 space-y-0.5">
                        <div class="text-xs font-semibold text-foreground">{{ opt.label }}</div>
                        @if (opt.description) {
                          <p class="text-[11px] text-muted-foreground">{{ opt.description }}</p>
                        }
                      </div>
                    </label>
                  }
                </div>
              </div>
            } @else if (field.type === 'number') {
              <div class="space-y-1.5">
                <label
                  [for]="fieldInputId(field.key)"
                  class="block text-xs font-medium text-foreground"
                >
                  {{ field.label }}
                </label>
                <input
                  hlmInput
                  [id]="fieldInputId(field.key)"
                  type="number"
                  class="w-full font-mono text-xs"
                  [placeholder]="field.placeholder ?? ''"
                  [value]="stringValue(field.key)"
                  (input)="onTextFieldInput(field.key, asInputValue($event))"
                />
                @if (field.helpText) {
                  <p class="text-[11px] text-muted-foreground">{{ field.helpText }}</p>
                }
              </div>
            } @else {
              <!-- url or text -->
              <div class="space-y-1.5">
                <label
                  [for]="fieldInputId(field.key)"
                  class="block text-xs font-medium text-foreground"
                >
                  {{ field.label }}
                </label>
                <input
                  hlmInput
                  [id]="fieldInputId(field.key)"
                  [type]="field.type === 'url' ? 'url' : 'text'"
                  autocomplete="off"
                  class="w-full font-mono text-xs"
                  [attr.maxlength]="field.maxLength ?? null"
                  [placeholder]="field.placeholder ?? ''"
                  [value]="stringValue(field.key)"
                  (input)="onTextFieldInput(field.key, asInputValue($event))"
                />
                @if (field.helpText) {
                  <p class="text-[11px] text-muted-foreground">{{ field.helpText }}</p>
                }
              </div>
            }
          }
        </div>
      }

      <!-- Per-Provider Download Limits -->
      <div class="space-y-4 rounded-xl border border-border bg-muted/20 p-4">
        <div class="space-y-1">
          <div class="flex flex-wrap items-center gap-2">
            <ng-icon name="lucideGauge" size="15" class="text-muted-foreground" />
            <h3 class="text-sm font-semibold text-foreground">Download Limits</h3>
            <span hlmBadge variant="secondary" class="font-mono text-[10px]">
              PER-PROVIDER OVERRIDES
            </span>
          </div>
          <p class="text-xs text-muted-foreground">
            Leave blank or unlimited to inherit defaults. <strong>Global Totals</strong> in Downloader Engine always act as the hard ceiling across all providers.
          </p>
          @if (globalLimits(); as g) {
            <p class="font-mono text-[11px] text-muted-foreground">
              Global ceiling: Max {{ g.maxConcurrentDownloads }} active · Total
              {{ formatSpeedRate(g.downloadSpeedLimit) }} · Per-file
              {{ formatSpeedRate(g.downloadPerFileSpeedLimit) }} · Split {{ g.downloadSplit }}
            </p>
          }
        </div>

        <div class="grid gap-4 sm:grid-cols-2">
          <!-- Max Concurrent Downloads -->
          <div class="space-y-1.5">
            <label
              [for]="provider().id + '-limit-concurrent'"
              class="block text-xs font-medium text-foreground"
            >
              Max Concurrent Downloads ({{ minConcurrency }}–{{ maxConcurrency }}, blank = inherit)
            </label>
            <input
              hlmInput
              [id]="provider().id + '-limit-concurrent'"
              type="number"
              [min]="minConcurrency"
              [max]="maxConcurrency"
              step="1"
              placeholder="Inherit global"
              class="w-full font-mono text-xs"
              [value]="draft().limits.maxConcurrentDownloadsInput"
              (input)="onMaxConcurrentInput(asInputValue($event))"
            />
          </div>

          <!-- Connections / Split -->
          <div class="space-y-1.5">
            <label
              [for]="provider().id + '-limit-split'"
              class="block text-xs font-medium text-foreground"
            >
              Connections / Split ({{ minConcurrency }}–{{ maxConcurrency }}, blank = inherit)
            </label>
            <input
              hlmInput
              [id]="provider().id + '-limit-split'"
              type="number"
              [min]="minConcurrency"
              [max]="maxConcurrency"
              step="1"
              placeholder="Inherit global"
              class="w-full font-mono text-xs"
              [value]="draft().limits.splitInput"
              (input)="onSplitInput(asInputValue($event))"
            />
          </div>

          <!-- Provider Total Speed Limit -->
          <div class="space-y-1.5">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <label
                [for]="provider().id + '-limit-total-speed'"
                class="text-xs font-medium text-foreground"
              >
                Provider Total Speed Limit (0 = Unlimited)
              </label>
              <span hlmBadge variant="secondary" class="font-mono text-[10px]">
                {{
                  draft().limits.maxSpeedValue > 0
                    ? draft().limits.maxSpeedValue +
                      (draft().limits.maxSpeedUnit === 'M' ? ' MB/s' : ' KB/s')
                    : 'UNLIMITED'
                }}
              </span>
            </div>
            <div class="flex items-center gap-1.5">
              <input
                hlmInput
                [id]="provider().id + '-limit-total-speed'"
                type="number"
                min="0"
                max="100000"
                step="1"
                placeholder="0"
                class="flex-1 font-mono text-xs"
                [value]="draft().limits.maxSpeedValue"
                (input)="onMaxSpeedValueInput(asNonNegInt($event))"
                (blur)="syncNumberInputValue($event, draft().limits.maxSpeedValue)"
              />
              <select
                [attr.aria-label]="provider().displayName + ' total speed limit unit'"
                class="h-9 rounded-md border border-input bg-background px-2 font-mono text-xs text-foreground"
                [value]="draft().limits.maxSpeedUnit"
                (change)="onMaxSpeedUnitChange($any($event.target).value)"
              >
                <option value="M">MB/s</option>
                <option value="K">KB/s</option>
              </select>
            </div>
            <p class="text-[11px] text-muted-foreground">
              Divided evenly across active downloads from this provider.
            </p>
          </div>

          <!-- Per-File Speed Limit Override -->
          <div class="space-y-1.5">
            <label
              [for]="provider().id + '-limit-per-file-mode'"
              class="block text-xs font-medium text-foreground"
            >
              Per-File Speed Limit Override
            </label>
            <div class="flex flex-wrap items-center gap-1.5">
              <select
                [id]="provider().id + '-limit-per-file-mode'"
                class="h-9 rounded-md border border-input bg-background px-2.5 text-xs text-foreground"
                [value]="draft().limits.perFileSpeedMode"
                (change)="onPerFileSpeedModeChange($any($event.target).value)"
              >
                <option value="inherit">Inherit Global</option>
                <option value="unlimited">Unlimited (override)</option>
                <option value="custom">Custom Cap</option>
              </select>

              @if (draft().limits.perFileSpeedMode === 'custom') {
                <input
                  hlmInput
                  [id]="provider().id + '-limit-per-file-value'"
                  type="number"
                  min="1"
                  max="100000"
                  step="1"
                  placeholder="10"
                  [attr.aria-label]="provider().displayName + ' per-file speed limit value'"
                  class="w-24 font-mono text-xs"
                  [value]="draft().limits.perFileSpeedValue"
                  (input)="onPerFileSpeedValueInput(asNonNegInt($event))"
                  (blur)="syncNumberInputValue($event, draft().limits.perFileSpeedValue)"
                />
                <select
                  [attr.aria-label]="provider().displayName + ' per-file speed limit unit'"
                  class="h-9 rounded-md border border-input bg-background px-2 font-mono text-xs text-foreground"
                  [value]="draft().limits.perFileSpeedUnit"
                  (change)="onPerFileSpeedUnitChange($any($event.target).value)"
                >
                  <option value="M">MB/s</option>
                  <option value="K">KB/s</option>
                </select>
              }
            </div>
            <p class="text-[11px] text-muted-foreground">
              Choose Unlimited to bypass the global per-file cap while still respecting provider and global totals.
            </p>
          </div>
        </div>
      </div>

      <!-- Connection Test Result -->
      @if (testResult(); as result) {
        @if (result.ok) {
          <div hlmAlert class="border-emerald-500/40 bg-emerald-500/10">
            <ng-icon name="lucideCheckCircle2" size="16" class="text-emerald-500" />
            <h3 hlmAlertTitle>{{ result.message || 'Connection verified' }}</h3>
            <div hlmAlertDescription class="space-y-2 text-xs">
              @if (result.details && result.details.length > 0) {
                <div class="flex flex-wrap gap-x-4 gap-y-1">
                  @for (detail of result.details; track detail.label) {
                    <span>
                      <span class="text-muted-foreground">{{ detail.label }}:</span>
                      <span class="ml-1 font-mono text-foreground">{{ detail.value }}</span>
                    </span>
                  }
                </div>
              }
              @if (result.items && result.items.length > 0) {
                <div class="flex flex-wrap gap-1.5 pt-0.5">
                  @for (item of result.items; track item.path) {
                    <span
                      hlmBadge
                      variant="secondary"
                      class="inline-flex items-center gap-1.5 bg-background/70 px-2.5 py-1 font-mono text-[11px] text-foreground"
                    >
                      <ng-icon name="lucideHardDrive" size="12" class="text-emerald-500" />
                      <span>{{ item.path }}</span>
                    </span>
                  }
                </div>
              }
            </div>
          </div>
        } @else {
          <div hlmAlert variant="destructive">
            <ng-icon name="lucideAlertCircle" size="16" />
            <h3 hlmAlertTitle>{{ provider().displayName }} test failed</h3>
            <p hlmAlertDescription class="text-xs">
              {{ result.error || 'Connection test failed.' }}
            </p>
          </div>
        }
      }

      <!-- Actions -->
      <div class="flex flex-wrap items-center gap-2 pt-1">
        <button hlmBtn type="button" [disabled]="saving()" (click)="save()">
          {{ saving() ? 'Saving…' : 'Save ' + provider().displayName }}
        </button>

        @if (provider().supportsTest) {
          <button
            hlmBtn
            type="button"
            variant="outline"
            [disabled]="testing() || !canTest()"
            (click)="testConnection()"
          >
            {{ testing() ? 'Testing…' : 'Test Connection' }}
          </button>
          <span class="text-[11px] text-muted-foreground">
            Tests your unsaved inputs (or saved secrets if blank) without saving.
          </span>
        }
      </div>
    </section>
  `,
})
export class ProviderSettingsComponent {
  private readonly api = inject(ApiService);
  private readonly toast = inject(ToastService);

  public readonly provider = input.required<FulfillmentProviderDTO>();
  public readonly globalLimits = input<ProviderGlobalLimitsDTO | null>(null);
  public readonly highlighted = input<boolean>(false);
  public readonly providerUpdated = output<FulfillmentProviderDTO>();

  protected readonly minConcurrency = MIN_DOWNLOADER_CONCURRENCY;
  protected readonly maxConcurrency = MAX_DOWNLOADER_CONCURRENCY;

  protected readonly draft = signal<ProviderFormDraft>({
    enabled: false,
    values: {},
    clearSecrets: {},
    limits: {
      maxConcurrentDownloadsInput: '',
      maxSpeedValue: 0,
      maxSpeedUnit: 'M',
      perFileSpeedMode: 'inherit',
      perFileSpeedValue: 0,
      perFileSpeedUnit: 'M',
      splitInput: '',
    },
  });
  protected readonly pendingClearConfirm = signal<Record<string, boolean>>({});
  protected readonly error = signal<string | null>(null);
  protected readonly saving = signal<boolean>(false);
  protected readonly testing = signal<boolean>(false);
  protected readonly testResult = signal<ProviderTestResult | null>(null);

  private lastHydratedProviderId: string | null = null;

  protected readonly statusBadge = computed(() => getProviderStatusBadge(this.provider()));
  protected readonly canTest = computed(() => canTestProviderDraft(this.provider(), this.draft()));

  protected readonly providerIconName = computed(() => {
    switch (this.provider().icon) {
      case 'sparkles':
        return 'lucideSparkles';
      case 'cloud':
        return 'lucideCloud';
      case 'link':
        return 'lucideLink2';
      case 'folder':
        return 'lucideFolder';
      default:
        return 'lucideGlobe';
    }
  });

  protected readonly accentIconClasses = computed(() => {
    switch (this.provider().accentToken) {
      case 'teal':
        return 'border-teal-500/30 bg-teal-500/10 text-teal-600 dark:text-teal-400';
      case 'amber':
        return 'border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400';
      case 'indigo':
        return 'border-indigo-500/30 bg-indigo-500/10 text-indigo-600 dark:text-indigo-400';
      default:
        return 'border-cyan-500/30 bg-cyan-500/10 text-cyan-600 dark:text-cyan-400';
    }
  });

  protected readonly statusBadgeClasses = computed(() => {
    const tone = this.statusBadge().tone;
    if (tone === 'configured') {
      return 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400';
    }
    if (tone === 'needs_setup') {
      return 'bg-amber-500/15 text-amber-700 dark:text-amber-300';
    }
    return '';
  });

  constructor() {
    effect(() => {
      const current = this.provider();
      untracked(() => this.hydrateFromProvider(current));
    });
  }

  protected hydrateFromProvider(provider: FulfillmentProviderDTO): void {
    const providerChanged = this.lastHydratedProviderId !== provider.id;
    this.lastHydratedProviderId = provider.id;
    this.draft.set(createProviderFormDraft(provider));
    this.pendingClearConfirm.set({});
    this.error.set(null);
    if (providerChanged) {
      this.testResult.set(null);
    }
  }

  protected isSensitive(field: ProviderConfigFieldSchema): boolean {
    return isProviderFieldSensitive(field);
  }

  protected fieldInputId(key: string): string {
    return `provider-${this.provider().id}-${key}`;
  }

  protected secretState(key: string): { hasValue: boolean; hint?: string | null } {
    return this.provider().secretFields[key] ?? { hasValue: false, hint: null };
  }

  protected secretPlaceholder(field: ProviderConfigFieldSchema): string {
    if (this.secretState(field.key).hasValue) {
      return `Leave blank to keep stored ${field.label.toLowerCase()}`;
    }
    return field.placeholder ?? '';
  }

  protected stringValue(key: string): string {
    const val = this.draft().values[key];
    return typeof val === 'string' ? val : '';
  }

  protected booleanValue(key: string): boolean {
    return this.draft().values[key] === true;
  }

  protected isClearPendingConfirm(key: string): boolean {
    return this.pendingClearConfirm()[key] === true;
  }

  protected isClearConfirmed(key: string): boolean {
    return this.draft().clearSecrets[key] === true;
  }

  protected formatSpeedRate(raw: string | null | undefined): string {
    return formatSpeedRateDisplay(raw);
  }

  protected onEnabledChange(enabled: boolean): void {
    this.draft.update((d) => ({ ...d, enabled }));
    this.error.set(null);
  }

  protected onTextFieldInput(key: string, value: string): void {
    this.draft.update((d) => {
      const nextClear =
        value.trim().length > 0 && d.clearSecrets[key]
          ? { ...d.clearSecrets, [key]: false }
          : d.clearSecrets;
      return {
        ...d,
        values: { ...d.values, [key]: value },
        clearSecrets: nextClear,
      };
    });
    if (value.trim().length > 0 && this.pendingClearConfirm()[key]) {
      this.pendingClearConfirm.update((m) => ({ ...m, [key]: false }));
    }
    this.error.set(null);
    this.testResult.set(null);
  }

  protected onBooleanFieldChange(key: string, value: boolean): void {
    this.draft.update((d) => ({
      ...d,
      values: { ...d.values, [key]: value },
    }));
    this.error.set(null);
  }

  protected onSelectFieldChange(key: string, value: string): void {
    this.draft.update((d) => ({
      ...d,
      values: { ...d.values, [key]: value },
    }));
    this.error.set(null);
    this.testResult.set(null);
  }

  protected requestClearSecret(key: string): void {
    this.pendingClearConfirm.update((m) => ({ ...m, [key]: true }));
    this.error.set(null);
  }

  protected confirmClearSecret(key: string): void {
    this.pendingClearConfirm.update((m) => ({ ...m, [key]: false }));
    this.draft.update((d) => ({
      ...d,
      values: { ...d.values, [key]: '' },
      clearSecrets: { ...d.clearSecrets, [key]: true },
    }));
    this.error.set(null);
    this.testResult.set(null);
  }

  protected cancelClearSecret(key: string): void {
    this.pendingClearConfirm.update((m) => ({ ...m, [key]: false }));
    this.draft.update((d) => ({
      ...d,
      clearSecrets: { ...d.clearSecrets, [key]: false },
    }));
    this.error.set(null);
    this.testResult.set(null);
  }

  protected onMaxConcurrentInput(value: string): void {
    this.draft.update((d) => ({
      ...d,
      limits: { ...d.limits, maxConcurrentDownloadsInput: value },
    }));
    this.error.set(null);
  }

  protected onSplitInput(value: string): void {
    this.draft.update((d) => ({
      ...d,
      limits: { ...d.limits, splitInput: value },
    }));
    this.error.set(null);
  }

  protected onMaxSpeedValueInput(value: number): void {
    this.draft.update((d) => ({
      ...d,
      limits: { ...d.limits, maxSpeedValue: value },
    }));
    this.error.set(null);
  }

  protected onMaxSpeedUnitChange(unit: string): void {
    const normalized: SpeedLimitUnit = unit === 'K' ? 'K' : 'M';
    this.draft.update((d) => ({
      ...d,
      limits: { ...d.limits, maxSpeedUnit: normalized },
    }));
    this.error.set(null);
  }

  protected onPerFileSpeedModeChange(mode: string): void {
    const normalized: ProviderPerFileSpeedMode =
      mode === 'unlimited' || mode === 'custom' ? mode : 'inherit';
    this.draft.update((d) => ({
      ...d,
      limits: { ...d.limits, perFileSpeedMode: normalized },
    }));
    this.error.set(null);
  }

  protected onPerFileSpeedValueInput(value: number): void {
    this.draft.update((d) => ({
      ...d,
      limits: { ...d.limits, perFileSpeedValue: value },
    }));
    this.error.set(null);
  }

  protected onPerFileSpeedUnitChange(unit: string): void {
    const normalized: SpeedLimitUnit = unit === 'K' ? 'K' : 'M';
    this.draft.update((d) => ({
      ...d,
      limits: { ...d.limits, perFileSpeedUnit: normalized },
    }));
    this.error.set(null);
  }

  protected async save(): Promise<void> {
    this.error.set(null);
    const provider = this.provider();
    const currentDraft = this.draft();

    const validationError = validateProviderDraft(provider, currentDraft);
    if (validationError) {
      this.error.set(validationError);
      return;
    }

    this.saving.set(true);
    try {
      const payload = buildProviderUpdatePayload(provider, currentDraft);
      const res = await this.api.put<UpdateProviderResponse>(
        `/api/providers/${encodeURIComponent(provider.id)}`,
        payload,
      );
      this.hydrateFromProvider(res.provider);
      this.providerUpdated.emit(res.provider);
      this.toast.success(`${res.provider.displayName} settings saved`);
    } catch (err) {
      const msg =
        err instanceof ApiError
          ? err.message
          : `Failed to save ${provider.displayName} settings.`;
      this.error.set(msg);
      this.toast.error(msg);
    } finally {
      this.saving.set(false);
    }
  }

  protected async testConnection(): Promise<void> {
    this.error.set(null);
    this.testResult.set(null);
    const provider = this.provider();
    const currentDraft = this.draft();

    const validationError = validateProviderTestDraft(provider, currentDraft);
    if (validationError) {
      this.error.set(validationError);
      return;
    }

    this.testing.set(true);
    try {
      const endpoint =
        provider.endpoints.test?.trim() ||
        `/api/providers/${encodeURIComponent(provider.id)}/test`;
      const payload = buildProviderTestPayload(provider, currentDraft);
      const res = await this.api.post<ProviderTestResult>(endpoint, payload);
      this.testResult.set(res);
    } catch (err) {
      this.testResult.set({
        ok: false,
        error:
          err instanceof ApiError
            ? err.message
            : `${provider.displayName} connection test failed.`,
      });
    } finally {
      this.testing.set(false);
    }
  }

  protected asInputValue(event: Event): string {
    return (event.target as HTMLInputElement).value;
  }

  protected asNonNegInt(event: Event): number {
    const raw = (event.target as HTMLInputElement).value.trim();
    if (!raw) return 0;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed > 0 ? Math.min(100_000, parsed) : 0;
  }

  protected syncNumberInputValue(event: Event, value: number): void {
    (event.target as HTMLInputElement).value = String(value);
  }
}
