import { Injectable, signal } from '@angular/core';
import type { ToastMessage, ToastVariant } from './models';

@Injectable({ providedIn: 'root' })
export class ToastService {
  private nextId = 1;
  private readonly timers = new Map<number, ReturnType<typeof setTimeout>>();

  readonly toasts = signal<ToastMessage[]>([]);

  show(
    message: string,
    variant: ToastVariant = 'default',
    options?: { detail?: string; durationMs?: number },
  ): number {
    const id = this.nextId++;
    const durationMs = options?.durationMs ?? (variant === 'error' ? 5500 : 3800);

    this.toasts.update((list) => [...list.slice(-3), { id, message, detail: options?.detail, variant }]);

    if (durationMs > 0) {
      const timer = setTimeout(() => {
        this.dismiss(id);
      }, durationMs);
      this.timers.set(id, timer);
    }

    return id;
  }

  success(message: string, detail?: string): number {
    return this.show(message, 'success', { detail });
  }

  error(message: string, detail?: string): number {
    return this.show(message, 'error', { detail });
  }

  warning(message: string, detail?: string): number {
    return this.show(message, 'warning', { detail });
  }

  info(message: string, detail?: string): number {
    return this.show(message, 'default', { detail });
  }

  dismiss(id: number): void {
    const timer = this.timers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(id);
    }
    this.toasts.update((list) => list.filter((item) => item.id !== id));
  }
}
