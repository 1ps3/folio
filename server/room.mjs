import { db } from './db.mjs';
import { parseRoom, ROOM_LIMIT } from '../src/lib/roomValidator.mjs';

export async function roomRoutes(app) {
  // Encapsulate the raw parser here. The normal Fastify JSON decoder silently
  // replaces malformed UTF-8 and cannot measure the original wire bytes.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, bytes, done) => done(null, bytes));

  app.get('/api/room', async () => {
    const row = db.prepare('SELECT payload FROM library_rooms WHERE id = 1').get();
    return { room: row ? JSON.parse(row.payload) : null };
  });

  const invalid = { error: 'Invalid folio.room.v2 document' };
  const oversized = { error: 'Room exceeds 5 MiB' };
  app.put(
    '/api/room',
    {
      bodyLimit: 5 * 1024 * 1024,
      errorHandler(err, _req, reply) {
        if (err.statusCode === 413) return reply.code(413).send(oversized);
        if (err.statusCode === 415 || err.statusCode === 400) return reply.code(400).send(invalid);
        throw err;
      }
    },
    async (req, reply) => {
      if (!Buffer.isBuffer(req.body)) return reply.code(400).send(invalid);
      if (req.body.byteLength > ROOM_LIMIT) return reply.code(413).send(oversized);
      let payload;
      try {
        payload = new TextDecoder('utf-8', { fatal: true }).decode(req.body);
        parseRoom(payload);
      } catch {
        return reply.code(400).send(invalid);
      }
      // One SQLite statement is the entire replacement transaction.
      db.prepare(
        `INSERT INTO library_rooms (id,payload,updated_at) VALUES (1,?,?)
      ON CONFLICT(id) DO UPDATE SET payload=excluded.payload, updated_at=excluded.updated_at`
      ).run(payload, new Date().toISOString());
      return { ok: true };
    }
  );

  app.delete('/api/room', async () => {
    db.prepare('DELETE FROM library_rooms WHERE id = 1').run();
    return { ok: true };
  });
}
