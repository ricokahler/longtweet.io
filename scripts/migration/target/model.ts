// The parts of the new app's model the migration writes. Everything comes
// from the app's own modules so the migration cannot drift from it.

import { LEGACY_FILES, LEGACY_PREFIX } from '../../../src/shared/routing';

export type { HandleRecord, PostContent, PostRecord, UserRecord } from '../../../src/shared/types';
export { contentKey, pageKey } from '../../../src/shared/constants';
export { postRecordKey, userPostKey, userPostsPrefix } from '../../../src/server/posts/store';

export const LEGACY_SOURCE = 'legacy-2020' as const;

/** Same layout as src/server/app.ts. */
export const userKey = (userId: string) => `users/${userId}`;
export const handleKey = (provider: 'x' | 'local', handle: string) =>
  `handles/${provider}:${handle.toLowerCase()}`;

/** X users get the id x-<X numeric user id>, so the legacy user_id maps directly. */
export const xUserId = (xId: string) => `x-${xId}`;

/**
 * Root-level files of the legacy site that posts embed. The new stack serves
 * /<name> from blob legacy/<name> for each name in LEGACY_FILES.
 */
export { LEGACY_FILES, LEGACY_PREFIX };
export const legacyFileKey = (path: string) => `${LEGACY_PREFIX}${path.replace(/^\/+/, '')}`;
