import type { LoanTelemetrySink } from "../loan-observability/contracts.js";
import { noopLoanTelemetry } from "../loan-observability/telemetry.js";
import { sql } from "kysely";
import { tenantDatabase } from "@durbash/infra/postgres";
import {
  applicationFailure,
  isApplicationFailure,
  type ActorContext,
  type Clock,
  type IdGenerator,
  type TenantScope,
  type TenantUnitOfWork,
} from "@durbash/shared";
import type {
  LoanContextIdentity,
  LoanContextPackage,
} from "../loan-context/types.js";
import type {
  LoanTurnOutput,
  LoanDocumentSendPlan,
} from "../loan-tools/contracts.js";
import type { PostgresLoanLibraryService } from "./postgres-loan-library-service.js";
import { validatedCustomerDocumentReads } from "../loan-response/document-reads.js";
import { assertLoanContextDependencies } from "./postgres-loan-context-dependencies.js";
import { validateLoanTurnOutput } from "../loan-tools/registry.js";
import type {
  LoanResponseContext,
  LoanResponseModel,
  LoanResponseResult,
  LoanResponseSender,
  LoanResponseTools,
  LoanToolExecutionResult,
} from "../loan-response/contracts.js";

interface TurnRow {
  turn_id: string;
  admission_id: string;
  contact_id: string;
  status:
    "NEW" | "MODEL_READY" | "ACTIONS_DONE" | "SENT" | "SUPPRESSED" | "UNKNOWN";
  processing_token: string | null;
  lease_until: Date | null;
  context_json: LoanContextPackage | null;
  model_output: LoanTurnOutput | null;
  tool_result: LoanToolExecutionResult | null;
  continuation_context: LoanContextPackage | null;
  continuation_output: LoanTurnOutput | null;
  continuation_result: LoanToolExecutionResult | null;
  continuation_execution_id: string | null;
  continuation_reason: string | null;
  reason: string | null;
}
interface OutboxRow {
  turn_id: string;
  outbound_message_id: string;
  account_id: string;
  recipient: string;
  reply_text: string;
  status: "SENDING" | "SENT" | "UNKNOWN" | "CANCELLED";
  provider_message_id: string | null;
  dispatch_token: string | null;
  send_started_at: Date | null;
}
const TERMINAL = new Set(["SENT", "SUPPRESSED", "UNKNOWN"]);
// Exact server-owned codes only. Provider text, arbitrary error.code values,
// stack traces, SQL and credentials must never become persisted status reasons.
const SAFE_PROCESSING_FAILURES = new Set([
  "LOAN_RESPONSE_MODEL_INVALID_CONTEXT",
  "LOAN_RESPONSE_MODEL_INVALID_CONTINUATION",
  "LOAN_RESPONSE_MODEL_INPUT_TOO_LARGE",
  "LOAN_RESPONSE_MODEL_PROVIDER_FAILED",
  "LOAN_RESPONSE_MODEL_INVALID_OUTPUT",
  "LOAN_RESPONSE_MODEL_UNAVAILABLE",
  "LOAN_RESPONSE_MODEL_OUTPUT_TOO_LARGE",
  "LOAN_RESPONSE_INVALID_EVIDENCE",
  "LOAN_RESPONSE_INVALID_REPLY",
  "LOAN_RESPONSE_ACTOR_CHANGED",
  "LOAN_RESPONSE_FORBIDDEN",
  "LOAN_RESPONSE_LEASE_LOST",
  "LOAN_CONTEXT_INPUT_INVALID",
  "LOAN_CONTEXT_SUMMARY_CONFLICT",
  "LOAN_CONTEXT_SUMMARY_EVIDENCE_INVALID",
  "LOAN_TOOL_OUTPUT_INVALID",
  "LOAN_TOOL_CONTEXT_INVALID",
  "LOAN_TOOL_INPUT_INVALID",
  "LOAN_TOOL_LEASE_LOST",
  "LOAN_TOOL_PERMISSION_DENIED",
  "LOAN_TOOL_PREVIOUS_ROUND_MISMATCH",
  "LOAN_TOOL_PROPOSAL_MISMATCH",
  "LOAN_TOOL_REPLAY_CONFLICT",
  "LOAN_TOOL_ROUND_INVALID",
]);

/** Durable response orchestration. Model output is committed before any action;
 * one contact lease serializes turns and an ambiguous send is never retried. */
export class PostgresLoanResponseService {
  constructor(
    private readonly unitOfWork: TenantUnitOfWork,
    private readonly context: LoanResponseContext,
    private readonly tools: LoanResponseTools,
    private readonly model: LoanResponseModel,
    private readonly sender: LoanResponseSender,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly verifyKnowledgeInScope?: (
      actor: ActorContext,
      context: LoanContextPackage,
      scope: TenantScope,
    ) => Promise<void>,
    private readonly library?: Pick<
      PostgresLoanLibraryService,
      "loadForSendInScope"
    >,
    private readonly telemetry: LoanTelemetrySink = noopLoanTelemetry,
  ) {}

