import { getTableColumns } from 'drizzle-orm';

import * as schema from '@db/schema';

/**
 * Every `profile` column EXCEPT `phone`. profile.phone is admin-only PII (the learner's UK mobile for the welcome
 * text): any query that selects a whole profile row for general use must select THESE columns, never
 * `schema.profile`, so the number can't leak through newsfeed/cohort/lesson/submission/session payloads.
 */
const { phone: _omitPhone, ...profilePublicColumns } = getTableColumns(schema.profile);

export { profilePublicColumns };
