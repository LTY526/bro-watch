import { describe, expect, it } from 'bun:test';
import type { UserDTO, UserEmailDTO } from '../../core/models';
import { formatEmailsForCopy, getUserEmails, summarizeUserEmails } from './users.utils';

function makeEmail(overrides: Partial<UserEmailDTO> = {}): UserEmailDTO {
  return {
    id: 1,
    email: 'alice@example.com',
    label: null,
    isDefault: true,
    receiveAdminAlerts: false,
    createdAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe('users.utils email summary helpers', () => {
  it('returns empty summary when emails is omitted or empty', () => {
    const omitted: Pick<UserDTO, 'emails'> = {};
    expect(getUserEmails(omitted)).toEqual([]);
    expect(summarizeUserEmails(omitted)).toEqual({
      primaryEmail: null,
      extraCount: 0,
      totalCount: 0,
    });
    expect(summarizeUserEmails({ emails: [] })).toEqual({
      primaryEmail: null,
      extraCount: 0,
      totalCount: 0,
    });
  });

  it('summarizes single and multiple registered emails', () => {
    const single = summarizeUserEmails({
      emails: [makeEmail({ id: 1, email: 'primary@example.com' })],
    });
    expect(single).toEqual({
      primaryEmail: 'primary@example.com',
      extraCount: 0,
      totalCount: 1,
    });

    const multiple = summarizeUserEmails({
      emails: [
        makeEmail({ id: 2, email: 'primary@example.com', isDefault: true }),
        makeEmail({ id: 3, email: 'work@example.com', isDefault: false }),
        makeEmail({ id: 4, email: 'backup@example.com', isDefault: false }),
      ],
    });
    expect(multiple).toEqual({
      primaryEmail: 'primary@example.com',
      extraCount: 2,
      totalCount: 3,
    });
  });

  it('formats email list for clipboard copy', () => {
    expect(
      formatEmailsForCopy([
        makeEmail({ id: 1, email: 'a@example.com' }),
        makeEmail({ id: 2, email: 'b@example.com' }),
      ]),
    ).toBe('a@example.com, b@example.com');
  });
});