  async build(
    actor: ActorContext,
    identity: LoanContextIdentity,
  ): Promise<LoanResponseResult> {
    requirePermission(actor, "loan:read");
    requirePermission(actor, "loan:write");
    validateIdentity(actor, identity);
    const token = this.ids.next();
    let turn = await this.claim(actor, identity, token);
    if (TERMINAL.has(turn.status)) return result(turn);
    return this.telemetry.withCorrelation(
      {
        workspaceId: actor.workspaceId,
        traceId: actor.traceId,
        contactId: identity.contactId,
        campaignId: identity.campaignId,
        leadId: identity.leadId,
        turnId: turn.turn_id,
      },
      async () => {
        try {
          if (!turn.context_json) {
            const context = await this.context.build(actor, identity);
            turn = await this.mutate(
              actor,
              turn.turn_id,
              token,
              async (scope) => {
                await sql`UPDATE loan.response_turns SET context_json=${JSON.stringify(context)}::jsonb,updated_at=clock_timestamp()
            WHERE workspace_id=${scope.workspaceId}::uuid AND turn_id=${turn.turn_id}::uuid`.execute(
                  tenantDatabase(scope),
                );
              },
            );
          }
          const context = turn.context_json!;
          if (context.disposition === "BLOCKED")
            return await this.suppress(actor, turn, token, "CONTEXT_BLOCKED");

          if (!turn.model_output) {
            // Clarification is deliberately side-effect free, independent of a model's proposal.
            const raw =
              context.disposition === "NEEDS_CLARIFICATION"
                ? clarification(identity.inboundMessageId)
                : await this.telemetry.run(
                    { workspaceId: actor.workspaceId, traceId: actor.traceId },
                    "llm",
                    () => this.model.generate(context),
                  );
            const output = validateLoanTurnOutput(raw);
            validateOutputEvidence(context, output);
            turn = await this.mutate(
              actor,
              turn.turn_id,
              token,
              async (scope) => {
                await sql`UPDATE loan.response_turns SET model_output=${JSON.stringify(output)}::jsonb,status='MODEL_READY',updated_at=clock_timestamp()
            WHERE workspace_id=${scope.workspaceId}::uuid AND turn_id=${turn.turn_id}::uuid`.execute(
                  tenantDatabase(scope),
                );
              },
            );
          }
          if (!turn.tool_result) {
            const applied =
              context.disposition === "NEEDS_CLARIFICATION"
                ? {
                    results: [],
                    workspaceRevision: context.sources.workspaceRevision,
                    dependencyFingerprint:
                      context.sources.dependencyFingerprint,
                    summaryVersion: context.sources.summaryVersion,
                    suppressReply: false,
                  }
                : await this.tools.execute(
                    actor,
                    context,
                    turn.model_output!,
                    turn.turn_id,
                    token,
                  );
            turn = await this.mutate(
              actor,
              turn.turn_id,
              token,
              async (scope) => {
                await sql`UPDATE loan.response_turns SET tool_result=${JSON.stringify(applied)}::jsonb,status='ACTIONS_DONE',updated_at=clock_timestamp()
            WHERE workspace_id=${scope.workspaceId}::uuid AND turn_id=${turn.turn_id}::uuid`.execute(
                  tenantDatabase(scope),
                );
              },
            );
          }
          const firstEffects = turn.tool_result!;
          const initialHandoff = handoffReceiptId(turn);
          if (initialHandoff)
            return await this.send(actor, turn, token, initialHandoff);
          // Rejected batches have no business effects and may be corrected. Successful
          // terminal actions must never resume automation; handoff permits only its receipt.
          if (
            firstEffects.suppressReply &&
            !firstEffects.results.some((entry) => entry.status === "REJECTED")
          )
            return await this.suppress(
              actor,
              turn,
              token,
              "TOOL_REPLY_WITHHELD",
            );

          if (needsContinuation(firstEffects)) {
            validatedCustomerDocumentReads(
              context,
              turn.model_output!,
              firstEffects,
            );
            if (!turn.continuation_context) {
              if (!(await this.canContinue(actor, turn, token)))
                return await this.suppress(
                  actor,
                  turn,
                  token,
                  "CONTINUATION_STATE_CHANGED",
                );
              const refreshed = await this.context.build(actor, identity);
              if (
                refreshed.disposition === "BLOCKED" ||
                refreshed.disposition === "NEEDS_CLARIFICATION"
              )
                return await this.suppress(
                  actor,
                  turn,
                  token,
                  "CONTINUATION_CONTEXT_BLOCKED",
                );
              // Only our own committed changes can advance this turn's snapshot.
              // A concurrent operator edit must not silently rebase a saved proposal.
              if (
                (firstEffects.dependencyFingerprint
                  ? refreshed.sources.dependencyFingerprint !==
                    firstEffects.dependencyFingerprint
                  : refreshed.sources.workspaceRevision !==
                    firstEffects.workspaceRevision) ||
                refreshed.sources.summaryVersion !== firstEffects.summaryVersion
              )
                throw failure("LOAN_CONTEXT_SOURCE_CHANGED", true);
              turn = await this.mutate(
                actor,
                turn.turn_id,
                token,
                async (scope) => {
                  await sql`UPDATE loan.response_turns SET continuation_context=${JSON.stringify(refreshed)}::jsonb,
              continuation_execution_id=${this.ids.next()}::uuid,
              continuation_reason=${firstEffects.results.some((entry) => entry.status === "REJECTED") ? "TOOL_REJECTED" : "TOOL_RESULTS_REQUIRED"},
              updated_at=clock_timestamp()
              WHERE workspace_id=${scope.workspaceId}::uuid AND turn_id=${turn.turn_id}::uuid`.execute(
                    tenantDatabase(scope),
                  );
                },
              );
            }
            if (!turn.continuation_output) {
              if (!(await this.canContinue(actor, turn, token)))
                return await this.suppress(
                  actor,
                  turn,
                  token,
                  "CONTINUATION_STATE_CHANGED",
                );
              const raw = await this.telemetry.run(
                { workspaceId: actor.workspaceId, traceId: actor.traceId },
                "llm",
                () =>
                  this.model.generate(turn.continuation_context!, {
                    round: 2,
                    previousOutput: turn.model_output!,
                    toolResult: firstEffects,
                  }),
              );
              const output = validateLoanTurnOutput(raw);
              validateOutputEvidence(turn.continuation_context!, output);
              turn = await this.mutate(
                actor,
                turn.turn_id,
                token,
                async (scope) => {
                  await sql`UPDATE loan.response_turns SET continuation_output=${JSON.stringify(output)}::jsonb,updated_at=clock_timestamp()
              WHERE workspace_id=${scope.workspaceId}::uuid AND turn_id=${turn.turn_id}::uuid`.execute(
                    tenantDatabase(scope),
                  );
                },
              );
            }
            if (!turn.continuation_result) {
              const applied = await this.tools.execute(
                actor,
                turn.continuation_context!,
                turn.continuation_output!,
                turn.continuation_execution_id!,
                token,
                { turnId: turn.turn_id, round: 2 },
              );
              turn = await this.mutate(
                actor,
                turn.turn_id,
                token,
                async (scope) => {
                  await sql`UPDATE loan.response_turns SET continuation_result=${JSON.stringify(applied)}::jsonb,updated_at=clock_timestamp()
              WHERE workspace_id=${scope.workspaceId}::uuid AND turn_id=${turn.turn_id}::uuid`.execute(
                    tenantDatabase(scope),
                  );
                },
              );
            }
          }
          const effects = currentEffects(turn);
          const finalHandoff = handoffReceiptId(turn);
          if (finalHandoff)
            return await this.send(actor, turn, token, finalHandoff);
          if (
            effects.suppressReply ||
            effects.results.some((entry) => entry.status !== "APPLIED")
          ) {
            return await this.suppress(
              actor,
              turn,
              token,
              turn.continuation_result
                ? "CONTINUATION_TOOL_REPLY_WITHHELD"
                : "TOOL_REPLY_WITHHELD",
            );
          }
          return await this.send(actor, turn, token);
        } catch (error) {
          if (isFailureCode(error, "LOAN_CONTEXT_SOURCE_CHANGED")) {
            const recovered = await this.recoverSourceChange(
              actor,
              turn.turn_id,
              token,
            );
            if (TERMINAL.has(recovered.status)) return result(recovered);
            throw error;
          }
          if (isFailureCode(error, "LOAN_CONTEXT_STALE_SCOPE"))
            return this.suppress(actor, turn, token, "STALE_CAMPAIGN_BINDING");
          await this.recordProcessingFailure(actor, turn.turn_id, token, error);
          throw error;
        } finally {
          // Provider/model calls never hold a pool transaction. The committed send-start
          // boundary protects replay even if the process dies before recording delivery.
          await this.release(actor, turn.turn_id, identity.contactId, token);
        }
      },
    );
  }

