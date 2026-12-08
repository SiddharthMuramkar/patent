export type OwnerIdentity = { email: string; emailVerified: boolean };
export type ProjectAccess = { ownerEmail: string; projectId: string; origin: string };
export type ReadIdentity = () => Promise<OwnerIdentity | null>;

export const emailPattern = /^[^\s@]+@[^\s@]+$/;
export const projectIdPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function authorizationFailure(
  access: ProjectAccess | null,
  identity: OwnerIdentity | null,
  projectId: string,
): 401 | 403 | 404 | 503 | null {
  if (!access || !emailPattern.test(access.ownerEmail) || !projectIdPattern.test(access.projectId)) return 503;
  if (!identity) return 401;
  if (identity.emailVerified !== true || identity.email.toLowerCase() !== access.ownerEmail.toLowerCase()) return 403;
  if (projectId !== access.projectId) return 404;
  return null;
}
