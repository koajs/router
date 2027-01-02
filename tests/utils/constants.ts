export const METHODS = {
  DELETE: 'DELETE',
  GET: 'GET',
  HEAD: 'HEAD',
  OPTIONS: 'OPTIONS',
  PATCH: 'PATCH',
  POST: 'POST',
  PUT: 'PUT'
} as const;

export type TestMethod = (typeof METHODS)[keyof typeof METHODS];

export const CATALOG_MOUNT = /^\/catalog\//;
export const CATALOG_INSENSITIVE_MOUNT = /^\/catalog\//i;
export const ADMIN_MOUNT = /^\/admin/;
export const EXCLUDE_ADMIN_HEALTH_MOUNT = /^(?!\/admin\/health)/;
export const EXCLUDE_ADMIN_SECRET_MOUNT = /^(?!\/admin\/secret)/;
export const EXCLUDE_PUBLIC_MOUNT = /^\/(?!public(?:\/|$))/;
export const FOO_SUFFIX_MOUNT = /foo$/;
export const ROOT_MOUNT = /^\/$/;
