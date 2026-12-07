export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly retryable = false,
    public readonly retryAfter?: number,
    public readonly operationId?: string,
  ) {
    super(message);
  }
}
