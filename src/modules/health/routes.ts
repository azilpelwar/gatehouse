import type { FastifyInstance } from 'fastify';
import { pool } from '../../db/pool.js';

export async function healthRoutes(app: FastifyInstance) {
  // SPEC: 200 {"status":"ok"} once the app is ready (migrations ran before listen; DB must answer).
  app.get('/health', async () => {
    await pool.query('SELECT 1');
    return { status: 'ok' };
  });
}
