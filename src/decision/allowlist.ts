/**
 * The logged-in account is always allowed.
 * An empty allowlist means nobody else is. A non-empty list adds those user IDs.
 * allowAnyone opens DMs to every sender.
 */
export function isUserAllowed(
  userId: string,
  ownerId: string,
  allowedUserIds: readonly string[],
  allowAnyone = false,
): boolean {
  if (allowAnyone) return true;
  if (userId === ownerId) return true;
  return allowedUserIds.includes(userId);
}
