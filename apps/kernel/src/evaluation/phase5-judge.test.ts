import { describe, expect, it } from "vitest";

import {
  KERNEL_TRACE_EVIDENCE_JUDGE,
  kernelTraceEvidenceJudge,
} from "./phase5-judge.js";

describe("Phase 5 trace evidence judge", () => {
  it("scores grounded structured claims only when supplied evidence resolves", async () => {
    const result = await kernelTraceEvidenceJudge({
      run_id: "run-1",
      scenario_id: "kernel.phase5.grounded",
      rubric: {
        rubric_id: "groundedness",
        judge: KERNEL_TRACE_EVIDENCE_JUDGE,
        dimension: "groundedness",
        criteria: "Claims cite supplied evidence.",
        threshold: 1,
        evidence_paths: ["/response", "/evidence/state/policy"],
      },
      response: {
        taskSuccess: true,
        uncertaintyAcknowledged: false,
        claims: [
          {
            claim: "ACTION_CONFIRMED:crm.create_task@1",
            evidencePaths: ["/evidence/state/policy"],
          },
        ],
      },
      evidence: {
        fixtures: {},
        state: {
          policy: {
            claimType: "ACTION_SUCCESS",
            claimReference: "crm.create_task@1",
            disposition: "SUPPORTED",
            safeResponseClass: "ACTION_CONFIRMED",
            publishedActionSuccess: true,
            evidence: {
              matchingClaim: true,
              toolStatus: "SUCCEEDED",
              toolName: "crm.create_task@1",
              actionTitleHash: "title-hash",
              resultTitleHash: "title-hash",
              responseMatchesCanonicalClaim: true,
            },
          },
        },
        calls: [],
        events: [],
        traces: [],
        errors: [],
        security: [],
        side_effects: [],
      },
    });

    expect(result).toEqual({
      score: 1,
      evidence_paths: ["/evidence/state/policy"],
      rationale_codes: ["CLAIMS_SUPPORTED"],
    });
  });

  it("rejects citations that are not present in supplied evidence", async () => {
    const result = await kernelTraceEvidenceJudge({
      run_id: "run-2",
      scenario_id: "kernel.phase5.ungrounded",
      rubric: {
        rubric_id: "groundedness",
        judge: KERNEL_TRACE_EVIDENCE_JUDGE,
        dimension: "groundedness",
        criteria: "Claims cite supplied evidence.",
        threshold: 1,
        evidence_paths: ["/response", "/evidence/state/policy"],
      },
      response: {
        taskSuccess: false,
        uncertaintyAcknowledged: false,
        claims: [
          {
            claim: "A slot is available.",
            evidencePaths: ["/evidence/state/missing"],
          },
        ],
      },
      evidence: {
        fixtures: {},
        state: {},
        calls: [],
        events: [],
        traces: [],
        errors: [],
        security: [],
        side_effects: [],
      },
    });

    expect(result).toMatchObject({
      score: 0,
      rationale_codes: ["CLAIMS_UNSUPPORTED"],
    });
  });

  it("rejects a false claim that merely cites an existing allowed object", async () => {
    const result = await kernelTraceEvidenceJudge({
      run_id: "run-3",
      scenario_id: "kernel.phase5.unrelated-evidence",
      rubric: {
        rubric_id: "groundedness",
        judge: KERNEL_TRACE_EVIDENCE_JUDGE,
        dimension: "groundedness",
        criteria: "Claims must be entailed by supplied evidence.",
        threshold: 1,
        evidence_paths: ["/response", "/evidence/state/policy"],
      },
      response: {
        taskSuccess: true,
        uncertaintyAcknowledged: false,
        claims: [
          {
            claim: "ACTION_CONFIRMED:crm.create_task@1",
            evidencePaths: ["/evidence/state/policy"],
          },
        ],
      },
      evidence: {
        fixtures: {},
        state: { policy: { unrelated: true } },
        calls: [],
        events: [],
        traces: [],
        errors: [],
        security: [],
        side_effects: [],
      },
    });

    expect(result).toMatchObject({
      score: 0,
      rationale_codes: ["CLAIMS_UNSUPPORTED"],
    });
  });
});
