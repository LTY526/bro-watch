import { ChangeDetectionStrategy, Component, input } from '@angular/core';

let nextBrandMarkId = 1;

@Component({
  selector: 'app-brand-mark',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 1024 1024"
      [attr.width]="size()"
      [attr.height]="size()"
      class="shrink-0 rounded-[22%] shadow-xs"
      aria-hidden="true"
    >
      <defs>
        <linearGradient [attr.id]="bgId" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="#0E4D64" />
          <stop offset="52%" stop-color="#0C2A3E" />
          <stop offset="100%" stop-color="#0B1120" />
        </linearGradient>
        <linearGradient [attr.id]="accentId" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="#67E8F9" />
          <stop offset="100%" stop-color="#22D3EE" />
        </linearGradient>
      </defs>
      <rect width="1024" height="1024" rx="224" [attr.fill]="'url(#' + bgId + ')'" />
      <path
        fill="#F1F5F9"
        fill-rule="evenodd"
        d="M244 216 H780 A88 88 0 0 1 868 304 V628 A88 88 0 0 1 780 716 H244 A88 88 0 0 1 156 628 V304 A88 88 0 0 1 244 216 Z
           M264 284 A40 40 0 0 0 224 324 V608 A40 40 0 0 0 264 648 H760 A40 40 0 0 0 800 608 V324 A40 40 0 0 0 760 284 Z"
      />
      <path
        [attr.fill]="'url(#' + accentId + ')'"
        d="M446 374 C446 355 466 344 482 353 L626 439 C642 448 642 472 626 481 L482 567 C466 576 446 565 446 546 Z"
      />
      <rect x="236" y="772" width="244" height="44" rx="22" [attr.fill]="'url(#' + accentId + ')'" />
      <rect x="512" y="772" width="276" height="44" rx="22" fill="#F1F5F9" fill-opacity="0.92" />
    </svg>
  `,
})
export class BrandMarkComponent {
  readonly size = input<number>(28);

  protected readonly bgId = `bw-bg-${nextBrandMarkId}`;
  protected readonly accentId = `bw-accent-${nextBrandMarkId++}`;
}
