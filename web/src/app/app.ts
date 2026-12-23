import { DOCUMENT } from '@angular/common';
import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { RouterOutlet } from '@angular/router';
import { NgIcon, provideIcons } from '@ng-icons/core';
import { lucideActivity, lucideMoon, lucideSun, lucideTv } from '@ng-icons/lucide';
import { HlmBadgeImports } from '@spartan-ng/helm/badge';
import { HlmButtonImports } from '@spartan-ng/helm/button';
import { HlmCardImports } from '@spartan-ng/helm/card';

@Component({
  selector: 'app-root',
  imports: [RouterOutlet, NgIcon, HlmButtonImports, HlmBadgeImports, HlmCardImports],
  providers: [provideIcons({ lucideActivity, lucideMoon, lucideSun, lucideTv })],
  templateUrl: './app.html',
  styleUrl: './app.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class App {
  private readonly document = inject(DOCUMENT);

  protected readonly isDark = signal(true);
  protected readonly healthStatus = signal<'idle' | 'checking' | 'ok' | 'error'>('idle');

  protected toggleTheme(): void {
    const next = !this.isDark();
    this.isDark.set(next);
    this.document.documentElement.classList.toggle('dark', next);
  }

  protected async checkApiHealth(): Promise<void> {
    this.healthStatus.set('checking');
    try {
      const response = await fetch('/api/health');
      if (!response.ok) {
        this.healthStatus.set('error');
        return;
      }
      const data = (await response.json()) as { ok?: boolean };
      this.healthStatus.set(data.ok === true ? 'ok' : 'error');
    } catch {
      this.healthStatus.set('error');
    }
  }
}