  private async recordProcessingFailure(
    actor: ActorContext,
    turnId: string,
    token: string,
    error: unknown,
  ): Promise<void> {
    const reason =
      isApplicationFailure(error) && SAFE_PROCESSING_FAILURES.has(error.code)
        ? error.code
        : "RESPONSE_PROCESSING_FAILED";
    try {
      await this.unitOfWork.withActor(actor, async (scope) => {
        await sql`UPDATE loan.response_turns SET reason=${reason},updated_at=clock_timestamp()
          WHERE workspace_id=${scope.workspaceId}::uuid AND turn_id=${turnId}::uuid
            AND processing_token=${token}::uuid AND lease_until>clock_timestamp()
            AND status NOT IN ('SENT','SUPPRESSED','UNKNOWN')`.execute(
          tenantDatabase(scope),
        );
      });
    } catch {
      // Observability must not replace the original error or change retry/delivery
      // semantics during a database outage. Lease release is still attempted.
    }
  }

  private async canContinue(
    actor: ActorContext,
    turn: TurnRow,
    token: string,
  ): Promise<boolean> {
    return this.unitOfWork.withActor(actor, async (scope) => {
      if (!(await guardSend(scope, actor, turn, token))) return false;
      await this.verifyKnowledgeInScope?.(actor, currentContext(turn), scope);
      return true;
    });
  }

  private async recoverSourceChange(
    actor: ActorContext,
    turnId: string,
    token: string,
  ): Promise<TurnRow> {
    return this.mutate(actor, turnId, token, async (scope) => {
      const db = tenantDatabase(scope);
      await sql`UPDATE loan.response_outbox SET status='CANCELLED'
        WHERE workspace_id=${scope.workspaceId}::uuid AND turn_id=${turnId}::uuid AND status='SENDING' AND send_started_at IS NULL`.execute(
        db,
      );
      const executed = await sql<{
        present: boolean;
      }>`SELECT EXISTS(SELECT 1 FROM loan.tool_executions WHERE workspace_id=${scope.workspaceId}::uuid AND execution_id=${turnId}::uuid) AS present`.execute(
        db,
      );
      if (executed.rows[0]?.present) {
        await sql`UPDATE loan.response_turns SET status='SUPPRESSED',reason='SOURCE_CHANGED_AFTER_ACTIONS',updated_at=clock_timestamp()
          WHERE workspace_id=${scope.workspaceId}::uuid AND turn_id=${turnId}::uuid`.execute(
          db,
        );
        return;
      }
      const prior = await sql<{
        count: number;
      }>`SELECT count(*)::integer AS count FROM loan.response_attempts WHERE workspace_id=${scope.workspaceId}::uuid AND turn_id=${turnId}::uuid`.execute(
        db,
      );
      const attempt = (prior.rows[0]?.count ?? 0) + 1;
      await sql`INSERT INTO loan.response_attempts(workspace_id,turn_id,attempt,context_json,model_output,reason)
        SELECT workspace_id,turn_id,${attempt},context_json,model_output,'CONTEXT_SOURCE_CHANGED' FROM loan.response_turns
        WHERE workspace_id=${scope.workspaceId}::uuid AND turn_id=${turnId}::uuid`.execute(
        db,
      );
      if (attempt >= 3) {
        await sql`UPDATE loan.response_turns SET status='SUPPRESSED',reason='CONTEXT_REBUILD_LIMIT',updated_at=clock_timestamp()
          WHERE workspace_id=${scope.workspaceId}::uuid AND turn_id=${turnId}::uuid`.execute(
          db,
        );
      } else {
        await sql`UPDATE loan.response_turns SET status='NEW',context_json=NULL,model_output=NULL,tool_result=NULL,reason='CONTEXT_REBUILD_PENDING',updated_at=clock_timestamp()
          WHERE workspace_id=${scope.workspaceId}::uuid AND turn_id=${turnId}::uuid`.execute(
          db,
        );
      }
    });
  }

  async getTurn(actor: ActorContext, turnId: string): Promise<unknown> {
    requirePermission(actor, "loan:read");
    validUuid(turnId);
    return this.unitOfWork.withActor(actor, async (scope) => {
      const rows =
        await sql`SELECT t.turn_id AS "turnId",t.admission_id AS "admissionId",t.status,t.reason,
        COALESCE(t.continuation_output,t.model_output)->'intent' AS intent,
        COALESCE(t.continuation_output,t.model_output)->'sentiment' AS sentiment,
        COALESCE(t.continuation_result,t.tool_result) AS "toolResult",
        t.tool_result AS "initialToolResult",t.continuation_result AS "continuationResult",
        t.continuation_reason AS "continuationReason",
        CASE WHEN t.context_json->>'disposition'='NEEDS_CLARIFICATION' THEN 0
          WHEN t.continuation_output IS NOT NULL THEN 2 WHEN t.model_output IS NOT NULL THEN 1 ELSE 0 END AS "modelRounds",
        o.status AS "deliveryStatus",o.provider_message_id AS "providerMessageId",t.created_at AS "createdAt"
        FROM loan.response_turns t LEFT JOIN loan.response_outbox o USING(workspace_id,turn_id)
        WHERE t.workspace_id=${scope.workspaceId}::uuid AND t.turn_id=${turnId}::uuid`.execute(
          tenantDatabase(scope),
        );
      if (!rows.rows[0])
        throw failure("LOAN_RESPONSE_NOT_FOUND", false, "NOT_FOUND");
      return rows.rows[0];
    });
  }

