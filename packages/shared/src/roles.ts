import { ROLES, type Role } from './types';

export function roleRank(role: Role | null | undefined): number {
  return role ? ROLES.indexOf(role) : -1;
}

/** True when `role` is at least as powerful as `min`. */
export function roleAtLeast(role: Role | null | undefined, min: Role): boolean {
  return roleRank(role) >= roleRank(min);
}

export function isRole(v: unknown): v is Role {
  return typeof v === 'string' && (ROLES as readonly string[]).includes(v);
}

export const canEdit = (r: Role | null | undefined) => roleAtLeast(r, 'editor');
export const canComment = (r: Role | null | undefined) => roleAtLeast(r, 'commenter');
