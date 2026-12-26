import type { UserDTO, UserEmailDTO } from '../../core/models';

export interface UserEmailsSummary {
  primaryEmail: string | null;
  extraCount: number;
  totalCount: number;
}

export function getUserEmails(user: Pick<UserDTO, 'emails'> | null | undefined): UserEmailDTO[] {
  return user?.emails ?? [];
}

export function summarizeUserEmails(
  user: Pick<UserDTO, 'emails'> | null | undefined,
): UserEmailsSummary {
  const emails = getUserEmails(user);
  if (emails.length === 0) {
    return { primaryEmail: null, extraCount: 0, totalCount: 0 };
  }
  return {
    primaryEmail: emails[0].email,
    extraCount: emails.length - 1,
    totalCount: emails.length,
  };
}

export function formatEmailsForCopy(emails: readonly UserEmailDTO[]): string {
  return emails.map((entry) => entry.email).join(', ');
}
