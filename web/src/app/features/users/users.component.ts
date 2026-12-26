import {
  ChangeDetectionStrategy,
  Component,
  OnInit,
  computed,
  effect,
  inject,
  signal,
} from '@angular/core';
import { Router } from '@angular/router';
import { NgIcon, provideIcons } from '@ng-icons/core';
import {
  lucideAlertCircle,
  lucideAlertTriangle,
  lucideCheck,
  lucideChevronRight,
  lucideCoins,
  lucideCopy,
  lucideHistory,
  lucideInfo,
  lucideMail,
  lucidePencil,
  lucidePlus,
  lucideRefreshCw,
  lucideTrash2,
  lucideUsers,
  lucideX,
} from '@ng-icons/lucide';
import { HlmAlert, HlmAlertDescription, HlmAlertTitle } from '@spartan-ng/helm/alert';
import { HlmBadge } from '@spartan-ng/helm/badge';
import { HlmButton } from '@spartan-ng/helm/button';
import { HlmCard } from '@spartan-ng/helm/card';
import { HlmInput } from '@spartan-ng/helm/input';
import {
  HlmTBody,
  HlmTHead,
  HlmTable,
  HlmTableContainer,
  HlmTd,
  HlmTh,
  HlmTr,
} from '@spartan-ng/helm/table';
import { ApiError, ApiService } from '../../core/api.service';
import { AuthService } from '../../core/auth.service';
import {
  formatCreditDelta,
  formatRefillTime,
  validateCreditAdjustment,
  validateDailyAllowanceOverride,
} from '../../core/credits.utils';
import { DownloadsStoreService } from '../../core/downloads-store.service';
import type {
  AdjustUserCreditsResponse,
  CreditSummaryDTO,
  OkResponse,
  UpdateUserCreditsResponse,
  UpdateUserPayload,
  UserDTO,
  UserEmailDTO,
  UserResponse,
  UserRole,
  UsersListResponse,
} from '../../core/models';
import { ToastService } from '../../core/toast.service';
import { CreditHistoryDialogComponent } from '../../layout/credit-history-dialog.component';
import { formatEmailsForCopy, getUserEmails, summarizeUserEmails } from './users.utils';

const USERNAME_PATTERN = /^[a-zA-Z0-9._-]{2,64}$/;
const MIN_PASSWORD_LENGTH = 8;

