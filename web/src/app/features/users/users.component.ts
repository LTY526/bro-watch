import { ChangeDetectionStrategy, Component, OnInit, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { NgIcon, provideIcons } from '@ng-icons/core';
import {
  lucideAlertCircle,
  lucideAlertTriangle,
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
import type {
  OkResponse,
  UpdateUserPayload,
  UserDTO,
  UserResponse,
  UserRole,
  UsersListResponse,
} from '../../core/models';
import { ToastService } from '../../core/toast.service';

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
      lucideX,
    }),
  ],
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
                    <td hlmTd class="px-4 text-xs text-muted-foreground">
                      {{ formatTimestamp(u.createdAt) }}
                    </td>
                    <td hlmTd class="px-4 text-right">
                      <div class="inline-flex items-center justify-end gap-2">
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
                  <div class="text-xs text-muted-foreground">
                    Created {{ formatTimestamp(u.createdAt) }}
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

              <div class="flex items-center gap-2">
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
  `,
})
export class UsersComponent implements OnInit {
  private readonly api = inject(ApiService);
  private readonly auth = inject(AuthService);
  private readonly router = inject(Router);
  private readonly toast = inject(ToastService);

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

  protected readonly adminCount = computed(
    () => this.users().filter((u) => u.role === 'admin').length,
  );

  ngOnInit(): void {
    void this.loadUsers();
  }

  protected async loadUsers(): Promise<void> {
    this.loading.set(true);
    this.loadError.set(null);
    try {
      const res = await this.api.get<UsersListResponse>('/api/users');
      this.users.set(res.users);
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
