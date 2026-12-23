import { inject } from '@angular/core';
import { Router, type CanActivateFn } from '@angular/router';
import { AuthService } from './auth.service';

export const setupGuard: CanActivateFn = async () => {
  const auth = inject(AuthService);
  const router = inject(Router);
  await auth.bootstrap();

  if (auth.needsSetup()) {
    return router.createUrlTree(['/setup']);
  }
  return true;
};

export const noSetupGuard: CanActivateFn = async () => {
  const auth = inject(AuthService);
  const router = inject(Router);
  await auth.bootstrap();

  if (!auth.needsSetup()) {
    return router.createUrlTree([auth.isAuthenticated() ? '/search' : '/login']);
  }
  return true;
};

export const guestGuard: CanActivateFn = async () => {
  const auth = inject(AuthService);
  const router = inject(Router);
  await auth.bootstrap();

  if (auth.needsSetup()) {
    return router.createUrlTree(['/setup']);
  }
  if (auth.isAuthenticated()) {
    return router.createUrlTree(['/search']);
  }
  return true;
};

export const authGuard: CanActivateFn = async () => {
  const auth = inject(AuthService);
  const router = inject(Router);
  await auth.bootstrap();

  if (auth.needsSetup()) {
    return router.createUrlTree(['/setup']);
  }
  if (!auth.isAuthenticated()) {
    return router.createUrlTree(['/login']);
  }
  return true;
};

export const adminGuard: CanActivateFn = async () => {
  const auth = inject(AuthService);
  const router = inject(Router);
  await auth.bootstrap();

  if (auth.needsSetup()) {
    return router.createUrlTree(['/setup']);
  }
  if (!auth.isAuthenticated()) {
    return router.createUrlTree(['/login']);
  }
  if (!auth.isAdmin()) {
    return router.createUrlTree(['/search']);
  }
  return true;
};