  /** Owner supplies provider evidence after inspecting an ambiguous local send.
   * Cancellation releases the conversation but never creates another send. */
  async reconcile(
    actor: ActorContext,
    input: {
      turnId: string;
      reconciliationId: string;
      outcome: "CONFIRMED_SENT" | "CANCELLED";
      providerMessageId?: string;
      reason: string;
    },
  ): Promise<unknown> {
    requirePermission(actor, "loan:write");
    if (actor.membershipRole !== "OWNER")
      throw failure("LOAN_RESPONSE_OWNER_REQUIRED", false, "AUTHORIZATION");
    validUuid(input.turnId);
    validUuid(input.reconciliationId);
    if (
      typeof input.reason !== "string" ||
      !input.reason.trim() ||
      input.reason.length > 1000 ||
      !["CONFIRMED_SENT", "CANCELLED"].includes(input.outcome) ||
      (input.outcome === "CONFIRMED_SENT" &&
        !validProviderId(input.providerMessageId))
    ) {
      throw failure(
        "LOAN_RESPONSE_INVALID_RECONCILIATION",
        false,
        "VALIDATION",
      );
    }
    return this.unitOfWork.withActor(actor, async (scope) => {
      await assertActor(scope, actor);
      const db = tenantDatabase(scope);
      const turn = await readTurn(scope, input.turnId, true);
      if (
        turn.processing_token &&
        turn.lease_until &&
        turn.lease_until.getTime() > this.clock.now().getTime()
      ) {
        throw failure("LOAN_RESPONSE_BUSY", true);
      }
      const previous = await sql<{
        outcome: string;
        provider_message_id: string | null;
        reason: string;
        turn_id: string;
      }>`SELECT outcome,provider_message_id,reason,turn_id FROM loan.response_reconciliations
        WHERE workspace_id=${scope.workspaceId}::uuid AND reconciliation_id=${input.reconciliationId}::uuid`.execute(
        db,
      );
      if (previous.rows[0]) {
        const p = previous.rows[0];
        if (
          p.outcome !== input.outcome ||
          p.provider_message_id !== (input.providerMessageId ?? null) ||
          p.reason !== input.reason ||
          p.turn_id !== input.turnId
        )
          throw failure("LOAN_RESPONSE_RECONCILIATION_CONFLICT", false);
        return { turnId: turn.turn_id, status: turn.status };
      }
      const outbox = await readOutbox(scope, turn.turn_id);
      if (!outbox || !["UNKNOWN", "SENDING"].includes(outbox.status))
        throw failure("LOAN_RESPONSE_NOT_AMBIGUOUS", false);
      await sql`INSERT INTO loan.response_reconciliations(workspace_id,reconciliation_id,turn_id,outcome,provider_message_id,reason,principal_id)
        VALUES (${scope.workspaceId}::uuid,${input.reconciliationId}::uuid,${input.turnId}::uuid,${input.outcome},${input.providerMessageId ?? null},${input.reason},${actor.principalId}::uuid)`.execute(
        db,
      );
      if (input.outcome === "CONFIRMED_SENT")
        await persistSent(
          scope,
          turn,
          outbox,
          input.providerMessageId!,
          this.clock.now(),
        );
      else {
        await sql`UPDATE loan.response_outbox SET status='CANCELLED' WHERE workspace_id=${scope.workspaceId}::uuid AND turn_id=${input.turnId}::uuid`.execute(
          db,
        );
        await sql`UPDATE loan.response_turns SET status='SUPPRESSED',reason='SEND_CANCELLED_BY_OWNER',updated_at=clock_timestamp()
          WHERE workspace_id=${scope.workspaceId}::uuid AND turn_id=${input.turnId}::uuid`.execute(
          db,
        );
      }
      return {
        turnId: input.turnId,
        status: input.outcome === "CONFIRMED_SENT" ? "SENT" : "SUPPRESSED",
      };
    });
  }

  private async claim(
    actor: ActorContext,
    identity: LoanContextIdentity,
    token: string,
  ): Promise<TurnRow> {
    return this.unitOfWork.withActor(actor, async (scope) => {
      await assertActor(scope, actor);
      const db = tenantDatabase(scope);
      const admission = await sql<{
        present: boolean;
      }>`SELECT EXISTS(SELECT 1 FROM loan.whatsapp_admissions
        WHERE workspace_id=${scope.workspaceId}::uuid AND admission_id=${identity.admissionId}::uuid AND contact_id=${identity.contactId}
        AND campaign_id=${identity.campaignId} AND lead_id=${identity.leadId} AND agent_id=${identity.agentId}
        AND binding_version=${identity.bindingVersion}::bigint AND inbound_message_id=${identity.inboundMessageId}
        AND admitted_through_position=${identity.admittedThroughPosition}::bigint) AS present`.execute(
        db,
      );
      if (!admission.rows[0]?.present)
        throw failure("LOAN_CONTEXT_STALE_SCOPE", false);
      await sql`INSERT INTO loan.response_contact_locks(workspace_id,contact_id) VALUES (${scope.workspaceId}::uuid,${identity.contactId}) ON CONFLICT DO NOTHING`.execute(
        db,
      );
      const lock = await sql<{
        processing_token: string | null;
        busy: boolean;
      }>`SELECT processing_token,COALESCE(lease_until>clock_timestamp(),false) AS busy FROM loan.response_contact_locks
        WHERE workspace_id=${scope.workspaceId}::uuid AND contact_id=${identity.contactId} FOR UPDATE`.execute(
        db,
      );
      const existing =
        await sql<TurnRow>`SELECT * FROM loan.response_turns WHERE workspace_id=${scope.workspaceId}::uuid AND admission_id=${identity.admissionId}::uuid FOR UPDATE`.execute(
          db,
        );
      if (existing.rows[0] && TERMINAL.has(existing.rows[0].status))
        return existing.rows[0];
      if (lock.rows[0]?.busy) throw failure("LOAN_RESPONSE_BUSY", true);
      const outboundPending = await sql<{
        present: boolean;
      }>`SELECT EXISTS(SELECT 1 FROM loan.outbound_commands WHERE workspace_id=${scope.workspaceId}::uuid AND contact_id=${identity.contactId} AND status IN ('SENDING','UNKNOWN')) AS present`.execute(
        db,
      );
      if (outboundPending.rows[0]?.present)
        throw failure("LOAN_RESPONSE_EARLIER_DELIVERY_PENDING", true);
      const earlier = await sql<{
        present: boolean;
      }>`SELECT EXISTS(SELECT 1 FROM loan.whatsapp_admissions a
        LEFT JOIN loan.response_turns t ON t.workspace_id=a.workspace_id AND t.admission_id=a.admission_id
        WHERE a.workspace_id=${scope.workspaceId}::uuid AND a.contact_id=${identity.contactId}
        AND a.admitted_through_position<${identity.admittedThroughPosition}::bigint
        AND (t.status='UNKNOWN' OR (a.status IN ('ADMITTED','PROCESSING','FAILED') AND COALESCE(t.status,'NEW') NOT IN ('SENT','SUPPRESSED')))) AS present`.execute(
        db,
      );
      if (earlier.rows[0]?.present)
        throw failure("LOAN_RESPONSE_EARLIER_TURN_PENDING", true);
      const turnId = existing.rows[0]?.turn_id ?? this.ids.next();
      await sql`INSERT INTO loan.response_turns(workspace_id,turn_id,admission_id,contact_id)
        VALUES (${scope.workspaceId}::uuid,${turnId}::uuid,${identity.admissionId}::uuid,${identity.contactId}) ON CONFLICT DO NOTHING`.execute(
        db,
      );
      const outbox = await readOutbox(scope, turnId);
      if (outbox?.status === "SENDING" && outbox.send_started_at) {
        await markUnknown(scope, turnId);
        return readTurn(scope, turnId);
      }
      // Two bounded model calls can each take 60 seconds. Reserve time for both
      // context/tool phases and the final send, with the same contact/turn lease.
      await sql`UPDATE loan.response_turns SET processing_token=${token}::uuid,lease_until=clock_timestamp()+interval '4 minutes',updated_at=clock_timestamp()
        WHERE workspace_id=${scope.workspaceId}::uuid AND turn_id=${turnId}::uuid`.execute(
        db,
      );
      await sql`UPDATE loan.response_contact_locks SET turn_id=${turnId}::uuid,processing_token=${token}::uuid,lease_until=clock_timestamp()+interval '4 minutes'
        WHERE workspace_id=${scope.workspaceId}::uuid AND contact_id=${identity.contactId}`.execute(
        db,
      );
      return readTurn(scope, turnId);
    });
  }

