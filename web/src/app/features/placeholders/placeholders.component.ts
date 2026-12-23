import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { HlmBadge } from '@spartan-ng/helm/badge';
import { HlmCard, HlmCardContent, HlmCardDescription, HlmCardHeader, HlmCardTitle } from '@spartan-ng/helm/card';
import { AuthService } from '../../core/auth.service';

@Component({
  selector: 'app-search-placeholder',
  standalone: true,
  imports: [HlmCard, HlmCardHeader, HlmCardTitle, HlmCardDescription, HlmCardContent, HlmBadge],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="space-y-4">
      <div>
        <h1 class="text-xl font-bold tracking-tight">Search</h1>
        <p class="mt-0.5 text-sm text-muted-foreground">
          Catalog search for movies and series.
        </p>
      </div>
      <section hlmCard>
        <div hlmCardHeader>
          <div class="flex items-center gap-2">
            <h2 hlmCardTitle>Catalog Search Ready</h2>
            <span hlmBadge variant="secondary" class="font-mono text-[10px]">
              {{ auth.isAdmin() ? 'ADMIN' : 'USER' }}
            </span>
          </div>
          <p hlmCardDescription>
            Shell route initialized. Search, filters, and poster grid connect in the next milestone.
          </p>
        </div>
        <div hlmCardContent>
          <p class="text-xs text-muted-foreground">
            Signed in as <span class="font-medium text-foreground">{{ auth.user()?.username }}</span>.
          </p>
        </div>
      </section>
    </div>
  `,
})
export class SearchPlaceholderComponent {
  protected readonly auth = inject(AuthService);
}

@Component({
  selector: 'app-title-placeholder',
  standalone: true,
  imports: [HlmCard, HlmCardHeader, HlmCardTitle, HlmCardDescription, HlmCardContent, HlmBadge],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="space-y-4">
      <div>
        <h1 class="text-xl font-bold tracking-tight">Title Details</h1>
        <p class="mt-0.5 text-sm text-muted-foreground">
          Metadata, seasons, and actions for the selected media title.
        </p>
      </div>
      <section hlmCard>
        <div hlmCardHeader>
          <div class="flex items-center gap-2">
            <h2 hlmCardTitle>Title Route Ready</h2>
            <span hlmBadge variant="secondary" class="font-mono text-[10px]">
              {{ mediaType }} / {{ titleId }}
            </span>
          </div>
          <p hlmCardDescription>
            Title details, episode selection, and source picker connect in the next milestone.
          </p>
        </div>
        <div hlmCardContent>
          <p class="font-mono text-xs text-muted-foreground">
            /title/{{ mediaType }}/{{ titleId }}
          </p>
        </div>
      </section>
    </div>
  `,
})
export class TitlePlaceholderComponent {
  private readonly route = inject(ActivatedRoute);
  protected readonly mediaType = this.route.snapshot.paramMap.get('type') ?? 'movie';
  protected readonly titleId = this.route.snapshot.paramMap.get('id') ?? '';
}

@Component({
  selector: 'app-requests-placeholder',
  standalone: true,
  imports: [HlmCard, HlmCardHeader, HlmCardTitle, HlmCardDescription, HlmCardContent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="space-y-4">
      <div>
        <h1 class="text-xl font-bold tracking-tight">Requests</h1>
        <p class="mt-0.5 text-sm text-muted-foreground">
          {{ auth.isAdmin() ? 'Review and fulfill incoming media requests.' : 'Track status of your requested movies and episodes.' }}
        </p>
      </div>
      <section hlmCard>
        <div hlmCardHeader>
          <h2 hlmCardTitle>Requests Portal Ready</h2>
          <p hlmCardDescription>
            Itemized request tracking and fulfillment workflows connect in the next milestone.
          </p>
        </div>
        <div hlmCardContent>
          <p class="text-xs text-muted-foreground">
            Role-aware requests view is active for <span class="font-medium text-foreground">{{ auth.user()?.username }}</span>.
          </p>
        </div>
      </section>
    </div>
  `,
})
export class RequestsPlaceholderComponent {
  protected readonly auth = inject(AuthService);
}

@Component({
  selector: 'app-downloads-placeholder',
  standalone: true,
  imports: [HlmCard, HlmCardHeader, HlmCardTitle, HlmCardDescription, HlmCardContent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="space-y-4">
      <div>
        <h1 class="text-xl font-bold tracking-tight">Downloads</h1>
        <p class="mt-0.5 text-sm text-muted-foreground">
          Live transfer progress, queue controls, and history.
        </p>
      </div>
      <section hlmCard>
        <div hlmCardHeader>
          <h2 hlmCardTitle>Admin Downloads Queue Ready</h2>
          <p hlmCardDescription>
            Live SSE queue progress and transfer controls connect in the next milestone.
          </p>
        </div>
        <div hlmCardContent>
          <p class="text-xs text-muted-foreground">
            Protected by admin route guard and linked to the shell live queue indicator.
          </p>
        </div>
      </section>
    </div>
  `,
})
export class DownloadsPlaceholderComponent {}
