import '@angular/compiler';
import { Injector, runInInjectionContext } from '@angular/core';
import { describe, expect, it } from 'bun:test';
import { ApiError, ApiService } from './api.service';
import { AuthService } from './auth.service';
import type { AuthUser } from './models';

interface MockApiHandlers {
  get?: (path: string) => Promise<unknown>;
  post?: (path: string, body?: unknown) => Promise<unknown>;
}

function createAuthService(handlers: MockApiHandlers): AuthService {
  const mockApi = {
    get: handlers.get ?? (async () => ({})),
    post: handlers.post ?? (async () => ({})),
  };

  const injector = Injector.create({
    providers: [{ provide: ApiService, useValue: mockApi }],
  });

  return runInInjectionContext(injector, () => new AuthService());
}

describe('AuthService', () => {
  it('sets needsSetup=true and skips /api/auth/me on a fresh database', async () => {
    const calledPaths: string[] = [];
    const auth = createAuthService({
      get: async (path) => {
        calledPaths.push(path);
        if (path === '/api/auth/status') return { needsSetup: true };
        throw new Error(`Unexpected GET ${path}`);
      },
    });

    await auth.bootstrap();

    expect(calledPaths).toEqual(['/api/auth/status']);
    expect(auth.needsSetup()).toBe(true);
    expect(auth.user()).toBeNull();
    expect(auth.isAuthenticated()).toBe(false);
    expect(auth.initialized()).toBe(true);
  });

  it('hydrates authenticated admin user on bootstrap when session cookie is valid', async () => {
    const adminUser: AuthUser = { id: 1, username: 'alex', role: 'admin' };
    const auth = createAuthService({
      get: async (path) => {
        if (path === '/api/auth/status') return { needsSetup: false };
        if (path === '/api/auth/me') return { user: adminUser };
        throw new Error(`Unexpected GET ${path}`);
      },
    });

    await auth.bootstrap();

    expect(auth.needsSetup()).toBe(false);
    expect(auth.user()).toEqual(adminUser);
    expect(auth.isAuthenticated()).toBe(true);
    expect(auth.isAdmin()).toBe(true);
    expect(auth.initialized()).toBe(true);
  });

  it('handles 401 from /api/auth/me cleanly as logged out', async () => {
    const auth = createAuthService({
      get: async (path) => {
        if (path === '/api/auth/status') return { needsSetup: false };
        if (path === '/api/auth/me') throw new ApiError('Unauthorized', 401);
        throw new Error(`Unexpected GET ${path}`);
      },
    });

    await auth.bootstrap();

    expect(auth.needsSetup()).toBe(false);
    expect(auth.user()).toBeNull();
    expect(auth.isAuthenticated()).toBe(false);
    expect(auth.initialized()).toBe(true);
  });

  it('deduplicates concurrent bootstrap calls', async () => {
    let statusCalls = 0;
    const auth = createAuthService({
      get: async (path) => {
        if (path === '/api/auth/status') {
          statusCalls += 1;
          await new Promise((resolve) => setTimeout(resolve, 10));
          return { needsSetup: true };
        }
        return {};
      },
    });

    await Promise.all([auth.bootstrap(), auth.bootstrap(), auth.bootstrap()]);
    expect(statusCalls).toBe(1);
  });

  it('updates state after setup, login, and logout', async () => {
    const calls: { path: string; body?: unknown }[] = [];
    const auth = createAuthService({
      post: async (path, body) => {
        calls.push({ path, body });
        if (path === '/api/auth/setup') {
          return { user: { id: 1, username: 'admin', role: 'admin' } };
        }
        if (path === '/api/auth/login') {
          return { user: { id: 2, username: 'maya', role: 'user' } };
        }
        if (path === '/api/auth/logout') {
          return { ok: true };
        }
        throw new Error(`Unexpected POST ${path}`);
      },
    });

    const created = await auth.setup('  admin  ', 'password123');
    expect(created.role).toBe('admin');
    expect(auth.isAdmin()).toBe(true);
    expect(auth.needsSetup()).toBe(false);
    expect(calls[0]).toEqual({
      path: '/api/auth/setup',
      body: { username: 'admin', password: 'password123' },
    });

    await auth.logout();
    expect(auth.user()).toBeNull();
    expect(auth.isAuthenticated()).toBe(false);

    const signedIn = await auth.login('maya', 'password123');
    expect(signedIn.role).toBe('user');
    expect(auth.isAuthenticated()).toBe(true);
    expect(auth.isAdmin()).toBe(false);
  });

  it('hydrates and resets emailEnabled across bootstrap, setup, login, and logout', async () => {
    const auth = createAuthService({
      get: async (path) => {
        if (path === '/api/auth/status') return { needsSetup: false };
        if (path === '/api/auth/me') {
          return { user: { id: 1, username: 'alex', role: 'admin' }, emailEnabled: false };
        }
        throw new Error(`Unexpected GET ${path}`);
      },
      post: async (path) => {
        if (path === '/api/auth/setup') {
          return { user: { id: 1, username: 'alex', role: 'admin' }, emailEnabled: true };
        }
        if (path === '/api/auth/login') {
          return { user: { id: 2, username: 'maya', role: 'user' }, emailEnabled: false };
        }
        if (path === '/api/auth/logout') {
          return { ok: true };
        }
        throw new Error(`Unexpected POST ${path}`);
      },
    });

    await auth.bootstrap();
    expect(auth.emailEnabled()).toBe(false);

    await auth.setup('alex', 'password123');
    expect(auth.emailEnabled()).toBe(true);

    await auth.login('maya', 'password123');
    expect(auth.emailEnabled()).toBe(false);

    auth.setEmailEnabled(true);
    expect(auth.emailEnabled()).toBe(true);

    await auth.logout();
    expect(auth.emailEnabled()).toBe(false);
  });
});
