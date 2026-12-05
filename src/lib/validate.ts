import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AppError, errors } from './errors.js';

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by the content parser when the body can't be read as JSON; reported by parseBody (D-009, D-010). */
    bodyParseError?: AppError;
  }
}

/**
 * Postgres `text` cannot hold U+0000: such a value would fail in SQL with a 500. Apply to every string field that is
 * stored or used in a query: `z.string().max(200).refine(noNul, NO_NUL)`.
 */
export const noNul = (s: string): boolean => !s.includes('\u0000');
export const NO_NUL = 'must not contain NUL characters';

/** One message naming every problem's field path, e.g. "items.0.quantity: must be at least 1". */
export function formatZodError(error: z.ZodError, root = 'body'): string {
  return error.issues
    .slice(0, 5)
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join('.') : root;
      return `${path}: ${issue.message}`;
    })
    .join('; ');
}

/**
 * Validates a JSON body. Call it in the handler, after the access checks in onRequest/preHandler, so errors come
 * out in SPEC order 401 → 404 → 403 → 400 (D-009). Schemas must be strict at every level (D-050): use z.strictObject.
 */
export function parseBody<S extends z.ZodType>(request: FastifyRequest, schema: S): z.infer<S> {
  if (request.bodyParseError) throw request.bodyParseError;
  const result = schema.safeParse(request.body);
  if (!result.success) throw errors.validation(formatZodError(result.error));
  return result.data;
}

/** Validates a query string; unknown query params are ignored (D-050). */
export function parseQuery<S extends z.ZodType>(request: FastifyRequest, schema: S): z.infer<S> {
  const result = schema.safeParse(request.query ?? {});
  if (!result.success) throw errors.validation(formatZodError(result.error, 'query'));
  return result.data;
}
