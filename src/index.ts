/**
 * @koa/router - RESTful resource routing middleware for Koa
 *
 * @module @koa/router
 */

export type {
  RouterInstance,
  RouterOptions,
  ParameterValidationOptions,
  LayerOptions,
  UrlOptions,
  RouterParameterMiddleware,
  RouterMiddleware,
  RouterMethodFunction,
  RouterContext,
  MatchResult,
  AllowedMethodsOptions,
  Layer,
  HttpMethod,
  RouterEventHandler,
  RouterEvent,
  RouterEventSelector
} from './types';

export { RouterEvents } from './constants';

export { createParameterValidationMiddleware } from './utils';

export { default, Router } from './router';
