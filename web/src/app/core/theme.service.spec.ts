import '@angular/compiler';
import { DOCUMENT } from '@angular/common';
import { Injector, runInInjectionContext } from '@angular/core';
import { afterEach, describe, expect, it } from 'bun:test';
import {
  DARK_THEME_COLOR,
  LIGHT_THEME_COLOR,
  THEME_STORAGE_KEY,
  ThemeService,
} from './theme.service';

describe('ThemeService', () => {
  const originalLocalStorage = globalThis.localStorage;

  afterEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      value: originalLocalStorage,
      configurable: true,
      writable: true,
    });
  });

  function setupEnv(initialStorage: Record<string, string> = {}) {
    const store = new Map<string, string>(Object.entries(initialStorage));
    const mockStorage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, val: string) => {
        store.set(key, val);
      },
    };
    Object.defineProperty(globalThis, 'localStorage', {
      value: mockStorage,
      configurable: true,
      writable: true,
    });

    const classes = new Set<string>();
    const metaAttrs: Record<string, string> = { content: DARK_THEME_COLOR };
    const mockMeta = {
      setAttribute: (name: string, value: string) => {
        metaAttrs[name] = value;
      },
    };
    const mockDoc = {
      documentElement: {
        classList: {
          toggle: (cls: string, force?: boolean) => {
            if (force) classes.add(cls);
            else classes.delete(cls);
          },
        },
      },
      getElementById: (id: string) => (id === 'meta-theme-color' ? mockMeta : null),
      querySelector: () => mockMeta,
    };

    const injector = Injector.create({
      providers: [{ provide: DOCUMENT, useValue: mockDoc }],
    });

    const service = runInInjectionContext(injector, () => new ThemeService());
    return { service, classes, metaAttrs, store };
  }

  it('defaults to Midnight Slate dark mode and syncs meta theme-color', () => {
    const { service, classes, metaAttrs } = setupEnv();
    expect(service.mode()).toBe('dark');
    expect(service.isDark()).toBe(true);
    expect(classes.has('dark')).toBe(true);
    expect(metaAttrs['content']).toBe(DARK_THEME_COLOR);
  });

  it('toggles between dark and light mode, persists choice, and syncs meta theme-color', () => {
    const { service, classes, metaAttrs, store } = setupEnv();

    service.toggle();
    expect(service.mode()).toBe('light');
    expect(service.isDark()).toBe(false);
    expect(classes.has('dark')).toBe(false);
    expect(metaAttrs['content']).toBe(LIGHT_THEME_COLOR);
    expect(store.get(THEME_STORAGE_KEY)).toBe('light');

    service.toggle();
    expect(service.mode()).toBe('dark');
    expect(classes.has('dark')).toBe(true);
    expect(metaAttrs['content']).toBe(DARK_THEME_COLOR);
    expect(store.get(THEME_STORAGE_KEY)).toBe('dark');
  });

  it('restores persisted light theme on initialization', () => {
    const { service, classes, metaAttrs } = setupEnv({ [THEME_STORAGE_KEY]: 'light' });
    expect(service.mode()).toBe('light');
    expect(classes.has('dark')).toBe(false);
    expect(metaAttrs['content']).toBe(LIGHT_THEME_COLOR);
  });
});
