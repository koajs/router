/**
 * Parameter validation helpers.
 *
 * These utilities exist to help migrate legacy `:param(regex)` usage from older
 * router/path-to-regexp versions to v14+ (path-to-regexp v8), where inline
 * parameter regexes are no longer supported in route strings.
 */

import createHttpError from 'http-errors';

import type { RouterMiddleware, RouterParameterMiddleware } from '../types';

/**
 * Options for createParameterValidationMiddleware helper
 */
export type ParameterValidationOptions = {
  /**
   * HTTP status to use when the value does not match
   * @default 400
   */
  status?: number;

  /**
   * Error message to use when the value does not match
   * @default `Invalid value for parameter "<parameterName>"`
   */
  message?: string;

  /**
   * Whether the error message should be exposed to the client.
   * Passed through to HttpError#expose.
   */
  expose?: boolean;

  /**
   * Optional custom error factory. If provided, it is used
   * instead of the default HttpError.
   */
  createError?: (parameterName: string, value: string) => Error;
};

/**
 * Convenience helper to recreate legacy `:param(regex)` validation.
 *
 * @example
 * const validateUuid = createParameterValidationMiddleware('id', uuidRegex);
 * router.param('id', validateUuid).get('/role/:id', handler);
 * router.get('/role/:id', createParameterValidationMiddleware('id', uuidRegex)
 */
export function createParameterValidationMiddleware(
  parameterName: string,
  pattern: RegExp,
  options: ParameterValidationOptions = {}
): RouterMiddleware<any, any, any> & RouterParameterMiddleware<any, any, any> {
  if (!(pattern instanceof RegExp)) {
    throw new TypeError('pattern must be a RegExp instance');
  }

  // clone the RegExp once so we do not mutate the caller's instance
  const matcher = new RegExp(pattern.source, pattern.flags);

  const createDefaultHttpError = (message: string) => {
    const httpError = createHttpError(options.status ?? 400, message);
    if (options.expose !== undefined) {
      httpError.expose = options.expose;
    }

    return httpError;
  };

  const validateValue = (value: string) => {
    // ensure deterministic behavior even when /g or /y flags are present
    if (matcher.global || matcher.sticky) {
      matcher.lastIndex = 0;
    }

    if (matcher.test(value)) {
      return;
    }

    if (options.createError) {
      throw options.createError(parameterName, value);
    }

    throw createDefaultHttpError(
      options.message ??
        `Invalid value for parameter "${parameterName}": "${value}"`
    );
  };

  const middleware = async (
    ...args:
      | Parameters<RouterMiddleware>
      | Parameters<RouterParameterMiddleware>
  ) => {
    const isParamHandler = args.length === 3;
    const value = isParamHandler ? args[0] : args[0].params?.[parameterName];
    if (typeof value !== 'string') {
      throw createDefaultHttpError(
        options.message ??
          `Missing required parameter "${parameterName}" in route params`
      );
    }

    validateValue(value);
    const next = isParamHandler ? args[2] : args[1];
    const downstream = next();
    return downstream;
  };

  return middleware;
}
