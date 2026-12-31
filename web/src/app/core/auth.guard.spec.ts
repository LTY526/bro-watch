import '@angular/compiler';
import { Injector, computed, runInInjectionContext, signal } from '@angular/core';
import {
  type ActivatedRouteSnapshot,
  type CanActivateFn,
  Router,
  type RouterStateSnapshot,
  UrlTree,
} from '@angular/router';
import { describe, expect, it } from 'bun:test';
import { adminGuard, authGuard, guestGuard, noSetupGuard, setupGuard } from './auth.guard';
import { AuthService } from './auth.service';
import type { AuthUser } from './models';

interface MockAuthOptions {
  needsSetup: boolean;
  user: AuthUser | null;
}

function runGuard(guard: CanActivateFn, options: MockAuthOptions): Promise<unknown> {
  const userSig = signal<AuthUser | null>(options.user);
  const needsSetupSig = signal<boolean>(options.needsSetup);
  let bootstrapCalls = 0;

  const mockAuth = {
    user: userSig,
    needsSetup: needsSetupSig,
    isAuthenticated: computed(() => userSig() !== null),
    isAdmin: computed(() => userSig()?.role === 'admin'),
    bootstrap: async () => {
      bootstrapCalls += 1;
    },
  };

  const mockRouter = {
    createUrlTree: (commands: string[]) =>
      ({ __redirect: commands.join('/') }) as unknown as UrlTree,
  };

  const injector = Injector.create({
    providers: [
      { provide: AuthService, useValue: mockAuth },
      { provide: Router, useValue: mockRouter },
    ],
  });

  const route = {} as ActivatedRouteSnapshot;
  const state = {} as RouterStateSnapshot;

  return Promise.resolve(runInInjectionContext(injector, () => guard(route, state))).then(
    (result) => {
      expect(bootstrapCalls).toBe(1);
      return result;
    },
  );
}

describe('Functional Auth & Role Guards', () => {
  it('redirects to /setup across protected and login routes when DB needs setup', async () => {
    const opts: MockAuthOptions = { needsSetup: true, user: null };

    expect(await runGuard(setupGuard, opts)).toEqual({ __redirect: '/setup' });
    expect(await runGuard(guestGuard, opts)).toEqual({ __redirect: '/setup' });
    expect(await runGuard(authGuard, opts)).toEqual({ __redirect: '/setup' });
    expect(await runGuard(adminGuard, opts)).toEqual({ __redirect: '/setup' });
    expect(await runGuard(noSetupGuard, opts)).toBe(true);
  });

  it('blocks /setup and redirects unauthenticated users to /login once configured', async () => {
    const opts: MockAuthOptions = { needsSetup: false, user: null };

    expect(await runGuard(setupGuard, opts)).toBe(true);
    expect(await runGuard(noSetupGuard, opts)).toEqual({ __redirect: '/login' });
    expect(await runGuard(guestGuard, opts)).toBe(true);
    expect(await runGuard(authGuard, opts)).toEqual({ __redirect: '/login' });
    expect(await runGuard(adminGuard, opts)).toEqual({ __redirect: '/login' });
  });

  it('allows normal users into authenticated routes but redirects them away from admin routes', async () => {
    const opts: MockAuthOptions = {
      needsSetup: false,
      user: { id: 2, username: 'viewer', role: 'user' },
    };

    expect(await runGuard(noSetupGuard, opts)).toEqual({ __redirect: '/search' });
    expect(await runGuard(guestGuard, opts)).toEqual({ __redirect: '/search' });
    expect(await runGuard(authGuard, opts)).toBe(true);
    expect(await runGuard(adminGuard, opts)).toEqual({ __redirect: '/search' });
  });

  it('allows admin users into both authenticated and admin routes and blocks /setup and /login', async () => {
    const opts: MockAuthOptions = {
      needsSetup: false,
      user: { id: 1, username: 'admin', role: 'admin' },
    };

    expect(await runGuard(noSetupGuard, opts)).toEqual({ __redirect: '/search' });
    expect(await runGuard(guestGuard, opts)).toEqual({ __redirect: '/search' });
    expect(await runGuard(authGuard, opts)).toBe(true);
    expect(await runGuard(adminGuard, opts)).toBe(true);
  });
});
