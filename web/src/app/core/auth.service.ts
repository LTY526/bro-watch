import { Injectable, computed, inject, signal } from '@angular/core';
import { ApiError, ApiService } from './api.service';
import type { AuthStatusResponse, AuthUser, AuthUserResponse, OkResponse } from './models';

@Injectable({ providedIn: 'root' })
export class AuthService {
  private readonly api = inject(ApiService);
  private bootstrapPromise: Promise<void> | null = null;

  readonly user = signal<AuthUser | null>(null);
  readonly needsSetup = signal<boolean>(false);
  readonly initialized = signal<boolean>(false);
  readonly loading = signal<boolean>(false);

  readonly isAuthenticated = computed(() => this.user() !== null);
  readonly isAdmin = computed(() => this.user()?.role === 'admin');

  async bootstrap(force = false): Promise<void> {
    if (this.initialized() && !force) {
      return;
    }
    if (this.bootstrapPromise && !force) {
      return this.bootstrapPromise;
    }

    const run = async (): Promise<void> => {
      this.loading.set(true);
      try {
        const status = await this.api.get<AuthStatusResponse>('/api/auth/status');
        this.needsSetup.set(Boolean(status.needsSetup));

        if (status.needsSetup) {
          this.user.set(null);
          return;
        }

        try {
          const me = await this.api.get<AuthUserResponse>('/api/auth/me');
          this.user.set(me.user);
        } catch (err) {
          if (err instanceof ApiError && err.status === 401) {
            this.user.set(null);
          } else {
            this.user.set(null);
          }
        }
      } catch {
        this.user.set(null);
      } finally {
        this.initialized.set(true);
        this.loading.set(false);
        this.bootstrapPromise = null;
      }
    };

    this.bootstrapPromise = run();
    return this.bootstrapPromise;
  }

  async setup(username: string, password: string): Promise<AuthUser> {
    this.loading.set(true);
    try {
      const res = await this.api.post<AuthUserResponse>('/api/auth/setup', {
        username: username.trim(),
        password,
      });
      this.user.set(res.user);
      this.needsSetup.set(false);
      this.initialized.set(true);
      return res.user;
    } finally {
      this.loading.set(false);
    }
  }

  async login(username: string, password: string): Promise<AuthUser> {
    this.loading.set(true);
    try {
      const res = await this.api.post<AuthUserResponse>('/api/auth/login', {
        username: username.trim(),
        password,
      });
      this.user.set(res.user);
      this.needsSetup.set(false);
      this.initialized.set(true);
      return res.user;
    } finally {
      this.loading.set(false);
    }
  }

  async logout(): Promise<void> {
    this.loading.set(true);
    try {
      await this.api.post<OkResponse>('/api/auth/logout');
    } catch {
      // Clear local session state even if cookie was already expired or server unreachable
    } finally {
      this.user.set(null);
      this.loading.set(false);
    }
  }

  clearSession(): void {
    this.user.set(null);
  }
}
