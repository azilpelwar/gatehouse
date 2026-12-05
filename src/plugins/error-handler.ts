import type { FastifyError, FastifyInstance, FastifyReply } from 'fastify';
import fp from 'fastify-plugin';
import { hasZodFastifySchemaValidationErrors } from 'fastify-type-provider-zod';
import { ZodError } from 'zod';
import { AppError, errors, type ErrorBody } from '../lib/errors.js';
import { formatZodError } from '../lib/validate.js';

/**
 * The single error formatter (D-002): every error source becomes {"error": {"code", "message"}}, no other keys.
 * Only AppError and validation messages reach the client; anything else gets a fixed message per status.
 */
export function toAppError(err: unknown): AppError {
  if (err instanceof AppError) return err;
  if (err instanceof ZodError) return errors.validation(formatZodError(err));
  if (hasZodFastifySchemaValidationErrors(err)) return errors.validation(err.message);

  const fe = err as Partial<FastifyError> | undefined;
  const status = typeof fe?.statusCode === 'number' ? fe.statusCode : 500;
  if (fe?.code === 'FST_ERR_BAD_URL') return errors.validation('Malformed URL');
  if (fe?.code === 'FST_ERR_MAX_PARAM_LENGTH') return errors.notFound(); // too long to be an id (D-008)
  if (fe?.validation) return errors.validation(fe.message ?? 'Invalid input');
  if (status === 413) return errors.payloadTooLarge();
  if (status === 415) return errors.validation('Unsupported Content-Type; send application/json'); // D-010
  if (status === 401) return errors.unauthenticated();
  if (status === 404) return errors.notFound();
  if (status === 429) return errors.rateLimited();
  if (status >= 400 && status < 500) return errors.validation('Invalid request');
  return new AppError(500, 'internal_error', 'Internal server error');
}

export function errorBody(err: AppError): ErrorBody {
  return { error: { code: err.code, message: err.message } };
}

export function sendError(reply: FastifyReply, err: AppError): FastifyReply {
  return reply.code(err.statusCode).type('application/json; charset=utf-8').send(errorBody(err));
}

async function errorHandlerPlugin(app: FastifyInstance) {
  app.setErrorHandler((err, request, reply) => {
    const appErr = toAppError(err);
    if (appErr.statusCode >= 500) {
      // Details only in logs, never in the response.
      request.log.error({ err }, 'unhandled error');
    } else {
      request.log.info({ code: appErr.code, statusCode: appErr.statusCode }, 'request rejected');
    }
    return sendError(reply, appErr);
  });

  // Unknown path, or a known path with the wrong method (D-044).
  app.setNotFoundHandler((_request, reply) => {
    return sendError(reply, errors.notFound('Route not found'));
  });
}

export const errorHandler = fp(errorHandlerPlugin, { name: 'error-handler' });