@Component({
  selector: 'app-users',
  standalone: true,
  imports: [
    HlmAlert,
    HlmAlertTitle,
    HlmAlertDescription,
    HlmBadge,
    HlmButton,
    HlmCard,
    HlmInput,
    HlmTableContainer,
    HlmTable,
    HlmTHead,
    HlmTBody,
    HlmTr,
    HlmTh,
    HlmTd,
    NgIcon,
    CreditHistoryDialogComponent,
  ],
  viewProviders: [
    provideIcons({
      lucideUsers,
      lucidePlus,
      lucideRefreshCw,
      lucidePencil,
      lucideTrash2,
      lucideAlertTriangle,
      lucideAlertCircle,
      lucideCoins,
      lucideHistory,
      lucideMail,
      lucideCopy,
      lucideCheck,
      lucideInfo,
      lucideChevronRight,
      lucideX,
    }),
  ],
  host: {
    '(document:keydown.escape)': 'onEscape()',
  },
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="space-y-5">
      <div class="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 class="text-xl font-bold tracking-tight">Users</h1>
          <p class="mt-0.5 text-sm text-muted-foreground">
            Manage local accounts and roles. Password resets and role changes revoke active sessions immediately.
          </p>
        </div>
        <div class="flex items-center gap-2">
          <button
            hlmBtn
            type="button"
            variant="outline"
            size="sm"
            [disabled]="loading()"
            (click)="loadUsers()"
          >
            <ng-icon name="lucideRefreshCw" size="14" [class.animate-spin]="loading()" />
            Refresh
          </button>
          <button hlmBtn type="button" size="sm" (click)="openCreateDialog()">
            <ng-icon name="lucidePlus" size="15" />
            Add User
          </button>
        </div>
      </div>

      @if (loadError()) {
        <div hlmAlert variant="destructive">
          <ng-icon name="lucideAlertCircle" size="16" />
          <h2 hlmAlertTitle>Failed to load users</h2>
          <p hlmAlertDescription>{{ loadError() }}</p>
        </div>
      }

      @if (loading() && users().length === 0) {
        <section hlmCard class="p-8 text-center text-sm text-muted-foreground">
          Loading user accounts…
        </section>
      } @else if (users().length === 0) {
        <section hlmCard class="p-8 text-center text-sm text-muted-foreground">
          No user accounts found.
        </section>
      } @else {
        <!-- Desktop Spartan Table -->
        <section hlmCard class="hidden gap-0 overflow-hidden py-0 md:block">
          <div hlmTableContainer>
            <table hlmTable>
              <thead hlmTHead>
                <tr hlmTr>
                  <th hlmTh class="px-4">User</th>
                  <th hlmTh class="px-4">Role</th>
                  <th hlmTh class="px-4">Emails</th>
                  @if (creditsEnabled()) {
                    <th hlmTh class="px-4">Credits</th>
                  }
                  <th hlmTh class="px-4">Created</th>
                  <th hlmTh class="px-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody hlmTBody>
                @for (u of users(); track u.id) {
                  <tr hlmTr>
                    <td hlmTd class="px-4">
                      <div class="flex items-center gap-3">
                        <span
                          class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-border bg-muted text-xs font-bold"
                        >
                          {{ u.username[0].toUpperCase() }}
                        </span>
                        <div class="flex items-center gap-2">
                          <span class="font-medium text-foreground">{{ u.username }}</span>
                          @if (isSelf(u)) {
                            <span hlmBadge variant="outline" class="font-mono text-[10px]">YOU</span>
                          }
                        </div>
                      </div>
                    </td>
                    <td hlmTd class="px-4">
                      <span
                        hlmBadge
                        [variant]="u.role === 'admin' ? 'default' : 'secondary'"
                        class="font-mono text-[10px]"
                      >
                        {{ u.role.toUpperCase() }}
                      </span>
                    </td>
                    <td hlmTd class="px-4">
                      @let emailSummary = emailSummaryFor(u);
                      @if (emailSummary.primaryEmail; as primary) {
                        <button
                          type="button"
                          class="group -mx-2 inline-flex max-w-[240px] items-center gap-1.5 rounded-md px-2 py-1 text-left text-xs transition-colors hover:bg-muted/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          [title]="'View registered emails for ' + u.username"
                          (click)="openEmailsDialog(u)"
                        >
                          <ng-icon
                            name="lucideMail"
                            size="13"
                            class="shrink-0 text-muted-foreground transition-colors group-hover:text-foreground"
                          />
                          <span class="truncate font-mono text-foreground">{{ primary }}</span>
                          @if (emailSummary.extraCount > 0) {
                            <span hlmBadge variant="secondary" class="shrink-0 font-mono text-[10px]">
                              +{{ emailSummary.extraCount }}
                            </span>
                          }
                        </button>
                      } @else {
                        <span class="text-xs text-muted-foreground">None</span>
                      }
                    </td>
                    @if (creditsEnabled()) {
                      <td hlmTd class="px-4">
                        @if (u.role === 'admin' || u.credits?.unlimited) {
                          <span
                            hlmBadge
                            variant="secondary"
                            class="font-mono text-xs"
                            title="Unlimited request credits"
                          >
                            ∞
                          </span>
                        } @else if (u.credits; as credits) {
                          <div class="flex items-center gap-1.5 font-mono text-xs">
                            <span
                              class="font-semibold"
                              [class]="(credits.balance ?? 0) === 0 ? 'text-destructive' : 'text-foreground'"
                            >
                              {{ credits.balance ?? 0 }} /
                              {{ credits.dailyAllowance ?? credits.defaultDailyCredits }}
                            </span>
                            @if (credits.dailyAllowanceOverride !== null) {
                              <span
                                hlmBadge
                                variant="outline"
                                class="font-mono text-[9.5px]"
                                title="Custom daily allowance override"
                              >
                                OVERRIDE
                              </span>
                            }
                          </div>
                        } @else {
                          <span class="font-mono text-xs text-muted-foreground">—</span>
                        }
                      </td>
                    }
                    <td hlmTd class="px-4 text-xs text-muted-foreground">
                      {{ formatTimestamp(u.createdAt) }}
                    </td>
                    <td hlmTd class="px-4 text-right">
                      <div class="inline-flex items-center justify-end gap-2">
                        @if (creditsEnabled()) {
                          @if (u.role !== 'admin') {
                            <button
                              hlmBtn
                              type="button"
                              variant="outline"
                              size="sm"
                              (click)="openCreditsDialog(u)"
                            >
                              <ng-icon name="lucideCoins" size="13" />
                              Credits
                            </button>
                          }
                          <button
                            hlmBtn
                            type="button"
                            variant="outline"
                            size="sm"
                            (click)="openLedgerDialog(u)"
                          >
                            <ng-icon name="lucideHistory" size="13" />
                            Ledger
                          </button>
                        }
                        <button
                          hlmBtn
                          type="button"
                          variant="outline"
                          size="sm"
                          (click)="openEditDialog(u)"
                        >
                          <ng-icon name="lucidePencil" size="13" />
                          Edit
                        </button>
                        <button
                          hlmBtn
                          type="button"
                          variant="destructive"
                          size="sm"
                          [disabled]="!canDelete(u)"
                          [title]="deleteDisabledReason(u)"
                          (click)="openDeleteDialog(u)"
                        >
                          <ng-icon name="lucideTrash2" size="13" />
                          Delete
                        </button>
                      </div>
                    </td>
                  </tr>
                }
              </tbody>
            </table>
          </div>
        </section>

        <!-- Mobile Card List -->
        <section hlmCard class="divide-y divide-border gap-0 overflow-hidden py-0 md:hidden">
          @for (u of users(); track u.id) {
            <div class="space-y-3 p-4">
              <div class="flex items-center gap-3">
                <span
                  class="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-border bg-muted text-xs font-bold"
                >
                  {{ u.username[0].toUpperCase() }}
                </span>
                <div class="min-w-0 flex-1">
                  <div class="flex items-center gap-1.5">
                    <span class="truncate text-sm font-semibold">{{ u.username }}</span>
                    @if (isSelf(u)) {
                      <span hlmBadge variant="outline" class="font-mono text-[10px]">YOU</span>
                    }
                  </div>
                  <div class="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                    <span>Created {{ formatTimestamp(u.createdAt) }}</span>
                    @if (creditsEnabled()) {
                      <span>·</span>
                      @if (u.role === 'admin' || u.credits?.unlimited) {
                        <span class="font-mono font-semibold text-foreground">Credits: ∞</span>
                      } @else if (u.credits; as credits) {
                        <span
                          class="font-mono font-semibold"
                          [class]="(credits.balance ?? 0) === 0 ? 'text-destructive' : 'text-foreground'"
                        >
                          Credits: {{ credits.balance ?? 0 }} /
                          {{ credits.dailyAllowance ?? credits.defaultDailyCredits }}
                        </span>
                      }
                    }
                  </div>
                </div>
                <span
                  hlmBadge
                  [variant]="u.role === 'admin' ? 'default' : 'secondary'"
                  class="shrink-0 font-mono text-[10px]"
                >
                  {{ u.role.toUpperCase() }}
                </span>
              </div>

              @let mobileEmails = emailSummaryFor(u);
              @if (mobileEmails.primaryEmail; as primary) {
                <button
                  type="button"
                  class="flex w-full items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/35 px-3 py-2 text-left text-xs transition-colors hover:bg-muted/65 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  (click)="openEmailsDialog(u)"
                >
                  <span class="flex min-w-0 items-center gap-2">
                    <ng-icon name="lucideMail" size="13" class="shrink-0 text-muted-foreground" />
                    <span class="truncate font-mono text-foreground">{{ primary }}</span>
                  </span>
                  <span class="flex shrink-0 items-center gap-1.5">
                    @if (mobileEmails.extraCount > 0) {
                      <span hlmBadge variant="secondary" class="font-mono text-[10px]">
                        +{{ mobileEmails.extraCount }}
                      </span>
                    }
                    <ng-icon name="lucideChevronRight" size="13" class="text-muted-foreground" />
                  </span>
                </button>
              } @else {
                <div class="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <ng-icon name="lucideMail" size="12" class="shrink-0 opacity-70" />
                  <span>No registered emails</span>
                </div>
              }

              <div class="flex flex-wrap items-center gap-2">
                @if (creditsEnabled()) {
                  @if (u.role !== 'admin') {
                    <button
                      hlmBtn
                      type="button"
                      variant="outline"
                      size="sm"
                      (click)="openCreditsDialog(u)"
                    >
                      <ng-icon name="lucideCoins" size="13" />
                      Credits
                    </button>
                  }
                  <button
                    hlmBtn
                    type="button"
                    variant="outline"
                    size="sm"
                    (click)="openLedgerDialog(u)"
                  >
                    <ng-icon name="lucideHistory" size="13" />
                    Ledger
                  </button>
                }
                <button
                  hlmBtn
                  type="button"
                  variant="outline"
                  size="sm"
                  class="flex-1"
                  (click)="openEditDialog(u)"
                >
                  <ng-icon name="lucidePencil" size="13" />
                  Edit / Reset Password
                </button>
                <button
                  hlmBtn
                  type="button"
                  variant="destructive"
                  size="sm"
                  [disabled]="!canDelete(u)"
                  [title]="deleteDisabledReason(u)"
                  (click)="openDeleteDialog(u)"
                >
                  <ng-icon name="lucideTrash2" size="13" />
                  Delete
                </button>
              </div>
            </div>
          }
        </section>
      }
    </div>

    <!-- Create User Dialog (Bottom Sheet on Mobile, Modal on Desktop) -->
    @if (createOpen()) {
      <div
        class="fixed inset-0 z-50 flex items-end justify-center bg-black/60 backdrop-blur-xs sm:items-center sm:p-4"
        (click)="closeCreateDialog()"
      >
        <div
          class="flex w-full max-w-md flex-col overflow-hidden rounded-t-2xl border border-border bg-card pb-safe shadow-2xl sm:rounded-2xl sm:pb-0"
          role="dialog"
          aria-modal="true"
          aria-label="Create User"
          (click)="$event.stopPropagation()"
        >
          <div class="mx-auto mt-2 h-1 w-10 rounded-full bg-muted-foreground/30 sm:hidden"></div>
          <div class="flex items-center justify-between border-b border-border px-5 py-3.5">
            <div>
              <h2 class="text-base font-semibold">Create User</h2>
              <p class="text-xs text-muted-foreground">Add a local account with role permissions.</p>
            </div>
            <button
              hlmBtn
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Close dialog"
              (click)="closeCreateDialog()"
            >
              <ng-icon name="lucideX" size="16" />
            </button>
          </div>

          <form (submit)="submitCreate($event)" novalidate>
            <div class="space-y-4 p-5">
              @if (createError()) {
                <div hlmAlert variant="destructive">
                  <ng-icon name="lucideAlertCircle" size="16" />
                  <p hlmAlertDescription>{{ createError() }}</p>
                </div>
              }

              <div class="space-y-1.5">
                <label for="create-username" class="block text-xs font-medium text-foreground">
                  Username
                </label>
                <input
                  hlmInput
                  id="create-username"
                  type="text"
                  autocomplete="off"
                  placeholder="username"
                  class="w-full"
                  [value]="createUsername()"
                  (input)="createUsername.set(asInputValue($event)); createError.set(null)"
                />
                <p class="text-[11px] text-muted-foreground">
                  2–64 characters: letters, numbers, dots, hyphens, or underscores.
                </p>
              </div>

              <div class="space-y-1.5">
                <label for="create-password" class="block text-xs font-medium text-foreground">
                  Password
                </label>
                <input
                  hlmInput
                  id="create-password"
                  type="password"
                  autocomplete="new-password"
                  placeholder="Minimum 8 characters"
                  class="w-full"
                  [value]="createPassword()"
                  (input)="createPassword.set(asInputValue($event)); createError.set(null)"
                />
              </div>

              <div class="space-y-1.5">
                <label for="create-role" class="block text-xs font-medium text-foreground">
                  Role
                </label>
                <select
                  id="create-role"
                  class="flex h-9 w-full rounded-lg border border-input bg-background px-3 py-1 text-sm text-foreground outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
                  [value]="createRole()"
                  (change)="createRole.set(asRole($event))"
                >
                  <option value="user">Normal User</option>
                  <option value="admin">Administrator</option>
                </select>
              </div>
            </div>

            <div class="flex justify-end gap-2 border-t border-border px-5 py-3">
              <button hlmBtn type="button" variant="outline" (click)="closeCreateDialog()">
                Cancel
              </button>
              <button hlmBtn type="submit" [disabled]="savingCreate()">
                {{ savingCreate() ? 'Creating…' : 'Create User' }}
              </button>
            </div>
          </form>
        </div>
      </div>
    }

    <!-- Edit User Dialog (Role & Password Reset) -->
    @if (editingUser(); as target) {
      <div
        class="fixed inset-0 z-50 flex items-end justify-center bg-black/60 backdrop-blur-xs sm:items-center sm:p-4"
        (click)="closeEditDialog()"
      >
        <div
          class="flex w-full max-w-md flex-col overflow-hidden rounded-t-2xl border border-border bg-card pb-safe shadow-2xl sm:rounded-2xl sm:pb-0"
          role="dialog"
          aria-modal="true"
          aria-label="Edit User"
          (click)="$event.stopPropagation()"
        >
          <div class="mx-auto mt-2 h-1 w-10 rounded-full bg-muted-foreground/30 sm:hidden"></div>
          <div class="flex items-center justify-between border-b border-border px-5 py-3.5">
            <div>
              <h2 class="text-base font-semibold">Edit {{ target.username }}</h2>
              <p class="text-xs text-muted-foreground">Update role or set a new password.</p>
            </div>
            <button
              hlmBtn
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Close dialog"
              (click)="closeEditDialog()"
            >
              <ng-icon name="lucideX" size="16" />
            </button>
          </div>

          <form (submit)="submitEdit($event)" novalidate>
            <div class="space-y-4 p-5">
              <div hlmAlert class="border-amber-500/40 bg-amber-500/10">
                <ng-icon name="lucideAlertTriangle" size="16" class="text-amber-500" />
                <h3 hlmAlertTitle>Active sessions will be revoked</h3>
                <p hlmAlertDescription class="text-xs">
                  Changing a user's role or resetting their password signs them out immediately across all devices.
                </p>
              </div>

              @if (editError()) {
                <div hlmAlert variant="destructive">
                  <ng-icon name="lucideAlertCircle" size="16" />
                  <p hlmAlertDescription>{{ editError() }}</p>
                </div>
              }

              <div class="space-y-1.5">
                <label for="edit-role" class="block text-xs font-medium text-foreground">
                  Role
                </label>
                <select
                  id="edit-role"
                  class="flex h-9 w-full rounded-lg border border-input bg-background px-3 py-1 text-sm text-foreground outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-50"
                  [value]="editRole()"
                  [disabled]="isSoleAdmin(target)"
                  (change)="editRole.set(asRole($event)); editError.set(null)"
                >
                  <option value="user">Normal User</option>
                  <option value="admin">Administrator</option>
                </select>
                @if (isSoleAdmin(target)) {
                  <p class="text-[11px] text-muted-foreground">
                    Role cannot be changed because this is the sole remaining administrator.
                  </p>
                }
              </div>

              <div class="space-y-1.5">
                <label for="edit-password" class="block text-xs font-medium text-foreground">
                  New Password (optional)
                </label>
                <input
                  hlmInput
                  id="edit-password"
                  type="password"
                  autocomplete="new-password"
                  placeholder="Leave blank to keep existing password (min 8 chars)"
                  class="w-full"
                  [value]="editPassword()"
                  (input)="editPassword.set(asInputValue($event)); editError.set(null)"
                />
              </div>
            </div>

            <div class="flex justify-end gap-2 border-t border-border px-5 py-3">
              <button hlmBtn type="button" variant="outline" (click)="closeEditDialog()">
                Cancel
              </button>
              <button hlmBtn type="submit" [disabled]="savingEdit()">
                {{ savingEdit() ? 'Saving…' : 'Save Changes' }}
              </button>
            </div>
          </form>
        </div>
      </div>
    }

    <!-- Delete User Confirmation Dialog -->
    @if (deletingUser(); as target) {
      <div
        class="fixed inset-0 z-50 flex items-end justify-center bg-black/60 backdrop-blur-xs sm:items-center sm:p-4"
        (click)="closeDeleteDialog()"
      >
        <div
          class="flex w-full max-w-sm flex-col overflow-hidden rounded-t-2xl border border-border bg-card pb-safe shadow-2xl sm:rounded-2xl sm:pb-0"
          role="dialog"
          aria-modal="true"
          aria-label="Delete User"
          (click)="$event.stopPropagation()"
        >
          <div class="mx-auto mt-2 h-1 w-10 rounded-full bg-muted-foreground/30 sm:hidden"></div>
          <div class="flex items-center justify-between border-b border-border px-5 py-3.5">
            <h2 class="text-base font-semibold">Delete User</h2>
            <button
              hlmBtn
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Close dialog"
              (click)="closeDeleteDialog()"
            >
              <ng-icon name="lucideX" size="16" />
            </button>
          </div>

          <div class="space-y-3 p-5">
            @if (deleteError()) {
              <div hlmAlert variant="destructive">
                <ng-icon name="lucideAlertCircle" size="16" />
                <p hlmAlertDescription>{{ deleteError() }}</p>
              </div>
            }
            <p class="text-sm text-foreground">
              Permanently delete <span class="font-semibold">{{ target.username }}</span>?
            </p>
            <p class="text-xs text-muted-foreground">
              All active sessions for this user will be revoked immediately. This action cannot be undone.
            </p>
          </div>

          <div class="flex justify-end gap-2 border-t border-border px-5 py-3">
            <button hlmBtn type="button" variant="outline" (click)="closeDeleteDialog()">
              Cancel
            </button>
            <button
              hlmBtn
              type="button"
              variant="destructive"
              [disabled]="savingDelete()"
              (click)="confirmDelete()"
            >
              {{ savingDelete() ? 'Deleting…' : 'Delete Account' }}
            </button>
          </div>
        </div>
      </div>
    }

    @if (creditsEnabled() && adjustingUser(); as target) {
      <div
        class="fixed inset-0 z-50 flex items-end justify-center bg-black/60 backdrop-blur-xs sm:items-center sm:p-4"
        (click)="closeCreditsDialog()"
      >
        <div
          class="flex max-h-[90dvh] w-full max-w-md flex-col overflow-hidden rounded-t-2xl border border-border bg-card pb-safe shadow-2xl sm:rounded-2xl sm:pb-0"
          role="dialog"
          aria-modal="true"
          [attr.aria-label]="'Manage credits for ' + target.username"
          (click)="$event.stopPropagation()"
        >
          <div class="mx-auto mt-2 h-1 w-10 rounded-full bg-muted-foreground/30 sm:hidden"></div>
          <div class="flex items-center justify-between border-b border-border px-5 py-3.5">
            <div class="min-w-0">
              <h2 class="truncate text-base font-semibold">Credits — {{ target.username }}</h2>
              <p class="text-xs text-muted-foreground">
                Adjust balance with a note or set a custom daily allowance.
              </p>
            </div>
            <button
              hlmBtn
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Close credits dialog"
              (click)="closeCreditsDialog()"
            >
              <ng-icon name="lucideX" size="16" />
            </button>
          </div>

          <div class="flex-1 space-y-5 overflow-y-auto p-5">
            @if (target.credits; as c) {
              <div class="grid grid-cols-2 gap-2.5 rounded-xl border border-border bg-muted/30 p-3 text-xs">
                <div>
                  <div class="text-[11px] text-muted-foreground">Current Balance</div>
                  <div class="mt-0.5 font-mono text-lg font-bold text-foreground">
                    {{ c.balance ?? 0 }}
                  </div>
                </div>
                <div>
                  <div class="text-[11px] text-muted-foreground">Daily Allowance</div>
                  <div class="mt-0.5 font-mono text-lg font-bold text-foreground">
                    {{ c.dailyAllowance ?? c.defaultDailyCredits }}
                    @if (c.dailyAllowanceOverride !== null) {
                      <span class="ml-1 font-sans text-[10px] font-medium text-muted-foreground">(override)</span>
                    }
                  </div>
                </div>
                <div class="col-span-2 border-t border-border/60 pt-2 text-[11px] text-muted-foreground">
                  Next refill: {{ formatRefill(c.nextRefillAt, c.serverTimezone) }}
                </div>
              </div>
            }

            <form class="space-y-3" (submit)="submitCreditAdjust($event)" novalidate>
              <div class="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                Add or Deduct Credits
              </div>

              @if (adjustError()) {
                <div hlmAlert variant="destructive">
                  <ng-icon name="lucideAlertCircle" size="15" />
                  <p hlmAlertDescription class="text-xs">{{ adjustError() }}</p>
                </div>
              }

              <div class="flex flex-wrap gap-1.5">
                @for (preset of adjustPresets; track preset) {
                  <button
                    hlmBtn
                    type="button"
                    variant="outline"
                    size="xs"
                    class="font-mono"
                    (click)="setAdjustDeltaPreset(preset)"
                  >
                    {{ formatDelta(preset) }}
                  </button>
                }
              </div>

              <div class="space-y-1.5">
                <label for="credit-adjust-delta" class="block text-xs font-medium text-foreground">
                  Credit delta (positive to add, negative to deduct)
                </label>
                <input
                  hlmInput
                  id="credit-adjust-delta"
                  type="number"
                  step="1"
                  placeholder="e.g. 5 or -2"
                  class="w-full font-mono text-xs"
                  [value]="adjustDeltaInput()"
                  (input)="adjustDeltaInput.set(asInputValue($event)); adjustError.set(null)"
                />
                @if (adjustPreview(); as preview) {
                  <p class="font-mono text-[11px] text-muted-foreground">
                    Balance after adjustment:
                    <span class="font-semibold text-foreground">{{ preview.nextBalance }}</span>
                  </p>
                }
              </div>

              <div class="space-y-1.5">
                <label for="credit-adjust-note" class="block text-xs font-medium text-foreground">
                  Optional note
                </label>
                <input
                  hlmInput
                  id="credit-adjust-note"
                  type="text"
                  maxlength="500"
                  placeholder="e.g. Bonus credits for new season"
                  class="w-full text-xs"
                  [value]="adjustNoteInput()"
                  (input)="adjustNoteInput.set(asInputValue($event))"
                />
              </div>

              <div class="flex justify-end">
                <button hlmBtn type="submit" size="sm" [disabled]="savingAdjust()">
                  {{ savingAdjust() ? 'Applying…' : 'Apply Adjustment' }}
                </button>
              </div>
            </form>

            <form
              class="space-y-3 border-t border-border pt-4"
              (submit)="submitOverride($event)"
              novalidate
            >
              <div class="flex items-center justify-between gap-2">
                <div class="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Daily Allowance Override
                </div>
                <button
                  hlmBtn
                  type="button"
                  variant="ghost"
                  size="xs"
                  [disabled]="overrideInput().trim() === '' || savingOverride()"
                  (click)="overrideInput.set(''); overrideError.set(null)"
                >
                  Use Global Default
                </button>
              </div>

              @if (overrideError()) {
                <div hlmAlert variant="destructive">
                  <ng-icon name="lucideAlertCircle" size="15" />
                  <p hlmAlertDescription class="text-xs">{{ overrideError() }}</p>
                </div>
              }

              <div class="space-y-1.5">
                <label for="credit-daily-override" class="block text-xs font-medium text-foreground">
                  Per-user daily credits (0–1000, blank = global default)
                </label>
                <input
                  hlmInput
                  id="credit-daily-override"
                  type="number"
                  min="0"
                  max="1000"
                  step="1"
                  [placeholder]="'Global default (' + (target.credits?.defaultDailyCredits ?? 5) + ')'"
                  class="w-full font-mono text-xs"
                  [value]="overrideInput()"
                  (input)="overrideInput.set(asInputValue($event)); overrideError.set(null)"
                />
                <p class="text-[11px] text-muted-foreground">
                  Leave blank to inherit the global default ({{ target.credits?.defaultDailyCredits ?? 5 }}).
                  Mid-day allowance increases take effect on the next calendar day.
                </p>
              </div>

              <div class="flex justify-end">
                <button hlmBtn type="submit" variant="outline" size="sm" [disabled]="savingOverride()">
                  {{ savingOverride() ? 'Saving…' : 'Save Override' }}
                </button>
              </div>
            </form>
          </div>

          <div class="flex items-center justify-between gap-2 border-t border-border px-5 py-3">
            <button
              hlmBtn
              type="button"
              variant="ghost"
              size="sm"
              (click)="openLedgerFromCreditsDialog(target)"
            >
              <ng-icon name="lucideHistory" size="14" />
              View Ledger
            </button>
            <button hlmBtn type="button" variant="outline" (click)="closeCreditsDialog()">
              Done
            </button>
          </div>
        </div>
      </div>
    }

    <app-credit-history-dialog
      [open]="creditsEnabled() && ledgerUser() !== null"
      [userId]="ledgerUser()?.id ?? null"
      [userLabel]="ledgerUser()?.username ?? null"
      (closed)="closeLedgerDialog()"
    />

    <!-- Registered Emails Dialog -->
    @if (emailsUser(); as target) {
      @let targetEmails = emailsFor(target);
      <div
        class="fixed inset-0 z-50 flex items-end justify-center bg-black/60 backdrop-blur-xs sm:items-center sm:p-4"
        (click)="closeEmailsDialog()"
      >
        <div
          class="flex max-h-[min(92dvh,calc(100dvh-env(safe-area-inset-top,0px)-1rem))] w-full max-w-lg flex-col overflow-hidden rounded-t-2xl border border-border bg-card pb-safe shadow-2xl sm:max-h-[85vh] sm:rounded-2xl sm:pb-0"
          role="dialog"
          aria-modal="true"
          [attr.aria-label]="'Registered emails for ' + target.username"
          (click)="$event.stopPropagation()"
        >
          <div class="mx-auto mt-2 h-1 w-10 rounded-full bg-muted-foreground/30 sm:hidden"></div>

          <div class="flex items-center justify-between gap-3 border-b border-border px-5 py-3.5">
            <div class="flex min-w-0 items-center gap-2.5">
              <span
                class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-border bg-muted text-foreground"
              >
                <ng-icon name="lucideMail" size="15" />
              </span>
              <div class="min-w-0">
                <div class="flex items-center gap-2">
                  <h2 class="truncate text-base font-semibold">Registered Emails</h2>
                  <span hlmBadge variant="secondary" class="font-mono text-[10px]">
                    {{ targetEmails.length }}
                  </span>
                </div>
                <p class="truncate text-xs text-muted-foreground">
                  Saved notification addresses for <span class="font-medium text-foreground">{{ target.username }}</span>
                </p>
              </div>
            </div>
            <button
              hlmBtn
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Close dialog"
              (click)="closeEmailsDialog()"
            >
              <ng-icon name="lucideX" size="16" />
            </button>
          </div>

          <div class="flex-1 space-y-4 overflow-y-auto p-5">
            @if (!emailEnabled()) {
              <div
                hlmAlert
                class="border-amber-500/35 bg-amber-500/10 text-amber-800 dark:text-amber-300"
              >
                <ng-icon name="lucideInfo" size="15" class="shrink-0" />
                <p hlmAlertDescription class="text-xs leading-relaxed text-current">
                  Outbound email notifications are currently disabled in Settings. Saved addresses remain visible here.
                </p>
              </div>
            }

            @if (targetEmails.length === 0) {
              <div class="rounded-xl border border-dashed border-border bg-muted/20 px-4 py-7 text-center">
                <div class="text-sm font-medium text-foreground">No registered email addresses</div>
                <p class="mt-1 text-xs text-muted-foreground">
                  {{ target.username }} has not saved any notification emails yet.
                </p>
              </div>
            } @else {
              <div class="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
                @for (item of targetEmails; track item.id) {
                  <div class="flex flex-col gap-2.5 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
                    <div class="min-w-0 flex-1 space-y-1">
                      <div class="flex flex-wrap items-center gap-1.5">
                        <span class="break-all font-mono text-xs font-semibold text-foreground">
                          {{ item.email }}
                        </span>
                        @if (item.label) {
                          <span hlmBadge variant="outline" class="text-[10px]">
                            {{ item.label }}
                          </span>
                        }
                        @if (item.isDefault) {
                          <span
                            hlmBadge
                            variant="secondary"
                            class="accent-tint-bg accent-text font-mono text-[10px]"
                          >
                            DEFAULT
                          </span>
                        }
                        @if (target.role === 'admin' && item.receiveAdminAlerts) {
                          <span hlmBadge variant="outline" class="font-mono text-[10px]">
                            ADMIN ALERTS
                          </span>
                        }
                      </div>
                      <div class="text-[11px] text-muted-foreground">
                        Added {{ formatTimestamp(item.createdAt) }}
                      </div>
                    </div>

                    <div class="flex shrink-0 items-center justify-end">
                      <button
                        hlmBtn
                        type="button"
                        variant="outline"
                        size="sm"
                        (click)="copyEmail(item.email)"
                      >
                        <ng-icon
                          [name]="copiedEmailKey() === item.email ? 'lucideCheck' : 'lucideCopy'"
                          size="13"
                        />
                        {{ copiedEmailKey() === item.email ? 'Copied' : 'Copy' }}
                      </button>
                    </div>
                  </div>
                }
              </div>
            }
          </div>

          <div class="flex items-center justify-between gap-2 border-t border-border px-5 py-3">
            @if (targetEmails.length > 1) {
              <button
                hlmBtn
                type="button"
                variant="ghost"
                size="sm"
                (click)="copyAllEmails(target)"
              >
                <ng-icon
                  [name]="copiedEmailKey() === '__all__' ? 'lucideCheck' : 'lucideCopy'"
                  size="13"
                />
                {{ copiedEmailKey() === '__all__' ? 'Copied All' : 'Copy All' }}
              </button>
            } @else {
              <span></span>
            }
            <button hlmBtn type="button" variant="outline" (click)="closeEmailsDialog()">
              Close
            </button>
          </div>
        </div>
      </div>
    }
  `,
})
export class UsersComponent implements OnInit {
  private readonly api = inject(ApiService);
  private readonly auth = inject(AuthService);
  protected readonly downloadsStore = inject(DownloadsStoreService);
  private readonly router = inject(Router);
  private readonly toast = inject(ToastService);

  protected readonly creditsEnabled = this.downloadsStore.creditsEnabled;
  protected readonly emailEnabled = this.auth.emailEnabled;
  protected readonly adjustPresets: readonly number[] = [-5, -1, 1, 5, 10];

  protected readonly users = signal<UserDTO[]>([]);
  protected readonly loading = signal<boolean>(false);
  protected readonly loadError = signal<string | null>(null);

  protected readonly createOpen = signal<boolean>(false);
  protected readonly createUsername = signal<string>('');
  protected readonly createPassword = signal<string>('');
  protected readonly createRole = signal<UserRole>('user');
  protected readonly createError = signal<string | null>(null);
  protected readonly savingCreate = signal<boolean>(false);

  protected readonly editingUser = signal<UserDTO | null>(null);
  protected readonly editRole = signal<UserRole>('user');
  protected readonly editPassword = signal<string>('');
  protected readonly editError = signal<string | null>(null);
  protected readonly savingEdit = signal<boolean>(false);

  protected readonly deletingUser = signal<UserDTO | null>(null);
  protected readonly deleteError = signal<string | null>(null);
  protected readonly savingDelete = signal<boolean>(false);

  protected readonly adjustingUser = signal<UserDTO | null>(null);
  protected readonly adjustDeltaInput = signal<string>('');
  protected readonly adjustNoteInput = signal<string>('');
  protected readonly adjustError = signal<string | null>(null);
  protected readonly savingAdjust = signal<boolean>(false);

  protected readonly overrideInput = signal<string>('');
  protected readonly overrideError = signal<string | null>(null);
  protected readonly savingOverride = signal<boolean>(false);

  protected readonly ledgerUser = signal<UserDTO | null>(null);
  protected readonly emailsUser = signal<UserDTO | null>(null);
  protected readonly copiedEmailKey = signal<string | null>(null);
  private copyResetTimer: ReturnType<typeof setTimeout> | null = null;

  protected readonly adminCount = computed(
    () => this.users().filter((u) => u.role === 'admin').length,
  );

  protected readonly adjustPreview = computed(() => {
    const target = this.adjustingUser();
    const raw = this.adjustDeltaInput().trim();
    if (!target || raw.length === 0) return null;
    const currentBalance = target.credits?.balance ?? 0;
    const check = validateCreditAdjustment(raw, currentBalance);
    return check.ok ? check : null;
  });

  private prevCreditsEnabled: boolean | null = null;

  constructor() {
    effect(() => {
      const enabled = this.creditsEnabled();
      if (!enabled) {
        this.adjustingUser.set(null);
        this.ledgerUser.set(null);
      } else if (this.prevCreditsEnabled === false && this.users().length > 0) {
        void this.loadUsers();
      }
      this.prevCreditsEnabled = enabled;
    });
  }

  ngOnInit(): void {
    void this.loadUsers();
  }

  protected async loadUsers(): Promise<void> {
    this.loading.set(true);
    this.loadError.set(null);
    try {
      const res = await this.api.get<UsersListResponse>('/api/users');
      this.users.set(res.users);
      const currentEmailsUser = this.emailsUser();
      if (currentEmailsUser) {
        const refreshed = res.users.find((u) => u.id === currentEmailsUser.id) ?? null;
        this.emailsUser.set(refreshed);
      }
    } catch (err) {
      this.loadError.set(err instanceof ApiError ? err.message : 'Unable to fetch users.');
    } finally {
      this.loading.set(false);
    }
  }

  protected isSelf(user: UserDTO): boolean {
    return this.auth.user()?.id === user.id;
  }

  protected isSoleAdmin(user: UserDTO): boolean {
    return user.role === 'admin' && this.adminCount() <= 1;
  }

  protected canDelete(user: UserDTO): boolean {
    return !this.isSelf(user) && !this.isSoleAdmin(user);
  }

  protected deleteDisabledReason(user: UserDTO): string {
    if (this.isSelf(user)) return 'Cannot delete your own account';
    if (this.isSoleAdmin(user)) return 'Cannot delete the sole remaining admin';
    return 'Delete user';
  }

  protected openCreateDialog(): void {
    this.createUsername.set('');
    this.createPassword.set('');
    this.createRole.set('user');
    this.createError.set(null);
    this.createOpen.set(true);
  }

  protected closeCreateDialog(): void {
    if (this.savingCreate()) return;
    this.createOpen.set(false);
  }

  protected async submitCreate(event: Event): Promise<void> {
    event.preventDefault();
    this.createError.set(null);

    const username = this.createUsername().trim();
    const password = this.createPassword();
    if (!USERNAME_PATTERN.test(username)) {
      this.createError.set(
        'Username must be 2–64 characters using letters, numbers, dots, hyphens, or underscores.',
      );
      return;
    }
    if (password.length < MIN_PASSWORD_LENGTH) {
      this.createError.set(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
      return;
    }

    this.savingCreate.set(true);
    try {
      const res = await this.api.post<UserResponse>('/api/users', {
        username,
        password,
        role: this.createRole(),
      });
      this.users.update((list) => [...list, res.user]);
      this.createOpen.set(false);
      this.toast.success(`Created user "${res.user.username}"`);
    } catch (err) {
      this.createError.set(err instanceof ApiError ? err.message : 'Failed to create user.');
    } finally {
      this.savingCreate.set(false);
    }
  }

  protected openEditDialog(user: UserDTO): void {
    this.editingUser.set(user);
    this.editRole.set(user.role);
    this.editPassword.set('');
    this.editError.set(null);
  }

  protected closeEditDialog(): void {
    if (this.savingEdit()) return;
    this.editingUser.set(null);
  }

  protected async submitEdit(event: Event): Promise<void> {
    event.preventDefault();
    const target = this.editingUser();
    if (!target) return;

    this.editError.set(null);

    const payload: UpdateUserPayload = {};
    const nextRole = this.editRole();
    const nextPassword = this.editPassword();

    if (nextRole !== target.role) {
      payload.role = nextRole;
    }
    if (nextPassword.length > 0) {
      if (nextPassword.length < MIN_PASSWORD_LENGTH) {
        this.editError.set(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
        return;
      }
      payload.password = nextPassword;
    }

    if (payload.role === undefined && payload.password === undefined) {
      this.editError.set('Change the role or enter a new password to save.');
      return;
    }

    this.savingEdit.set(true);
    try {
      const res = await this.api.patch<UserResponse>(`/api/users/${target.id}`, payload);
      this.users.update((list) => list.map((u) => (u.id === res.user.id ? res.user : u)));
      this.editingUser.set(null);

      if (this.isSelf(target)) {
        this.auth.clearSession();
        this.toast.warning(
          'Your account was updated and your session was revoked. Please sign in again.',
        );
        await this.router.navigate(['/login'], { replaceUrl: true });
        return;
      }

      this.toast.success(`Updated "${res.user.username}" and revoked active sessions`);
    } catch (err) {
      this.editError.set(err instanceof ApiError ? err.message : 'Failed to update user.');
    } finally {
      this.savingEdit.set(false);
    }
  }

  protected openDeleteDialog(user: UserDTO): void {
    if (!this.canDelete(user)) return;
    this.deleteError.set(null);
    this.deletingUser.set(user);
  }

  protected closeDeleteDialog(): void {
    if (this.savingDelete()) return;
    this.deletingUser.set(null);
  }

  protected async confirmDelete(): Promise<void> {
    const target = this.deletingUser();
    if (!target) return;

    this.savingDelete.set(true);
    this.deleteError.set(null);
    try {
      await this.api.delete<OkResponse>(`/api/users/${target.id}`);
      this.users.update((list) => list.filter((u) => u.id !== target.id));
      this.deletingUser.set(null);
      this.toast.success(`Deleted user "${target.username}"`);
    } catch (err) {
      this.deleteError.set(err instanceof ApiError ? err.message : 'Failed to delete user.');
    } finally {
      this.savingDelete.set(false);
    }
  }

  protected openCreditsDialog(user: UserDTO): void {
    if (user.role === 'admin') return;
    this.adjustingUser.set(user);
    this.adjustDeltaInput.set('');
    this.adjustNoteInput.set('');
    this.adjustError.set(null);
    const override = user.credits?.dailyAllowanceOverride;
    this.overrideInput.set(override !== null && override !== undefined ? String(override) : '');
    this.overrideError.set(null);
  }

  protected closeCreditsDialog(): void {
    if (this.savingAdjust() || this.savingOverride()) return;
    this.adjustingUser.set(null);
  }

  protected setAdjustDeltaPreset(preset: number): void {
    this.adjustDeltaInput.set(String(preset));
    this.adjustError.set(null);
  }

  protected async submitCreditAdjust(event: Event): Promise<void> {
    event.preventDefault();
    const target = this.adjustingUser();
    if (!target || this.savingAdjust()) return;

    this.adjustError.set(null);
    const currentBalance = target.credits?.balance ?? 0;
    const validation = validateCreditAdjustment(this.adjustDeltaInput(), currentBalance);
    if (!validation.ok) {
      this.adjustError.set(validation.error);
      return;
    }

    const trimmedNote = this.adjustNoteInput().trim();
    this.savingAdjust.set(true);
    try {
      const res = await this.api.post<AdjustUserCreditsResponse>(
        `/api/users/${target.id}/credits/adjust`,
        {
          delta: validation.delta,
          note: trimmedNote.length > 0 ? trimmedNote : null,
        },
      );
      this.updateUserCredits(target.id, res.creditSummary);
      this.adjustDeltaInput.set('');
      this.adjustNoteInput.set('');
      this.toast.success(
        `Adjusted ${target.username}'s credits (${formatCreditDelta(validation.delta)})`,
      );
    } catch (err) {
      this.adjustError.set(
        err instanceof ApiError ? err.message : 'Failed to adjust user credits.',
      );
    } finally {
      this.savingAdjust.set(false);
    }
  }

  protected async submitOverride(event: Event): Promise<void> {
    event.preventDefault();
    const target = this.adjustingUser();
    if (!target || this.savingOverride()) return;

    this.overrideError.set(null);
    const validation = validateDailyAllowanceOverride(this.overrideInput());
    if (!validation.ok) {
      this.overrideError.set(validation.error);
      return;
    }

    this.savingOverride.set(true);
    try {
      const res = await this.api.patch<UpdateUserCreditsResponse>(
        `/api/users/${target.id}/credits`,
        { dailyAllowanceOverride: validation.value },
      );
      this.updateUserCredits(target.id, res.creditSummary);
      this.overrideInput.set(
        res.creditSummary.dailyAllowanceOverride !== null
          ? String(res.creditSummary.dailyAllowanceOverride)
          : '',
      );
      this.toast.success(
        validation.value === null
          ? `Reset ${target.username} to global daily allowance`
          : `Set ${target.username}'s daily allowance to ${validation.value}`,
      );
    } catch (err) {
      this.overrideError.set(
        err instanceof ApiError ? err.message : 'Failed to update daily allowance override.',
      );
    } finally {
      this.savingOverride.set(false);
    }
  }

  protected openLedgerDialog(user: UserDTO): void {
    this.ledgerUser.set(user);
  }

  protected openLedgerFromCreditsDialog(user: UserDTO): void {
    if (this.savingAdjust() || this.savingOverride()) return;
    this.adjustingUser.set(null);
    this.ledgerUser.set(user);
  }

  protected closeLedgerDialog(): void {
    this.ledgerUser.set(null);
  }

  protected emailSummaryFor(user: UserDTO) {
    return summarizeUserEmails(user);
  }

  protected emailsFor(user: UserDTO): UserEmailDTO[] {
    return getUserEmails(user);
  }

  protected openEmailsDialog(user: UserDTO): void {
    this.copiedEmailKey.set(null);
    this.emailsUser.set(user);
  }

  protected closeEmailsDialog(): void {
    this.emailsUser.set(null);
    this.copiedEmailKey.set(null);
    if (this.copyResetTimer !== null) {
      clearTimeout(this.copyResetTimer);
      this.copyResetTimer = null;
    }
  }

  protected onEscape(): void {
    if (this.emailsUser()) {
      this.closeEmailsDialog();
    }
  }

  protected async copyEmail(email: string): Promise<void> {
    await this.copyText(email, email, `Copied ${email}`);
  }

  protected async copyAllEmails(user: UserDTO): Promise<void> {
    const emails = getUserEmails(user);
    if (emails.length === 0) return;
    await this.copyText(
      formatEmailsForCopy(emails),
      '__all__',
      `Copied ${emails.length} email addresses`,
    );
  }

  private async copyText(text: string, key: string, toastMessage: string): Promise<void> {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        this.copiedEmailKey.set(key);
        if (this.copyResetTimer !== null) {
          clearTimeout(this.copyResetTimer);
        }
        this.copyResetTimer = setTimeout(() => {
          this.copiedEmailKey.set(null);
          this.copyResetTimer = null;
        }, 1800);
        this.toast.success(toastMessage);
      } else {
        this.toast.error('Clipboard is unavailable in this browser context.');
      }
    } catch {
      this.toast.error('Failed to copy to clipboard.');
    }
  }

  protected formatDelta(delta: number): string {
    return formatCreditDelta(delta);
  }

  protected formatRefill(nextRefillAt: number | null, tz: string): string {
    return formatRefillTime(nextRefillAt, tz);
  }

  private updateUserCredits(userId: number, creditSummary: CreditSummaryDTO): void {
    this.users.update((list) =>
      list.map((u) => (u.id === userId ? { ...u, credits: creditSummary } : u)),
    );
    const currentAdjusting = this.adjustingUser();
    if (currentAdjusting && currentAdjusting.id === userId) {
      this.adjustingUser.set({ ...currentAdjusting, credits: creditSummary });
    }
  }

  protected asInputValue(event: Event): string {
    return (event.target as HTMLInputElement).value;
  }

  protected asRole(event: Event): UserRole {
    return (event.target as HTMLSelectElement).value === 'admin' ? 'admin' : 'user';
  }

  protected formatTimestamp(epochMs: number): string {
    try {
      return new Intl.DateTimeFormat(undefined, {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
      }).format(new Date(epochMs));
    } catch {
      return '';
    }
  }
}
