import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { NgIcon, provideIcons } from '@ng-icons/core';
import { lucideAlertCircle, lucideMoon, lucideShieldCheck, lucideSun } from '@ng-icons/lucide';
import { HlmAlert, HlmAlertDescription, HlmAlertTitle } from '@spartan-ng/helm/alert';
import { HlmButton } from '@spartan-ng/helm/button';
import { HlmCard, HlmCardContent, HlmCardDescription, HlmCardHeader, HlmCardTitle } from '@spartan-ng/helm/card';
import { HlmInput } from '@spartan-ng/helm/input';
import { ApiError } from '../../core/api.service';
import { AuthService } from '../../core/auth.service';
import { ThemeService } from '../../core/theme.service';
import { ToastService } from '../../core/toast.service';
import { BrandMarkComponent } from '../../shared/brand-mark.component';

const USERNAME_PATTERN = /^[a-zA-Z0-9._-]{2,64}$/;
const MIN_PASSWORD_LENGTH = 8;

@Component({
  selector: 'app-setup',
  standalone: true,
  imports: [
    HlmAlert,
    HlmAlertTitle,
    HlmAlertDescription,
    HlmButton,
    HlmCard,
    HlmCardHeader,
    HlmCardTitle,
    HlmCardDescription,
    HlmCardContent,
    HlmInput,
    NgIcon,
    BrandMarkComponent,
  ],
  viewProviders: [
    provideIcons({
      lucideShieldCheck,
      lucideAlertCircle,
      lucideSun,
      lucideMoon,
    }),
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div
      class="relative flex min-h-dvh flex-col items-center justify-center bg-background pt-[calc(2.5rem+env(safe-area-inset-top,0px))] pb-[calc(2.5rem+env(safe-area-inset-bottom,0px))] pl-[calc(1rem+env(safe-area-inset-left,0px))] pr-[calc(1rem+env(safe-area-inset-right,0px))]"
    >
      <div class="absolute top-[calc(1rem+env(safe-area-inset-top,0px))] right-[calc(1rem+env(safe-area-inset-right,0px))]">
        <button
          hlmBtn
          type="button"
          variant="ghost"
          size="icon"
          [title]="theme.isDark() ? 'Switch to Light mode' : 'Switch to Dark mode'"
          aria-label="Toggle color theme"
          (click)="theme.toggle()"
        >
          <ng-icon [name]="theme.isDark() ? 'lucideSun' : 'lucideMoon'" size="18" />
        </button>
      </div>

      <div class="w-full max-w-md space-y-6">
        <div class="flex flex-col items-center text-center">
          <app-brand-mark [size]="56" />
          <h1 class="mt-4 text-2xl font-bold tracking-tight">Welcome to bro-watch</h1>
          <p class="mt-1 text-sm text-muted-foreground">
            Create the initial administrator account to finish setup.
          </p>
        </div>

        <section hlmCard>
          <div hlmCardHeader>
            <div class="flex items-center gap-2">
              <ng-icon name="lucideShieldCheck" size="18" class="accent-text" />
              <h2 hlmCardTitle>First-Run Admin Setup</h2>
            </div>
            <p hlmCardDescription>
              This wizard locks permanently after the first admin account is created.
            </p>
          </div>

          <div hlmCardContent>
            <form class="space-y-4" (submit)="onSubmit($event)" novalidate>
              @if (serverError()) {
                <div hlmAlert variant="destructive">
                  <ng-icon name="lucideAlertCircle" size="16" />
                  <h3 hlmAlertTitle>Setup failed</h3>
                  <p hlmAlertDescription>{{ serverError() }}</p>
                </div>
              }

              <div class="space-y-1.5">
                <label for="setup-username" class="block text-xs font-medium text-foreground">
                  Admin Username
                </label>
                <input
                  hlmInput
                  id="setup-username"
                  name="username"
                  type="text"
                  autocomplete="username"
                  placeholder="admin"
                  class="w-full"
                  [value]="username()"
                  (input)="onUsernameInput($event)"
                  (blur)="touched.set(true)"
                />
                @if (touched() && usernameError()) {
                  <p class="text-xs text-destructive">{{ usernameError() }}</p>
                } @else {
                  <p class="text-[11px] text-muted-foreground">
                    2–64 characters: letters, numbers, dots, hyphens, or underscores.
                  </p>
                }
              </div>

              <div class="space-y-1.5">
                <label for="setup-password" class="block text-xs font-medium text-foreground">
                  Password
                </label>
                <input
                  hlmInput
                  id="setup-password"
                  name="password"
                  type="password"
                  autocomplete="new-password"
                  placeholder="Minimum 8 characters"
                  class="w-full"
                  [value]="password()"
                  (input)="onPasswordInput($event)"
                  (blur)="touched.set(true)"
                />
                @if (touched() && passwordError()) {
                  <p class="text-xs text-destructive">{{ passwordError() }}</p>
                }
              </div>

              <div class="space-y-1.5">
                <label for="setup-confirm" class="block text-xs font-medium text-foreground">
                  Confirm Password
                </label>
                <input
                  hlmInput
                  id="setup-confirm"
                  name="confirmPassword"
                  type="password"
                  autocomplete="new-password"
                  placeholder="Re-enter password"
                  class="w-full"
                  [value]="confirmPassword()"
                  (input)="onConfirmInput($event)"
                  (blur)="touched.set(true)"
                />
                @if (touched() && confirmError()) {
                  <p class="text-xs text-destructive">{{ confirmError() }}</p>
                }
              </div>

              <button
                hlmBtn
                type="submit"
                size="lg"
                class="w-full"
                [disabled]="submitting()"
              >
                {{ submitting() ? 'Creating account…' : 'Create Admin Account' }}
              </button>
            </form>
          </div>
        </section>
      </div>
    </div>
  `,
})
export class SetupComponent {
  private readonly auth = inject(AuthService);
  private readonly router = inject(Router);
  private readonly toast = inject(ToastService);
  protected readonly theme = inject(ThemeService);

  protected readonly username = signal('');
  protected readonly password = signal('');
  protected readonly confirmPassword = signal('');
  protected readonly touched = signal(false);
  protected readonly submitting = signal(false);
  protected readonly serverError = signal<string | null>(null);

  protected readonly usernameError = computed(() => {
    const val = this.username().trim();
    if (!val) return 'Username is required.';
    if (!USERNAME_PATTERN.test(val)) {
      return 'Use 2–64 characters: letters, numbers, dots, hyphens, or underscores.';
    }
    return null;
  });

  protected readonly passwordError = computed(() => {
    const val = this.password();
    if (!val) return 'Password is required.';
    if (val.length < MIN_PASSWORD_LENGTH) {
      return `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`;
    }
    return null;
  });

  protected readonly confirmError = computed(() => {
    const confirm = this.confirmPassword();
    if (!confirm) return 'Please confirm your password.';
    if (confirm !== this.password()) return 'Passwords do not match.';
    return null;
  });

  protected onUsernameInput(event: Event): void {
    this.username.set((event.target as HTMLInputElement).value);
    this.serverError.set(null);
  }

  protected onPasswordInput(event: Event): void {
    this.password.set((event.target as HTMLInputElement).value);
    this.serverError.set(null);
  }

  protected onConfirmInput(event: Event): void {
    this.confirmPassword.set((event.target as HTMLInputElement).value);
    this.serverError.set(null);
  }

  protected async onSubmit(event: Event): Promise<void> {
    event.preventDefault();
    this.touched.set(true);
    this.serverError.set(null);

    if (this.usernameError() || this.passwordError() || this.confirmError()) {
      return;
    }

    this.submitting.set(true);
    try {
      const user = await this.auth.setup(this.username().trim(), this.password());
      this.toast.success(`Administrator account "${user.username}" created`);
      await this.router.navigate(['/search'], { replaceUrl: true });
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 409) {
          this.toast.warning('Setup has already been completed. Please sign in.');
          await this.auth.bootstrap(true);
          await this.router.navigate(['/login'], { replaceUrl: true });
          return;
        }
        if (err.status === 429) {
          const suffix = err.retryAfterSeconds
            ? ` Try again in ${err.retryAfterSeconds}s.`
            : '';
          this.serverError.set(`${err.message}${suffix}`);
          return;
        }
        this.serverError.set(err.message);
      } else {
        this.serverError.set('Unable to complete setup. Please try again.');
      }
    } finally {
      this.submitting.set(false);
    }
  }
}
