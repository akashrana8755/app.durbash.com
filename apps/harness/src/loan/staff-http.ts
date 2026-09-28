/** Internal routing marker only; never a bearer credential or a stored browser secret. */
export const STAFF_SESSION = "__durbash_cookie_session__";
export const STAFF_ACCESS_EVENT = "durbash:staff-access-changed";

export async function loanFetch(
  token: string,
  input: string,
  options: RequestInit = {},
): Promise<Response> {
  const staff = token === STAFF_SESSION;
  if (
    staff &&
    typeof window !== "undefined" &&
    new URL(input, window.location.origin).origin !== window.location.origin
  ) {
    throw new Error("Staff sessions require the same-origin workspace API.");
  }
  const headers = Object.fromEntries(new Headers(options.headers).entries());
  // Preserve the legacy transport shape while making session mode incapable of
  // accidentally forwarding an access key or its internal marker.
  delete headers.authorization;
  const method = (options.method ?? "GET").toUpperCase();
  const response = await fetch(input, {
    ...options,
    credentials: staff ? "same-origin" : "omit",
    ...(staff ? { cache: "no-store" as const } : {}),
    headers: {
      ...(staff ? {} : { Authorization: `Bearer ${token.trim()}` }),
      ...Object.fromEntries(
        Object.entries(headers).map(([key, value]) => [
          key === "content-type"
            ? "Content-Type"
            : key === "accept"
              ? "Accept"
              : key === "idempotency-key"
                ? "Idempotency-Key"
                : key,
          value,
        ]),
      ),
      ...(staff && !["GET", "HEAD", "OPTIONS"].includes(method)
        ? { "X-Durbash-CSRF": "1" }
        : {}),
    },
  });
  if (
    staff &&
    [401, 403].includes(response.status) &&
    typeof window !== "undefined"
  ) {
    window.dispatchEvent(
      new CustomEvent(STAFF_ACCESS_EVENT, { detail: response.status }),
    );
  }
  return response;
}
