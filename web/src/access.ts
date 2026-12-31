export type AccessMode = "open" | "invite-only";

export type OrgRole = "tenant_owner" | "tenant_admin" | "practitioner" | "searcher" | "member";

export type UserIdentity = {
  id?: string;
  email: string;
  emailVerified: boolean;
  firstName?: string | null;
  lastName?: string | null;
  profilePictureUrl?: string | null;
  orgId?: string;
  orgRole?: OrgRole;
  orgName?: string;
};

export type OwnerIdentity = UserIdentity;

export type ProjectAccess = {
  origin: string;
  accessMode?: AccessMode;
  ownerEmail?: string;
  projectId?: string;
};

export type ReadIdentity = () => Promise<UserIdentity | null>;

export const emailPattern = /^[^\s@]+@[^\s@]+$/;
export const projectIdPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function isOwnerIdentity(access: ProjectAccess, identity: UserIdentity): boolean {
  return Boolean(
    identity.emailVerified === true &&
    access.ownerEmail &&
    emailPattern.test(access.ownerEmail) &&
    identity.email.toLowerCase() === access.ownerEmail.toLowerCase(),
  );
}

export function userProjectId(userId: string): string | null {
  const normalized = userId.toLowerCase().replace(/^user_/, "").replace(/[^a-z0-9]/g, "").slice(0, 48);
  if (!normalized) return null;
  const candidate = `u-${normalized}`;
  return projectIdPattern.test(candidate) ? candidate : null;
}

export function workspaceProjectId(access: ProjectAccess, identity: UserIdentity): string | null {
  if (isOwnerIdentity(access, identity) && access.projectId && projectIdPattern.test(access.projectId)) {
    return access.projectId;
  }
  if ((access.accessMode ?? "invite-only") !== "open") return null;
  return identity.id ? userProjectId(identity.id) : null;
}

export function authorizationFailure(
  access: ProjectAccess | null,
  identity: UserIdentity | null,
  projectId: string,
): 401 | 403 | 404 | 503 | null {
  if (!access) return 503;
  const mode = access.accessMode ?? "invite-only";
  if (mode === "invite-only") {
    if (!access.ownerEmail || !emailPattern.test(access.ownerEmail) || !access.projectId || !projectIdPattern.test(access.projectId)) {
      return 503;
    }
  } else {
    if (access.ownerEmail && !emailPattern.test(access.ownerEmail)) return 503;
    if (access.projectId && !projectIdPattern.test(access.projectId)) return 503;
  }
  if (!identity) return 401;
  if (identity.emailVerified !== true) return 403;
  if (mode === "invite-only") {
    if (!isOwnerIdentity(access, identity)) return 403;
    if (projectId !== access.projectId) return 404;
    return null;
  }
  const expected = workspaceProjectId(access, identity);
  if (!expected) return 403;
  if (projectId !== expected) return 404;
  return null;
}

export function ownerAuthorizationFailure(
  access: ProjectAccess | null,
  identity: UserIdentity | null,
): 401 | 403 | 503 | null {
  if (!access || !access.ownerEmail || !emailPattern.test(access.ownerEmail)) return 503;
  if (!identity) return 401;
  if (!isOwnerIdentity(access, identity)) return 403;
  return null;
}
