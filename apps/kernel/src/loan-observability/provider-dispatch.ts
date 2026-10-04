interface DispatchEvidence {
  attempted: boolean;
  httpStatus?: number;
}
const evidence = new WeakMap<object, DispatchEvidence>();

/** Side-channel only: immutable errors keep their identity and business fields. */
export function markLoanProviderDispatch(
  error: unknown,
  attempted: boolean,
  httpStatus?: number,
): void {
  if (error && typeof error === "object")
    evidence.set(error, { attempted, ...(httpStatus ? { httpStatus } : {}) });
}
export function loanProviderDispatchEvidence(
  error: unknown,
): DispatchEvidence | undefined {
  return error && typeof error === "object" ? evidence.get(error) : undefined;
}
