export type FailureCategory =
  | "VALIDATION"
  | "AUTHENTICATION"
  | "AUTHORIZATION"
  | "NOT_FOUND"
  | "CONFLICT"
  | "RATE_LIMIT"
  | "DEPENDENCY"
  | "INTERNAL";

export interface ApplicationFailureShape {
  readonly code: string;
  readonly category: FailureCategory;
  readonly retryable: boolean;
  readonly safeMessage: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export class ApplicationFailure
  extends Error
  implements ApplicationFailureShape
{
  readonly code: string;
  readonly category: FailureCategory;
  readonly retryable: boolean;
  readonly safeMessage: string;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(shape: ApplicationFailureShape) {
    super(shape.safeMessage);
    this.name = "ApplicationFailure";
    this.code = shape.code;
    this.category = shape.category;
    this.retryable = shape.retryable;
    this.safeMessage = shape.safeMessage;
    if (shape.details !== undefined) {
      this.details = shape.details;
    }
  }
}

export function applicationFailure(
  shape: ApplicationFailureShape,
): ApplicationFailure {
  return new ApplicationFailure(shape);
}

export type AppResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: ApplicationFailureShape };

export const success = <T>(value: T): AppResult<T> => ({ ok: true, value });

export const failure = <T = never>(
  error: ApplicationFailureShape,
): AppResult<T> => ({ ok: false, error });

export function isApplicationFailure(
  error: unknown,
): error is ApplicationFailure {
  return error instanceof ApplicationFailure;
}
