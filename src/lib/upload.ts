import { Busboy } from '@fastify/busboy';
import type { FastifyRequest } from 'fastify';
import { type AppError, errors } from './errors.js';

/** SPEC:303: CSV import files over 1 MB (1,048,576 bytes) → 413. */
export const CSV_IMPORT_MAX_BYTES = 1_048_576;
/** SPEC:313: cover images over 5 MB (5,242,880 bytes) → 413. */
export const COVER_MAX_BYTES = 5_242_880;

/** Limits on the rest of the multipart body (D-082): a few small text fields may come along; they are ignored. */
const LIMITS = { files: 1, fields: 10, fieldSize: 1024, parts: 11, headerPairs: 100 } as const;

/**
 * Reads and validates the WHOLE `multipart/form-data` body and returns its `file` part (SPEC:282, 284; D-045, D-082).
 * It resolves only after the closing boundary has been parsed, so a route never writes for a body that turns out to
 * be bad further on. Call it only after every 401/404/403 check, so a caller who can't see the event never gets a
 * 413 or 400 about the upload (CR-1.22, CR-1.23). Only routes in app.ts's upload scope can use it: that scope never
 * reads bodies itself; everywhere else multipart bodies are rejected like any non-JSON body (D-010).
 *
 * - not `multipart/form-data`, or no boundary → 400 `validation_error`
 * - the file is larger than `maxBytes` (exactly `maxBytes` is fine) → 413 `payload_too_large`
 * - a second file part, more than 10 text fields or 11 parts, or a text field over 1,024 bytes → 413
 * - no file part named `file` → 400 `validation_error`
 * - a malformed body, or one that ends before the closing boundary → 400 `validation_error`
 * - the body takes longer than `uploadTimeoutMs` to arrive → the connection is closed (no response)
 */
export async function readUploadedFile(request: FastifyRequest, maxBytes: number): Promise<Buffer> {
  const contentType = request.headers['content-type'];
  if (typeof contentType !== 'string' || !/^multipart\/form-data\s*(;|$)/i.test(contentType)) {
    throw errors.validation('body: must be multipart/form-data with a file field');
  }
  const raw = request.raw;
  let bb: InstanceType<typeof Busboy>;
  try {
    bb = new Busboy({
      headers: { ...request.headers, 'content-type': contentType },
      limits: { ...LIMITS, fileSize: maxBytes },
    });
  } catch {
    throw errors.validation('body: malformed multipart/form-data');
  }

  return new Promise<Buffer>((resolve, reject) => {
    let settled = false;
    let ended = false;
    let file: Buffer[] | undefined;
    let fileBytes = 0;

    const done = (err: AppError | undefined, value?: Buffer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        // Stop parsing and throw the rest of the body away, so a keep-alive connection isn't left holding it.
        raw.unpipe(bb);
        bb.removeAllListeners();
        bb.on('error', () => {});
        raw.resume();
        reject(err);
      } else {
        resolve(value!);
      }
    };
    const tooLarge = (message: string) => done(errors.payloadTooLarge(message));
    const malformed = () => done(errors.validation('body: malformed multipart/form-data'));

    // A sender that trickles the body in would keep up to maxBytes in memory as long as it likes: cut it off (D-082).
    const timer = setTimeout(() => {
      done(errors.validation('body: upload timed out'));
      raw.destroy();
    }, request.server.config.uploadTimeoutMs);
    raw.on('end', () => {
      ended = true;
    });
    raw.on('aborted', malformed);
    raw.on('close', () => {
      if (!ended) malformed();
    });

    bb.on('file', (fieldname, stream) => {
      const keep = fieldname === 'file';
      if (keep) file = [];
      stream.on('limit', () => tooLarge(`file: larger than ${maxBytes} bytes`));
      stream.on('error', malformed);
      // Always consume the stream (other parts wait behind it); keep only the `file` part's bytes.
      stream.on('data', (chunk: Buffer) => {
        if (!keep || settled) return;
        fileBytes += chunk.length;
        file!.push(chunk);
      });
    });
    bb.on('field', (_name, _value, nameTruncated, valueTruncated) => {
      if (nameTruncated || valueTruncated) tooLarge('body: a form field is too large');
    });
    bb.on('filesLimit', () => tooLarge('body: only one file may be uploaded'));
    bb.on('fieldsLimit', () => tooLarge('body: too many form fields'));
    bb.on('partsLimit', () => tooLarge('body: too many parts'));
    bb.on('error', malformed); // includes "Unexpected end of multipart data": no closing boundary
    bb.on('finish', () => {
      if (settled) return;
      if (!file) return done(errors.validation('file: is required'));
      done(undefined, Buffer.concat(file, fileBytes));
    });

    raw.pipe(bb);
  });
}
