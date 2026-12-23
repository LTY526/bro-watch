import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { RouterOutlet } from '@angular/router';
import { ThemeService } from './core/theme.service';
import { ToasterComponent } from './shared/toaster.component';

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [RouterOutlet, ToasterComponent],
  template: `
    <router-outlet />
    <app-toaster />
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class App {
  // Eagerly instantiate ThemeService so persisted theme & meta theme-color apply immediately
  protected readonly theme = inject(ThemeService);
}
