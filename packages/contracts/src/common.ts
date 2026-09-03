import { Type, type Static } from "@sinclair/typebox";

export const UuidSchema = Type.String({
  pattern:
    "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$",
});
export const IsoTimestampSchema = Type.String({
  pattern:
    "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?(?:Z|[+-]\\d{2}:\\d{2})$",
});

/**
 * Explicitly closes endpoints that do not accept query parameters. This is
 * part of the public API contract: tenant scope always comes from the
 * authenticated actor and can never be selected by a caller-supplied query.
 */
export const EmptyQuerySchema = Type.Object(
  {},
  { additionalProperties: false },
);

export const ErrorEnvelopeSchema = Type.Object(
  {
    error: Type.Object(
      {
        code: Type.String({ minLength: 1 }),
        message: Type.String({ minLength: 1 }),
        retryable: Type.Boolean(),
        requestId: UuidSchema,
        details: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export type ErrorEnvelope = Static<typeof ErrorEnvelopeSchema>;
export type EmptyQuery = Static<typeof EmptyQuerySchema>;
