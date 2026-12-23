import { Routes } from '@angular/router';
import { adminGuard, authGuard, guestGuard, noSetupGuard } from './core/auth.guard';
import { ShellComponent } from './layout/shell.component';

export const routes: Routes = [
  {
    path: 'setup',
    loadComponent: () =>
      import('./features/auth/setup.component').then((m) => m.SetupComponent),
    canActivate: [noSetupGuard],
    title: 'Setup · bro-watch',
  },
  {
    path: 'login',
    loadComponent: () =>
      import('./features/auth/login.component').then((m) => m.LoginComponent),
    canActivate: [guestGuard],
    title: 'Sign in · bro-watch',
  },
  {
    path: '',
    component: ShellComponent,
    canActivate: [authGuard],
    children: [
      { path: '', pathMatch: 'full', redirectTo: 'search' },
      {
        path: 'search',
        loadComponent: () =>
          import('./features/placeholders/placeholders.component').then(
            (m) => m.SearchPlaceholderComponent,
          ),
        data: { title: 'Search' },
        title: 'Search · bro-watch',
      },
      {
        path: 'title/:type/:id',
        loadComponent: () =>
          import('./features/placeholders/placeholders.component').then(
            (m) => m.TitlePlaceholderComponent,
          ),
        data: { title: 'Title Details' },
        title: 'Title · bro-watch',
      },
      {
        path: 'requests',
        loadComponent: () =>
          import('./features/placeholders/placeholders.component').then(
            (m) => m.RequestsPlaceholderComponent,
          ),
        data: { title: 'Requests' },
        title: 'Requests · bro-watch',
      },
      {
        path: 'downloads',
        loadComponent: () =>
          import('./features/placeholders/placeholders.component').then(
            (m) => m.DownloadsPlaceholderComponent,
          ),
        canActivate: [adminGuard],
        data: { title: 'Downloads' },
        title: 'Downloads · bro-watch',
      },
      {
        path: 'users',
        loadComponent: () =>
          import('./features/users/users.component').then((m) => m.UsersComponent),
        canActivate: [adminGuard],
        data: { title: 'Users' },
        title: 'Users · bro-watch',
      },
      {
        path: 'settings',
        loadComponent: () =>
          import('./features/settings/settings.component').then((m) => m.SettingsComponent),
        canActivate: [adminGuard],
        data: { title: 'Settings' },
        title: 'Settings · bro-watch',
      },
    ],
  },
  { path: '**', redirectTo: 'search' },
];
