import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { NgIcon, provideIcons } from '@ng-icons/core';
import {
  lucideAlertCircle,
  lucideAlertTriangle,
  lucideCheckCircle2,
  lucideInfo,
  lucideX,
} from '@ng-icons/lucide';
import { HlmButton } from '@spartan-ng/helm/button';
import type { ToastVariant } from '../core/models';
import { ToastService } from '../core/toast.service';

@Component({
  selector: 'app-toaster',
  standalone: true,
  imports: [HlmButton, NgIcon],
  viewProviders: [
    provideIcons({
      lucideCheckCircle2,
      lucideAlertTriangle,
      lucideAlertCircle,
      lucideInfo,
      lucideX,
    }),
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (toast.toasts().length > 0) {
      <div
        class="pointer-events-none fixed inset-x-3 bottom-[calc(1rem+env(safe-area-inset-bottom,0px))] z-50 flex flex-col items-center gap-2 sm:inset-x-auto sm:right-[calc(1.25rem+env(safe-area-inset-right,0px))] sm:bottom-[calc(1.25rem+env(safe-area-inset-bottom,0px))] sm:items-end"
        aria-live="polite"
      >
        @for (item of toast.toasts(); track item.id) {
          <div
            role="status"
            class="pointer-events-auto flex w-full max-w-sm items-start gap-2.5 rounded-xl border bg-card px-3.5 py-3 text-card-foreground shadow-lg"
            [class]="variantBorderClass(item.variant)"
          >
            <ng-icon
              [name]="variantIcon(item.variant)"
              size="17"
              class="mt-0.5 shrink-0"
              [class]="variantIconClass(item.variant)"
            />
            <div class="min-w-0 flex-1">
              <div class="text-sm font-medium leading-snug break-words">{{ item.message }}</div>
              @if (item.detail) {
                <div class="mt-0.5 text-xs text-muted-foreground break-words">{{ item.detail }}</div>
              }
            </div>
            <div class="flex shrink-0 items-center gap-1">
              @if (item.action; as action) {
                <button
                  hlmBtn
                  type="button"
                  variant="outline"
                  size="xs"
                  class="shrink-0 font-semibold"
                  (click)="toast.triggerAction(item.id)"
                >
                  {{ action.label }}
                </button>
              }
              <button
                hlmBtn
                type="button"
                variant="ghost"
                size="icon-xs"
                class="shrink-0 text-muted-foreground"
                aria-label="Dismiss notification"
                (click)="toast.dismiss(item.id)"
              >
                <ng-icon name="lucideX" size="14" />
              </button>
            </div>
          </div>
        }
      </div>
    }
  `,
})
export class ToasterComponent {
  protected readonly toast = inject(ToastService);

  protected variantIcon(variant: ToastVariant): string {
    switch (variant) {
      case 'success':
        return 'lucideCheckCircle2';
      case 'warning':
        return 'lucideAlertTriangle';
      case 'error':
        return 'lucideAlertCircle';
      default:
        return 'lucideInfo';
    }
  }

  protected variantIconClass(variant: ToastVariant): string {
    switch (variant) {
      case 'success':
        return 'text-emerald-500';
      case 'warning':
        return 'text-amber-500';
      case 'error':
        return 'text-destructive';
      default:
        return 'accent-text';
    }
  }

  protected variantBorderClass(variant: ToastVariant): string {
    switch (variant) {
      case 'success':
        return 'border-emerald-500/35';
      case 'warning':
        return 'border-amber-500/40';
      case 'error':
        return 'border-destructive/45';
      default:
        return 'border-border';
    }
  }
}
