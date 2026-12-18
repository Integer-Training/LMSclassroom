import { describe, expect, it } from 'vitest';
import { profilePublicColumns } from '@cio/db/utils/profile-columns';
import * as schema from '@cio/db/schema';

// profile.phone is admin-only PII: every shared whole-profile select uses profilePublicColumns, which must never
// contain it (so it can't reach sessions, newsfeed, cohort, lesson or submission payloads).
describe('profile.phone privacy', () => {
  it('the column exists on the table', () => expect(schema.profile.phone).toBeDefined());
  it('profilePublicColumns omits phone but keeps the rest', () => {
    expect('phone' in profilePublicColumns).toBe(false);
    expect(Object.keys(profilePublicColumns)).toEqual(expect.arrayContaining(['id', 'email', 'fullname', 'status']));
  });
});
