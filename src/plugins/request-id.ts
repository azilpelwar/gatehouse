import type { FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';

// Request ids are generated server-side (genReqId in app.ts), never taken from the client, and echoed back.
async function requestIdPlugin(app: FastifyInstance) {
  app.addHook('onSend', async (request, reply) => {
    reply.header('x-request-id', request.id);
  });
}

export const requestId = fp(requestIdPlugin, { name: 'request-id' });
