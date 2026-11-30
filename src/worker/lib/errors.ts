/**
 * Application errors rendered as RFC 9457 problem+json responses.
 * Throw these anywhere (including inside the Durable Object); the Worker's
 * error handler maps them to HTTP. DO RPC errors are re-hydrated by message prefix.
 */
export type ErrorCode =
  | "bad_request"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "rate_limited"
  | "validation"
  | "unavailable";

const STATUS: Record<ErrorCode, number> = {
  bad_request: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  rate_limited: 429,
  validation: 422,
  unavailable: 503,
};

export class AppError extends Error {
  constructor(
    public code: ErrorCode,
    message: string,
    public details?: unknown,
  ) {
    // Prefix lets us recover the code after the error crosses the DO RPC boundary.
    super(`[${code}] ${message}`);
    this.name = "AppError";
  }
  get status() {
    return STATUS[this.code];
  }
  get detail() {
    return this.message.replace(/^\[[a-z_]+\] /, "");
  }
}

export function fromUnknown(err: unknown): AppError | null {
  if (err instanceof AppError) return err;
  if (err instanceof Error) {
    const m = /^\[([a-z_]+)\] (.*)$/s.exec(err.message);
    if (m && m[1] in STATUS) return new AppError(m[1] as ErrorCode, m[2]);
  }
  return null;
}

export function problem(err: AppError): Response {
  return new Response(
    JSON.stringify({
      type: `about:blank`,
      title: err.code,
      status: err.status,
      detail: err.detail,
      ...(err.details ? { errors: err.details } : {}),
    }),
    { status: err.status, headers: { "content-type": "application/problem+json" } },
  );
}
