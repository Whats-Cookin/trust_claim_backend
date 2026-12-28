// Accounts that may not sign in or post, whichever way they come in. The account stays, so its
// email can't be used to register again.
//   LT_BLOCKED_USERS='283,290'

/** Read at use: dotenv loads after module imports are evaluated. */
export function isBlocked(userId: unknown): boolean {
  const id = String(userId ?? '').trim();
  return !!id && (process.env.LT_BLOCKED_USERS || '').split(',').some((blocked) => blocked.trim() === id);
}
