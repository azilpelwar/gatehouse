// Every error code the API may return (SPEC "Error codes", plus internal_error for 500s, D-002).
export type ErrorCode =
  | 'validation_error'
  | 'invalid_local_time'
  | 'invalid_card'
  | 'max_per_order_exceeded'
  | 'unsupported_media_type'
  | 'unauthenticated'
  | 'payment_declined'
  | 'forbidden'
  | 'not_found'
  | 'email_taken'
  | 'slug_taken'
  | 'already_member'
  | 'last_owner'
  | 'no_ticket_types'
  | 'event_cancelled'
  | 'quantity_below_sold'
  | 'sold_out'
  | 'sales_closed'
  | 'idempotency_conflict'
  | 'invalid_order_state'
  | 'already_refunded'
  | 'ticket_checked_in'
  | 'not_sold_out'
  | 'already_on_waitlist'
  | 'already_checked_in'
  | 'ticket_void'
  // CR-1 Teams
  | 'team_too_deep'
  | 'team_cycle'
  | 'team_not_empty'
  | 'payload_too_large'
  | 'rate_limited'
  | 'internal_error';

export class AppError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export const errors = {
  validation: (message: string) => new AppError(400, 'validation_error', message),
  unauthenticated: (message = 'Missing, invalid or expired token') => new AppError(401, 'unauthenticated', message),
  forbidden: (message = 'You are not allowed to perform this action') => new AppError(403, 'forbidden', message),
  notFound: (message = 'Resource not found') => new AppError(404, 'not_found', message),
  conflict: (code: ErrorCode, message: string) => new AppError(409, code, message),
  payloadTooLarge: (message = 'Request body is too large') => new AppError(413, 'payload_too_large', message),
  rateLimited: (message = 'Too many requests, try again later') => new AppError(429, 'rate_limited', message),
};

export type ErrorBody = { error: { code: ErrorCode; message: string } };
