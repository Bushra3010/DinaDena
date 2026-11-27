import type { Role } from './types';

export const ROLES: Role[] = ['customer', 'worker', 'admin'];

export const isRole = (v: unknown): v is Role =>
  typeof v === 'string' && (ROLES as string[]).includes(v);

/** Each role signs in on its own route, so the path is the single source of truth. */
export const loginPath = (role: Role) => `/login/${role}`;
