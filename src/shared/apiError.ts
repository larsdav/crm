/** An error answer from the API: its HTTP status, message, and any per-field problems. */
export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public errors?: { path: string; message: string }[],
  ) {
    super(message);
  }
}
