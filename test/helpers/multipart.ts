import { randomBytes } from 'node:crypto';

export type Part = {
  /** Form field name; uploads use `file`. */
  name: string;
  /** Set for file parts. */
  filename?: string;
  /** Part Content-Type; defaults to application/octet-stream for file parts. */
  contentType?: string;
  content: Buffer | string;
};

/**
 * A multipart/form-data body for `app.inject({ payload, headers })`. Spread `headers` next to the auth header:
 * `headers: { ...authHeader(token), ...body.headers }`.
 */
export function multipart(parts: Part[]): { payload: Buffer; headers: Record<string, string> } {
  const boundary = `----gatehouse${randomBytes(8).toString('hex')}`;
  const chunks: Buffer[] = [];
  for (const p of parts) {
    let head = `--${boundary}\r\nContent-Disposition: form-data; name="${p.name}"`;
    if (p.filename !== undefined) head += `; filename="${p.filename}"`;
    head += '\r\n';
    if (p.filename !== undefined || p.contentType) {
      head += `Content-Type: ${p.contentType ?? 'application/octet-stream'}\r\n`;
    }
    head += '\r\n';
    chunks.push(Buffer.from(head, 'utf8'));
    chunks.push(typeof p.content === 'string' ? Buffer.from(p.content, 'utf8') : p.content);
    chunks.push(Buffer.from('\r\n', 'utf8'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return {
    payload: Buffer.concat(chunks),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  };
}

/** Shorthand: one `file` part. */
export function fileUpload(
  content: Buffer | string,
  filename = 'upload.bin',
  contentType = 'application/octet-stream',
): { payload: Buffer; headers: Record<string, string> } {
  return multipart([{ name: 'file', filename, contentType, content }]);
}
