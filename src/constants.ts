/** Node types http.METHODS as string[], so keep the typed verbs here. */
export const HTTP_METHODS = [
  'acl',
  'bind',
  'checkout',
  'connect',
  'copy',
  'delete',
  'get',
  'head',
  'link',
  'lock',
  'm-search',
  'merge',
  'mkactivity',
  'mkcalendar',
  'mkcol',
  'move',
  'notify',
  'options',
  'patch',
  'post',
  'propfind',
  'proppatch',
  'purge',
  'put',
  'query',
  'rebind',
  'report',
  'search',
  'source',
  'subscribe',
  'trace',
  'unbind',
  'unlink',
  'unlock',
  'unsubscribe'
] as const;

export const DEFAULT_METHODS = [
  'HEAD',
  'OPTIONS',
  'GET',
  'PUT',
  'PATCH',
  'POST',
  'DELETE'
] as const;

export const RouterEvents = {
  NotFound: 'not-found'
} as const;

export const MIDDLEWARE_BOUNDARY_PATH = String.raw`(?:\/|$)`;
export const MIDDLEWARE_BOUNDARIES = [
  MIDDLEWARE_BOUNDARY_PATH,
  String.raw`(?:\\\/|$)`
];
export const MIDDLEWARE_WILDCARD = 'rest';
export const MIDDLEWARE_WILDCARD_PATH = `{/*${MIDDLEWARE_WILDCARD}}`;

export const PREFIX_SYNTAX = /[!$()*+:?[\\\]^{}]/;
export const TRAILING_SLASH = /\/$/;
export const MIDDLEWARE_TRAILING_SLASHES = /(?<=[^/\\])\/+$/;
export const LEADING_SLASHES = /^\/{2,}/;
export const LEADING_OPTIONAL_SLASH = /^\{*\//;
export const LEGACY_WILDCARD = '(.*)';

export const ENCODED_UNRESERVED =
  /%(?:2[de]|3\d|[46][1-9a-f]|[57][\da]|5f|7e)/gi;
export const ENCODED_EXCEPT_SLASH_AND_PERCENT = /(?:%(?!2f|25)[\da-f]{2})+/gi;
export const ENCODED_BYTES = /(?:%[\da-f]{2})+/gi;

export const ALLOW_HEADER = 'Allow';
export const DEBUG_NAMESPACE = 'koa-router';
export const DEBUG_REQUEST = '%s %s';
export const DEBUG_ROUTE = 'defined route %s %s';
export const DEBUG_MATCH = 'test %s %s';

export const MISSING_MIDDLEWARE =
  'You must provide at least one middleware function to router.use()';
export const MISSING_ALL_PATH =
  'You have to provide a path when adding an all handler';
export const INVALID_PARAMETER_PATTERN = 'pattern must be a RegExp instance';
export const REGEXP_URL_ERROR =
  'Cannot generate URL for routes defined with RegExp paths. Use string paths with named parameters instead.';