  private async mutate(
    actor: ActorContext,
    turnId: string,
    token: string,
    work: (scope: TenantScope) => Promise<void>,
  ): Promise<TurnRow> {
    return this.unitOfWork.withActor(actor, async (scope) => {
      await assertLease(scope, turnId, token);
      await work(scope);
      return readTurn(scope, turnId);
    });
  }
  private async suppress(
    actor: ActorContext,
    turn: TurnRow,
    token: string,
    reason: string,
  ): Promise<LoanResponseResult> {
    const saved = await this.mutate(
      actor,
      turn.turn_id,
      token,
      async (scope) => {
        await sql`UPDATE loan.response_outbox SET status='CANCELLED'
          WHERE workspace_id=${scope.workspaceId}::uuid AND turn_id=${turn.turn_id}::uuid AND status='SENDING' AND send_started_at IS NULL`.execute(
          tenantDatabase(scope),
        );
        await sql`UPDATE loan.response_turns SET status='SUPPRESSED',reason=${reason},updated_at=clock_timestamp()
        WHERE workspace_id=${scope.workspaceId}::uuid AND turn_id=${turn.turn_id}::uuid`.execute(
          tenantDatabase(scope),
        );
      },
    );
    return result(saved);
  }
  private async release(
    actor: ActorContext,
    turnId: string,
    contactId: string,
    token: string,
  ): Promise<void> {
    await this.unitOfWork.withActor(actor, async (scope) => {
      const db = tenantDatabase(scope);
      // Always lock contact then turn, matching claim, to avoid reverse-order deadlocks.
      await sql`UPDATE loan.response_contact_locks SET turn_id=NULL,processing_token=NULL,lease_until=NULL
        WHERE workspace_id=${scope.workspaceId}::uuid AND contact_id=${contactId} AND processing_token=${token}::uuid`.execute(
        db,
      );
      await sql`UPDATE loan.response_turns SET processing_token=NULL,lease_until=NULL
        WHERE workspace_id=${scope.workspaceId}::uuid AND turn_id=${turnId}::uuid AND processing_token=${token}::uuid`.execute(
        db,
      );
    });
  }
  private async send(
    actor: ActorContext,
    turn: TurnRow,
    token: string,
    handoffMessageId?: string,
  ): Promise<LoanResponseResult> {
    const scope = {
      workspaceId: actor.workspaceId,
      traceId: actor.traceId,
      contactId: turn.contact_id,
      campaignId: currentContext(turn).identity.campaignId,
      leadId: currentContext(turn).identity.leadId,
      turnId: turn.turn_id,
    };
    const result = await this.telemetry.run(scope, "send", () =>
      this.dispatch(actor, turn, token, handoffMessageId),
    );
    this.telemetry.record({
      correlation: scope,
      stage: "delivery",
      outcome:
        result.responseStatus === "SENT"
          ? "succeeded"
          : result.responseStatus === "UNKNOWN"
            ? "unknown"
            : "suppressed",
      occurredAt: new Date().toISOString(),
    });
    return result;
  }

