import type { FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';
import { errors } from '../lib/errors.js';

/**
 * JSON bodies are parsed here, but a parse failure is NOT thrown: it is stored on the request and reported by
 * parseBody() in the handler, after the 401/404/403 checks (D-009). Any other content type is recorded the same way
 * as 400 validation_error instead of Fastify's 415 (D-010). Routes that take no body never look, so a stray body is
 * ignored (D-050). Oversized bodies still fail immediately with 413 (Fastify enforces bodyLimit while reading).
 */
async function bodyParserPlugin(app: FastifyInstance) {
  const defaultJson = app.getDefaultJsonParser('error', 'error');
  app.removeContentTypeParser(['application/json', 'text/plain']);

  app.addContentTypeParser('application/json', { parseAs: 'string' }, (request, raw, done) => {
    const body = typeof raw === 'string' ? raw : raw.toString('utf8');
    if (body.trim() === '') return done(null, undefined);
    defaultJson(request, body, (err, parsed) => {
      if (err) {
        request.bodyParseError = errors.validation('body: malformed JSON');
        return done(null, undefined);
      }
      done(null, parsed);
    });
  });

  app.addContentTypeParser('*', { parseAs: 'buffer' }, (request, body, done) => {
    if (body.length > 0) {
      request.bodyParseError = errors.validation('body: Content-Type must be application/json');
    }
    done(null, undefined);
  });
}

export const bodyParser = fp(bodyParserPlugin, { name: 'body-parser' });
