export const PHASE_0_BASELINE_MIGRATION_VERSION = 13;
export const KERNEL_MIGRATION_VERSION = 63;
export const PHASE_1_MIGRATION_VERSION = KERNEL_MIGRATION_VERSION;
export const PHASE_2_MIGRATION_VERSION = KERNEL_MIGRATION_VERSION;
export const PHASE_3_MIGRATION_VERSION = KERNEL_MIGRATION_VERSION;
export const PHASE_4_MIGRATION_VERSION = KERNEL_MIGRATION_VERSION;
export const PHASE_5_MIGRATION_VERSION = KERNEL_MIGRATION_VERSION;
export const PHASE_6_MIGRATION_VERSION = KERNEL_MIGRATION_VERSION;
export const PHASE_7_MIGRATION_VERSION = KERNEL_MIGRATION_VERSION;
export const PHASE_8_MIGRATION_VERSION = KERNEL_MIGRATION_VERSION;
export const PHASE_9_MIGRATION_VERSION = KERNEL_MIGRATION_VERSION;
export const PHASE_10_MIGRATION_VERSION = KERNEL_MIGRATION_VERSION;
export const PHASE_11_MIGRATION_VERSION = KERNEL_MIGRATION_VERSION;
export const PHASE_12_MIGRATION_VERSION = KERNEL_MIGRATION_VERSION;

// Retained as a source-compatible alias for Phase 0 tests and callers. It now
// identifies the schema required by the current kernel artifact.
export const PHASE_0_MIGRATION_VERSION = KERNEL_MIGRATION_VERSION;

export const PHASE_0_COMPATIBILITY = Object.freeze({
  minimum: PHASE_0_BASELINE_MIGRATION_VERSION,
  maximum: KERNEL_MIGRATION_VERSION,
});

export const PHASE_1_COMPATIBILITY = Object.freeze({
  minimum: KERNEL_MIGRATION_VERSION,
  maximum: KERNEL_MIGRATION_VERSION,
});

export const PHASE_2_COMPATIBILITY = Object.freeze({
  minimum: KERNEL_MIGRATION_VERSION,
  maximum: KERNEL_MIGRATION_VERSION,
});

export const PHASE_3_COMPATIBILITY = Object.freeze({
  minimum: KERNEL_MIGRATION_VERSION,
  maximum: KERNEL_MIGRATION_VERSION,
});

export const PHASE_4_COMPATIBILITY = Object.freeze({
  minimum: KERNEL_MIGRATION_VERSION,
  maximum: KERNEL_MIGRATION_VERSION,
});

export const PHASE_5_COMPATIBILITY = Object.freeze({
  minimum: KERNEL_MIGRATION_VERSION,
  maximum: KERNEL_MIGRATION_VERSION,
});

export const PHASE_6_COMPATIBILITY = Object.freeze({
  minimum: KERNEL_MIGRATION_VERSION,
  maximum: KERNEL_MIGRATION_VERSION,
});

// Phase 7 itself added no migration. This source-compatible alias follows the
// current executable artifact, which now includes the Phase 10 schema evidence.
export const PHASE_7_COMPATIBILITY = Object.freeze({
  minimum: KERNEL_MIGRATION_VERSION,
  maximum: KERNEL_MIGRATION_VERSION,
});

// Phase 8 persists every physical provider attempt while retaining a separate
// logical invocation identity, bounded normalized evidence, and semantic
// tool-call uniqueness. This source-compatible alias follows the current
// executable artifact, including migration 0035.
export const PHASE_8_COMPATIBILITY = Object.freeze({
  minimum: KERNEL_MIGRATION_VERSION,
  maximum: KERNEL_MIGRATION_VERSION,
});

// Phase 9 persists the admitted knowledge-retrieval policy, immutable
// versioned 96-dimensional embeddings, and the lexical/semantic/fusion
// signals required to reproduce every hybrid retrieval decision.
export const PHASE_9_COMPATIBILITY = Object.freeze({
  minimum: KERNEL_MIGRATION_VERSION,
  maximum: KERNEL_MIGRATION_VERSION,
});

// Phase 10 adds governed asynchronous Knowledge ingestion, immutable artifacts
// and versions, explicit current-version publication, and fenced worker writes.
export const PHASE_10_COMPATIBILITY = Object.freeze({
  minimum: KERNEL_MIGRATION_VERSION,
  maximum: KERNEL_MIGRATION_VERSION,
});

// Phase 11 adds a controlled live-provider adapter and evaluation evidence but
// deliberately adds no database objects. Runtime compatibility remains exact.
export const PHASE_11_COMPATIBILITY = Object.freeze({
  minimum: KERNEL_MIGRATION_VERSION,
  maximum: KERNEL_MIGRATION_VERSION,
});

// Phase 12 adds guarded Twilio SMS routing, normalized provider receipts, and
// a durable delivery lifecycle that remains separate from message persistence.
export const PHASE_12_COMPATIBILITY = Object.freeze({
  minimum: KERNEL_MIGRATION_VERSION,
  maximum: KERNEL_MIGRATION_VERSION,
});