  private async dispatch(
    actor: ActorContext,
    turn: TurnRow,
    token: string,
    handoffMessageId?: string,
  ): Promise<LoanResponseResult> {
    const documentPlan = handoffMessageId ? undefined : documentSendPlan(turn);
    const prepared = await this.unitOfWork.withActor(actor, async (scope) => {
      const target = await guardSend(
        scope,
        actor,
        turn,
        token,
        handoffMessageId,
      );
      if (!target) return false;
      // The fixed receipt contains no CRM/RAG claims. Rebuilding knowledge here
      // would reject the human takeover that this very turn just committed.
      if (!handoffMessageId)
        await this.verifyKnowledgeInScope?.(actor, currentContext(turn), scope);
      await sql`INSERT INTO loan.response_outbox(workspace_id,turn_id,outbound_message_id,account_id,recipient,reply_text,status)
        VALUES (${scope.workspaceId}::uuid,${turn.turn_id}::uuid,${this.ids.next()},${target.accountId},${target.recipient},${handoffMessageId ? handoffReceiptText(turn) : documentPlan ? documentPlan.caption || documentPlan.fileName : (turn.continuation_output ?? turn.model_output)!.replyDraft.text},'SENDING')
        ON CONFLICT(workspace_id,turn_id) DO UPDATE SET account_id=EXCLUDED.account_id,recipient=EXCLUDED.recipient,reply_text=EXCLUDED.reply_text,status='SENDING'
          WHERE loan.response_outbox.send_started_at IS NULL AND loan.response_outbox.status IN ('SENDING','CANCELLED')`.execute(
        tenantDatabase(scope),
      );
      return true;
    });
    if (!prepared)
      return this.suppress(actor, turn, token, "PRE_SEND_STATE_CHANGED");
    const intent = await this.unitOfWork.withActor(actor, (scope) =>
      readOutbox(scope, turn.turn_id),
    );
    if (!intent) throw failure("LOAN_RESPONSE_OUTBOX_CONFLICT", false);
    await this.sender.beforeDispatch?.({
      accountId: intent.account_id,
      kind: "REPLY",
      document: !!documentPlan,
    });
    let sendAttempted = false;
    try {
      // This transaction is the dispatch boundary. Every control and source gate
      // is checked while locked, and the boundary commits before provider I/O.
      const dispatch = await this.unitOfWork.withActor(actor, async (scope) => {
        const target = await guardSend(
          scope,
          actor,
          turn,
          token,
          handoffMessageId,
        );
        const outbox = await readOutbox(scope, turn.turn_id, true);
        if (!outbox || outbox.status !== "SENDING" || outbox.send_started_at)
          throw failure("LOAN_RESPONSE_OUTBOX_CONFLICT", false);
        if (
          !target ||
          target.accountId !== outbox.account_id ||
          target.recipient !== outbox.recipient
        ) {
          await sql`UPDATE loan.response_outbox SET status='CANCELLED' WHERE workspace_id=${scope.workspaceId}::uuid AND turn_id=${turn.turn_id}::uuid`.execute(
            tenantDatabase(scope),
          );
          await sql`UPDATE loan.response_turns SET status='SUPPRESSED',reason='PRE_SEND_STATE_CHANGED' WHERE workspace_id=${scope.workspaceId}::uuid AND turn_id=${turn.turn_id}::uuid`.execute(
            tenantDatabase(scope),
          );
          return { result: result(await readTurn(scope, turn.turn_id)) };
        }
        if (!handoffMessageId)
          await this.verifyKnowledgeInScope?.(
            actor,
            currentContext(turn),
            scope,
          );
        let bytes: Uint8Array | undefined;
        if (documentPlan) {
          if (!this.library || !this.sender.sendDocument)
            throw failure("LOAN_RESPONSE_DOCUMENT_UNAVAILABLE", false);
          const file = await this.library.loadForSendInScope(actor, scope, {
            libraryDocumentId: documentPlan.libraryDocumentId,
            campaignId: currentContext(turn).identity.campaignId,
            ai: true,
          });
          if (
            file.document.sha256 !== documentPlan.sha256 ||
            file.document.fileName !== documentPlan.fileName ||
            file.document.mimeType !== documentPlan.mimeType ||
            file.document.byteSize !== documentPlan.byteSize
          )
            throw failure("LOAN_RESPONSE_DOCUMENT_CHANGED", false);
          bytes = file.bytes;
        }
        const marked =
          await sql`UPDATE loan.response_outbox SET send_started_at=clock_timestamp(),dispatch_token=${token}::uuid
          WHERE workspace_id=${scope.workspaceId}::uuid AND turn_id=${turn.turn_id}::uuid AND status='SENDING' AND send_started_at IS NULL RETURNING turn_id`.execute(
            tenantDatabase(scope),
          );
        if (!marked.rows.length)
          throw failure("LOAN_RESPONSE_OUTBOX_CONFLICT", false);
        return { outbox, bytes };
      });
      if ("result" in dispatch) return dispatch.result;
      sendAttempted = true;
      const sent = documentPlan
        ? await this.sender.sendDocument!({
            accountId: dispatch.outbox.account_id,
            recipient: dispatch.outbox.recipient,
            caption: documentPlan.caption,
            fileName: documentPlan.fileName,
            mimeType: documentPlan.mimeType,
            bytes: dispatch.bytes!,
          })
        : await this.sender.sendText({
            accountId: dispatch.outbox.account_id,
            recipient: dispatch.outbox.recipient,
            text: dispatch.outbox.reply_text,
          });
      if (!validProviderId(sent.providerMessageId))
        throw failure("LOAN_RESPONSE_INVALID_SEND_RESULT", false);
      return await this.unitOfWork.withActor(actor, async (scope) => {
        const saved = await readTurn(scope, turn.turn_id, true);
        const outbox = await readOutbox(scope, turn.turn_id, true);
        // A recovery/reconciliation can fence a late provider completion. Never
        // overwrite that decision or let the expired worker create another send.
        if (
          saved.processing_token !== token ||
          outbox?.dispatch_token !== token ||
          outbox.status !== "SENDING"
        )
          return result(saved);
        await persistSent(
          scope,
          saved,
          outbox,
          sent.providerMessageId,
          this.clock.now(),
        );
        return result(await readTurn(scope, turn.turn_id));
      });
    } catch (error) {
      // Timeout, process interruption, invalid provider result or commit loss may
      // all mean sent. The original intent requires reconciliation, never replay.
      if (
        typeof error === "object" &&
        error !== null &&
        "providerAttempted" in error &&
        error.providerAttempted === false
      )
        sendAttempted = false;
      return this.unitOfWork.withActor(actor, async (scope) => {
        const saved = await readTurn(scope, turn.turn_id, true);
        const outbox = await readOutbox(scope, turn.turn_id, true);
        if (
          saved.processing_token !== token ||
          TERMINAL.has(saved.status) ||
          outbox?.status !== "SENDING" ||
          (outbox.dispatch_token !== null && outbox.dispatch_token !== token)
        )
          return result(saved);
        if (sendAttempted) await markUnknown(scope, turn.turn_id);
        else {
          await sql`UPDATE loan.response_outbox SET status='CANCELLED' WHERE workspace_id=${scope.workspaceId}::uuid AND turn_id=${turn.turn_id}::uuid`.execute(
            tenantDatabase(scope),
          );
          await sql`UPDATE loan.response_turns SET status='SUPPRESSED',reason='PRE_SEND_STATE_CHANGED',updated_at=clock_timestamp()
            WHERE workspace_id=${scope.workspaceId}::uuid AND turn_id=${turn.turn_id}::uuid`.execute(
            tenantDatabase(scope),
          );
        }
        return result(await readTurn(scope, turn.turn_id));
      });
    }
  }
}

function needsContinuation(effects: LoanToolExecutionResult): boolean {
  return effects.results.some(
    (entry) =>
      entry.status === "REJECTED" ||
      !["save_conversation_summary", "send_document"].includes(entry.tool),
  );
}
function documentSendPlan(turn: TurnRow): LoanDocumentSendPlan | undefined {
  // A successful second round may update CRM but cannot replace an accepted file.
  // Any terminal action suppresses documents, including the handoff-only receipt.
  const effects = currentEffects(turn);
  if (
    !effects ||
    effects.suppressReply ||
    effects.results.some((entry) => entry.status !== "APPLIED")
  )
    return undefined;
  return (
    turn.continuation_result?.documentToSend ?? turn.tool_result?.documentToSend
  );
}
function currentContext(turn: TurnRow): LoanContextPackage {
  return (turn.continuation_context ?? turn.context_json)!;
}
function currentEffects(turn: TurnRow): LoanToolExecutionResult {
  return (turn.continuation_result ?? turn.tool_result)!;
}

/** Only a committed handoff can send a receipt; opt-out/closure always win. */
function handoffReceiptId(turn: TurnRow): string | undefined {
  const effects = currentEffects(turn);
  if (
    !effects?.handoffMessageId ||
    !effects.suppressReply ||
    effects.results.some((entry) => entry.status !== "APPLIED") ||
    !effects.results.some((entry) => entry.tool === "handoff_to_advisor") ||
    [turn.tool_result, turn.continuation_result].some((round) =>
      round?.results.some(
        (entry) =>
          entry.status === "APPLIED" &&
          ["record_contact_opt_out", "close_lead"].includes(entry.tool),
      ),
    )
  )
    return undefined;
  return effects.handoffMessageId;
}

function handoffReceiptText(turn: TurnRow): string {
  const language = (turn.continuation_output ??
    turn.model_output)!.replyDraft.language.trim();
  return /^(?:hi(?:-in)?|hindi|हिन्दी|हिंदी)$/iu.test(language)
    ? "आपकी बातचीत एक मानव सलाहकार को सौंप दी गई है। इस दौरान स्वचालित जवाब रोक दिए गए हैं।"
    : "I've passed this conversation to a human advisor. Automated replies are now paused while they take over.";
}

function isFailureCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === code
  );
}

