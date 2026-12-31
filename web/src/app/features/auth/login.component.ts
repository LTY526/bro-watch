import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { NgIcon, provideIcons } from '@ng-icons/core';
import {
  lucideAlertCircle,
  lucideClock,
  lucideLogIn,
  lucideMoon,
  lucideSun,
} from '@ng-icons/lucide';
import { HlmAlert, HlmAlertDescription, HlmAlertTitle } from '@spartan-ng/helm/alert';
import { HlmButton } from '@spartan-ng/helm/button';
import {
  HlmCard,
  HlmCardContent,
  HlmCardDescription,
  HlmCardHeader,
  HlmCardTitle,
} from '@spartan-ng/helm/card';
import { HlmInput } from '@spartan-ng/helm/input';
import { ApiError } from '../../core/api.service';
import { AuthService } from '../../core/auth.service';
import { ThemeService } from '../../core/theme.service';
import { BrandMarkComponent } from '../../shared/brand-mark.component';

@Component({
  selector: 'app-login',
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
      lucideLogIn,
      lucideAlertCircle,
      lucideClock,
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

      <div class="w-full max-w-sm space-y-6">
        <div class="flex flex-col items-center text-center">
          <app-brand-mark [size]="56" />
          <h1 class="mt-4 text-2xl font-bold tracking-tight">bro-watch</h1>
          <p class="mt-1 text-sm text-muted-foreground">
            Sign in to browse media and manage your requests.
          </p>
        </div>

        <section hlmCard>
          <div hlmCardHeader>
            <h2 hlmCardTitle>Sign in</h2>
            <p hlmCardDescription>Enter your local account credentials.</p>
          </div>

          <div hlmCardContent>
            <form class="space-y-4" (submit)="onSubmit($event)" novalidate>
              @if (rateLimitedMessage()) {
                <div hlmAlert class="border-amber-500/45 bg-amber-500/10">
                  <ng-icon name="lucideClock" size="16" class="text-amber-500" />
                  <h3 hlmAlertTitle>Too many sign-in attempts</h3>
                  <p hlmAlertDescription>{{ rateLimitedMessage() }}</p>
                </div>
              } @else if (errorMessage()) {
                <div hlmAlert variant="destructive">
                  <ng-icon name="lucideAlertCircle" size="16" />
                  <h3 hlmAlertTitle>Sign-in failed</h3>
                  <p hlmAlertDescription>{{ errorMessage() }}</p>
                </div>
              }

              <div class="space-y-1.5">
                <label for="login-username" class="block text-xs font-medium text-foreground">
                  Username
                </label>
                <input
                  hlmInput
                  id="login-username"
                  name="username"
                  type="text"
                  autocomplete="username"
                  placeholder="Username"
                  class="w-full"
                  [value]="username()"
                  (input)="onUsernameInput($event)"
                />
              </div>

              <div class="space-y-1.5">
                <label for="login-password" class="block text-xs font-medium text-foreground">
                  Password
                </label>
                <input
                  hlmInput
                  id="login-password"
                  name="password"
                  type="password"
                  autocomplete="current-password"
                  placeholder="Password"
                  class="w-full"
                  [value]="password()"
                  (input)="onPasswordInput($event)"
                />
              </div>

              <button
                hlmBtn
                type="submit"
                size="lg"
                class="w-full"
                [disabled]="submitting()"
              >
                <ng-icon name="lucideLogIn" size="16" />
                {{ submitting() ? 'Signing in…' : 'Sign in' }}
              </button>
            </form>
          </div>
        </section>
      </div>
    </div>
  `,
})
export class LoginComponent {
  private readonly auth = inject(AuthService);
  private readonly router = inject(Router);
  protected readonly theme = inject(ThemeService);

  protected readonly username = signal('');
  protected readonly password = signal('');
  protected readonly submitting = signal(false);
  protected readonly errorMessage = signal<string | null>(null);
  protected readonly rateLimitedMessage = signal<string | null>(null);

  protected onUsernameInput(event: Event): void {
    this.username.set((event.target as HTMLInputElement).value);
    this.errorMessage.set(null);
    this.rateLimitedMessage.set(null);
  }

  protected onPasswordInput(event: Event): void {
    this.password.set((event.target as HTMLInputElement).value);
    this.errorMessage.set(null);
    this.rateLimitedMessage.set(null);
  }

  protected async onSubmit(event: Event): Promise<void> {
    event.preventDefault();
    this.errorMessage.set(null);
    this.rateLimitedMessage.set(null);

    const user = this.username().trim();
    const pass = this.password();
    if (!user || !pass) {
      this.errorMessage.set('Enter both username and password.');
      return;
    }

    this.submitting.set(true);
    try {
      await this.auth.login(user, pass);
      await this.router.navigate(['/search'], { replaceUrl: true });
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 429) {
          const waitText = err.retryAfterSeconds
            ? ` Please wait ${err.retryAfterSeconds} seconds before trying again.`
            : ' Please wait a moment before trying again.';
          this.rateLimitedMessage.set(`${err.message}${waitText}`);
          return;
        }
        this.errorMessage.set(err.message);
      } else {
        this.errorMessage.set('Unable to sign in right now. Please try again.');
      }
    } finally {
      this.submitting.set(false);
    }
  }
}
