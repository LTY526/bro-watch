import { Injectable, signal } from '@angular/core';
import type { QueueSummaryItem } from './models';

/**
 * Shared live queue summary state consumed by the Shell topbar/sidebar badge
 * and slide-over sheet. Downstream download queue services update these signals
 * without coupling directly to layout components.
 */
@Injectable({ providedIn: 'root' })
export class QueueStateService {
  readonly activeCount = signal<number>(0);
  readonly isLive = signal<boolean>(false);
  readonly items = signal<QueueSummaryItem[]>([]);
  readonly sheetOpen = signal<boolean>(false);

  openSheet(): void {
    this.sheetOpen.set(true);
  }

  closeSheet(): void {
    this.sheetOpen.set(false);
  }

  toggleSheet(): void {
    this.sheetOpen.update((open) => !open);
  }

  setSnapshot(items: QueueSummaryItem[], activeCount: number, isLive = true): void {
    this.items.set(items);
    this.activeCount.set(Math.max(0, activeCount));
    this.isLive.set(isLive);
  }

  reset(): void {
    this.items.set([]);
    this.activeCount.set(0);
    this.isLive.set(false);
    this.sheetOpen.set(false);
  }
}