async function assertActor(
  scope: TenantScope,
  actor: ActorContext,
): Promise<void> {
  const db = tenantDatabase(scope);
  const required = [
    ...new Set([...actor.grantedPermissions, "loan:read", "loan:write"]),
  ];
  const rows = await sql<{
    allowed: boolean;
  }>`SELECT loan.assert_current_actor(${actor.permissionsVersion},${actor.principalType},${required}::text[]) AS allowed`.execute(
    db,
  );
  if (!rows.rows[0]?.allowed) {
    throw failure("LOAN_RESPONSE_ACTOR_CHANGED", false, "AUTHORIZATION");
  }
}

async function guardSend(
  scope: TenantScope,
  actor: ActorContext,
  turn: TurnRow,
  token: string,
  handoffMessageId?: string,
): Promise<{ accountId: string; recipient: string } | null> {
  await assertActor(scope, actor);
  const db = tenantDatabase(scope);
  const context = currentContext(turn);
  const identity = context.identity;
  const revisions = await sql<{
    revision: string;
  }>`SELECT revision::text FROM loan.workspaces WHERE workspace_id=${scope.workspaceId}::uuid FOR SHARE`.execute(
    db,
  );
  // Match activation's workspace -> contact -> binding order. Control notes do
  // not advance workspace revision; fence them through the send-start commit.
  await sql`SELECT id FROM loan.contacts WHERE workspace_id=${scope.workspaceId}::uuid AND id=${identity.contactId} FOR SHARE`.execute(
    db,
  );
  const binding = await sql<{
    active: boolean;
    campaign_id: string;
    lead_id: string;
    agent_id: string;
    binding_version: string;
  }>`SELECT active,campaign_id,lead_id,agent_id,binding_version::text FROM loan.whatsapp_bindings
    WHERE workspace_id=${scope.workspaceId}::uuid AND contact_id=${identity.contactId} FOR SHARE`.execute(
    db,
  );
  await assertLease(scope, turn.turn_id, token);
  const b = binding.rows[0];
  if (
    !b?.active ||
    b.campaign_id !== identity.campaignId ||
    b.lead_id !== identity.leadId ||
    b.agent_id !== identity.agentId ||
    b.binding_version !== identity.bindingVersion ||
    (!currentEffects(turn).dependencyFingerprint &&
      revisions.rows[0]?.revision !== currentEffects(turn).workspaceRevision)
  )
    return null;
  const summary = await sql<{
    version: number | null;
  }>`SELECT max(version) AS version FROM loan.context_summaries WHERE workspace_id=${scope.workspaceId}::uuid AND contact_id=${identity.contactId}`.execute(
    db,
  );
  if (
    (summary.rows[0]?.version ?? null) !== currentEffects(turn).summaryVersion
  )
    return null;
  const eligibility = await sql<{
    account_id: string;
    recipient: string;
    admitted_sender: string;
    contact: Record<string, unknown>;
    campaign: Record<string, unknown>;
    lead: Record<string, unknown>;
    agent: Record<string, unknown>;
    human: boolean;
    handoff_id: string | null;
  }>`SELECT a.account_id,c.payload->>'phone' AS recipient,
    (SELECT payload->>'sender' FROM loan.messages WHERE workspace_id=a.workspace_id AND id=a.inbound_message_id) AS admitted_sender,
    c.payload AS contact,p.payload AS campaign,l.payload AS lead,g.payload AS agent,
    COALESCE((SELECT (payload->>'text') LIKE '%advisor%' FROM loan.messages WHERE workspace_id=c.workspace_id AND contact_id=c.id AND is_handoff ORDER BY position DESC LIMIT 1),false) AS human,
    (SELECT id FROM loan.messages WHERE workspace_id=c.workspace_id AND contact_id=c.id AND is_handoff ORDER BY position DESC LIMIT 1) AS handoff_id
    FROM loan.whatsapp_admissions a JOIN loan.contacts c ON c.workspace_id=a.workspace_id AND c.id=a.contact_id
    JOIN loan.campaigns p ON p.workspace_id=a.workspace_id AND p.id=a.campaign_id
    JOIN loan.applications l ON l.workspace_id=a.workspace_id AND l.id=a.lead_id AND l.contact_id=c.id
    JOIN loan.agents g ON g.workspace_id=a.workspace_id AND g.id=a.agent_id AND g.id=p.agent_id
    WHERE a.workspace_id=${scope.workspaceId}::uuid AND a.admission_id=${identity.admissionId}::uuid AND a.status<>'SUPPRESSED'`.execute(
    db,
  );
  const row = eligibility.rows[0];
  if (
    !row ||
    row.contact["consent"] !== "Opted in" ||
    (handoffMessageId
      ? !row.human ||
        row.handoff_id !== handoffMessageId ||
        handoffReceiptId(turn) !== handoffMessageId
      : row.human) ||
    row.campaign["status"] !== "Active" ||
    row.agent["active"] !== true ||
    row.lead["closure"] ||
    ["Closed", "Disbursed"].includes(String(row.lead["stage"])) ||
    row.lead["product"] !== row.campaign["product"]
  )
    return null;
  const leads = row.campaign["leads"];
  if (!Array.isArray(leads)) return null;
  const memberships = (leads as Record<string, unknown>[]).filter(
    (item) => item["contactId"] === identity.contactId,
  );
  if (
    memberships.length !== 1 ||
    memberships[0]?.["applicationId"] !== identity.leadId
  )
    return null;
  const recipient = row.recipient.replace(/[\s()+.-]/gu, "");
  if (!/^[1-9]\d{7,14}$/u.test(recipient) || recipient !== row.admitted_sender)
    return null;
  if (currentEffects(turn).dependencyFingerprint)
    await assertLoanContextDependencies(
      scope,
      actor,
      identity,
      currentEffects(turn).dependencyFingerprint!,
    );
  return { accountId: row.account_id, recipient };
}
async function assertLease(
  scope: TenantScope,
  turnId: string,
  token: string,
): Promise<void> {
  const row = await sql<{
    present: boolean;
  }>`SELECT true AS present FROM loan.response_turns WHERE workspace_id=${scope.workspaceId}::uuid AND turn_id=${turnId}::uuid
    AND processing_token=${token}::uuid AND lease_until>clock_timestamp() AND status NOT IN ('SENT','SUPPRESSED','UNKNOWN') FOR UPDATE`.execute(
    tenantDatabase(scope),
  );
  if (!row.rows[0]) throw failure("LOAN_RESPONSE_LEASE_LOST", true);
}
async function readTurn(
  scope: TenantScope,
  turnId: string,
  lock = false,
): Promise<TurnRow> {
  const rows =
    await sql<TurnRow>`SELECT * FROM loan.response_turns WHERE workspace_id=${scope.workspaceId}::uuid AND turn_id=${turnId}::uuid ${lock ? sql`FOR UPDATE` : sql``}`.execute(
      tenantDatabase(scope),
    );
  if (!rows.rows[0])
    throw failure("LOAN_RESPONSE_NOT_FOUND", false, "NOT_FOUND");
  return rows.rows[0];
}
async function readOutbox(
  scope: TenantScope,
  turnId: string,
  lock = false,
): Promise<OutboxRow | undefined> {
  return (
    await sql<OutboxRow>`SELECT * FROM loan.response_outbox WHERE workspace_id=${scope.workspaceId}::uuid AND turn_id=${turnId}::uuid ${lock ? sql`FOR UPDATE` : sql``}`.execute(
      tenantDatabase(scope),
    )
  ).rows[0];
}
async function markUnknown(scope: TenantScope, turnId: string): Promise<void> {
  const db = tenantDatabase(scope);
  await sql`UPDATE loan.response_outbox SET status='UNKNOWN' WHERE workspace_id=${scope.workspaceId}::uuid AND turn_id=${turnId}::uuid AND status='SENDING'`.execute(
    db,
  );
  await sql`UPDATE loan.response_turns SET status='UNKNOWN',reason='DELIVERY_REQUIRES_RECONCILIATION',updated_at=clock_timestamp()
    WHERE workspace_id=${scope.workspaceId}::uuid AND turn_id=${turnId}::uuid`.execute(
    db,
  );
}
async function persistSent(
  scope: TenantScope,
  turn: TurnRow,
  outbox: OutboxRow,
  providerMessageId: string,
  now: Date,
): Promise<void> {
  const db = tenantDatabase(scope);
  const documentPlan = documentSendPlan(turn);
  const payload = {
    id: outbox.outbound_message_id,
    contactId: turn.contact_id,
    text: outbox.reply_text,
    direction: "outbound",
    sender: "AI",
    at: now.toISOString(),
    channel: outbox.account_id.startsWith("meta:") ? "whatsapp-cloud" : "whap",
    ...(outbox.account_id.startsWith("meta:")
      ? { deliveryStatus: "sent", deliveryUpdatedAt: now.toISOString() }
      : {}),
    ...(documentPlan
      ? {
          documentAttachment: {
            libraryDocumentId: documentPlan.libraryDocumentId,
            fileName: documentPlan.fileName,
            mimeType: documentPlan.mimeType,
            byteSize: documentPlan.byteSize,
          },
        }
      : {}),
  };
  await sql`INSERT INTO loan.messages(workspace_id,id,payload,occurred_at) VALUES (${scope.workspaceId}::uuid,${outbox.outbound_message_id},${JSON.stringify(payload)}::jsonb,${now}) ON CONFLICT(workspace_id,id) DO NOTHING`.execute(
    db,
  );
  await sql`UPDATE loan.response_outbox SET status='SENT',provider_message_id=${providerMessageId},sent_at=${now} WHERE workspace_id=${scope.workspaceId}::uuid AND turn_id=${turn.turn_id}::uuid`.execute(
    db,
  );
  await sql`UPDATE loan.response_turns SET status='SENT',reason=${handoffReceiptId(turn) ? "HANDOFF_ACKNOWLEDGED" : "REPLY_SENT"},updated_at=clock_timestamp() WHERE workspace_id=${scope.workspaceId}::uuid AND turn_id=${turn.turn_id}::uuid`.execute(
    db,
  );
}
function result(turn: TurnRow): LoanResponseResult {
  if (!TERMINAL.has(turn.status))
    throw failure("LOAN_RESPONSE_LEASE_LOST", true);
  return {
    turnId: turn.turn_id,
    responseStatus: turn.status as LoanResponseResult["responseStatus"],
    disposition:
      turn.status === "SENT"
        ? turn.context_json?.disposition === "NEEDS_CLARIFICATION"
          ? "READY"
          : (turn.context_json?.disposition ?? "READY")
        : "BLOCKED",
    reason: turn.reason,
  };
}
function requirePermission(actor: ActorContext, permission: string): void {
  if (!actor.grantedPermissions.includes(permission))
    throw failure("LOAN_RESPONSE_FORBIDDEN", false, "AUTHORIZATION");
}
function validUuid(value: string): void {
  if (
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu.test(
      value,
    )
  )
    throw failure("LOAN_RESPONSE_INVALID_ID", false, "VALIDATION");
}
function validateIdentity(
  actor: ActorContext,
  identity: LoanContextIdentity,
): void {
  validUuid(identity.admissionId);
  if (
    actor.workspaceId !== identity.workspaceId ||
    !/^\d{1,19}$/u.test(identity.bindingVersion) ||
    !/^\d{1,19}$/u.test(identity.admittedThroughPosition)
  )
    throw failure("LOAN_CONTEXT_STALE_SCOPE", false);
}
function validProviderId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[^\s\p{Cc}]{1,256}$/u.test(value) &&
    Buffer.byteLength(value, "utf8") <= 256
  );
}
function failure(
  code: string,
  retryable: boolean,
  category:
    "CONFLICT" | "AUTHORIZATION" | "VALIDATION" | "NOT_FOUND" = "CONFLICT",
) {
  return applicationFailure({
    code,
    category,
    retryable,
    safeMessage:
      "The response could not proceed safely; inspect its state before retrying.",
  });
}
function clarification(messageId: string): LoanTurnOutput {
  return {
    intent: {
      primary: "clarification_required",
      secondary: [],
      confidence: 1,
      evidenceMessageIds: [messageId],
    },
    sentiment: {
      label: "UNCERTAIN",
      confidence: 0,
      evidenceMessageIds: [messageId],
    },
    replyDraft: {
      text: "Which loan application is this message about? Please confirm the loan type so we can help you with the right lead.",
      language: "en",
      evidenceRefs: [messageId],
    },
    proposedActions: [],
  };
}
export function validateOutputEvidence(
  context: LoanContextPackage,
  output: LoanTurnOutput,
): void {
  const messages = new Set([
    ...context.trace.includedMessageIds,
    context.identity.inboundMessageId,
  ]);
  if (
    [
      ...output.intent.evidenceMessageIds,
      ...output.sentiment.evidenceMessageIds,
    ].some((id) => !messages.has(id))
  )
    throw failure("LOAN_RESPONSE_INVALID_EVIDENCE", false, "VALIDATION");
  const attachments = context.trace.attachmentEvidenceIds ?? [];
  const refs = new Set([
    ...messages,
    ...context.trace.knowledgeEvidenceIds,
    ...attachments,
    ...attachments.map((id) => `attachment:${id}`),
  ]);
  if (output.replyDraft.evidenceRefs.some((id) => !refs.has(id)))
    throw failure("LOAN_RESPONSE_INVALID_EVIDENCE", false, "VALIDATION");
  if (!output.replyDraft.text.trim() || output.replyDraft.text.length > 4096)
    throw failure("LOAN_RESPONSE_INVALID_REPLY", false, "VALIDATION");
}
