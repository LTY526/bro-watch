import { DOCUMENT } from '@angular/common';
import { Injectable, computed, inject, signal } from '@angular/core';
import type { ThemeMode } from './models';

export const THEME_STORAGE_KEY = 'bro-watch:theme';
export const DARK_THEME_COLOR = '#0b1120';
export const LIGHT_THEME_COLOR = '#ffffff';

@Injectable({ providedIn: 'root' })
export class ThemeService {
  private readonly document = inject(DOCUMENT);

  readonly mode = signal<ThemeMode>('dark');
  readonly isDark = computed(() => this.mode() === 'dark');

  constructor() {
    const initial = this.readPersistedTheme();
    this.applyTheme(initial, false);
  }

  setMode(mode: ThemeMode): void {
    this.applyTheme(mode, true);
  }

  toggle(): void {
    this.applyTheme(this.mode() === 'dark' ? 'light' : 'dark', true);
  }

  private readPersistedTheme(): ThemeMode {
    try {
      const stored = globalThis.localStorage?.getItem(THEME_STORAGE_KEY);
      if (stored === 'light' || stored === 'dark') {
        return stored;
      }
    } catch {
      // Ignore storage access errors in restricted browsing contexts
    }
    return 'dark';
  }

  private applyTheme(mode: ThemeMode, persist: boolean): void {
    this.mode.set(mode);

    const root = this.document?.documentElement;
    if (root) {
      root.classList.toggle('dark', mode === 'dark');
    }

    const themeColor = mode === 'dark' ? DARK_THEME_COLOR : LIGHT_THEME_COLOR;
    const meta =
      this.document?.getElementById('meta-theme-color') ??
      this.document?.querySelector('meta[name="theme-color"]');
    if (meta) {
      meta.setAttribute('content', themeColor);
    }

    if (persist) {
      try {
        globalThis.localStorage?.setItem(THEME_STORAGE_KEY, mode);
      } catch {
        // Ignore storage write errors
      }
    }
  }
}
