import { createHash, randomUUID } from "node:crypto";
import { sql } from "kysely";
import { tenantDatabase } from "@durbash/infra/postgres";
import {
  applicationFailure,
  type ActorContext,
  type Clock,
  type TenantScope,
  type TenantUnitOfWork,
} from "@durbash/shared";
import type {
  LoanDocumentExtractionEngine,
  LoanDocumentExtractionHttpService,
  LoanDocumentExtractionResult,
  LoanExtractionMetadata,
  LoanExtractionStatus,
  LoanPrivateFileStore,
  RetryLoanDocumentExtraction,
} from "../loan-documents/contracts.js";
import { validateLoanAttachmentBytes } from "../loan-documents/private-file-store.js";
import {
  validateLoanDocumentData,
  validateStoredLoanDocumentData,
} from "../loan-documents/structured-facts.js";
import type {
  LoanTelemetrySink,
  LoanTelemetryCorrelation,
} from "../loan-observability/contracts.js";

export interface LoanExtractionJobRow {
  job_id: string;
  attachment_id: string;
  source_sha256: string;
  extractor_version: string;
  contact_id: string;
  campaign_id: string;
  lead_id: string;
  inbound_message_id: string;
  provider: string;
  provider_version: string;
  status: LoanExtractionStatus;
  attempts: number;
  processing_token: string | null;
  result: LoanDocumentExtractionResult | null;
  error_code: string | null;
  preview: string;
  completed_at: Date | string | null;
}
interface FileRow {
  attachment_id: string;
  sha256: string;
  storage_key: string;
  mime_type: string;
  original_filename: string;
  contact_id: string;
  campaign_id: string;
  lead_id: string;
  inbound_message_id: string;
  status: string;
}
const NON_RETRYABLE_SOURCE_ERRORS = new Set([
  "SOURCE_CHANGED",
  "FILE_HASH_MISMATCH",
  "EXTRACTION_RESULT_INVALID",
]);

/** Only bounded review data leaves the private result row. Result text is not
 * executable instructions and extraction never implies document verification. */
export function projectLoanExtraction(
  row: LoanExtractionJobRow,
): LoanExtractionMetadata {
  const result = row.result;
  const documentData = result?.documentData
    ? validateStoredLoanDocumentData(result.documentData, result.pages)
    : undefined;
  let remaining = 12_000;
  const pages = (result?.pages ?? []).map((page) => {
    const text = safeSlice(page.text, Math.max(remaining, 0));
    remaining -= text.length;
    return { pageNumber: page.pageNumber, text, confidence: page.confidence };
  });
  return {
    status: row.status,
    provider: result?.provider ?? row.provider,
    providerVersion: result?.providerVersion ?? row.provider_version,
    sha256: row.source_sha256,
    attempts: row.attempts,
    retryable:
      ["FAILED", "NEEDS_REVIEW", "UNSUPPORTED"].includes(row.status) &&
      row.attempts < 3 &&
      !NON_RETRYABLE_SOURCE_ERRORS.has(row.error_code ?? ""),
    errorCode: row.error_code,
    preview: row.preview,
    completedAt:
      row.completed_at === null
        ? null
        : new Date(row.completed_at).toISOString(),
    pages,
    fields: result?.fields ?? [],
    warnings: result?.warnings ?? [],
    ...(documentData ? { documentData } : {}),
    ...(result?.needsReview === undefined
      ? {}
      : { needsReview: result.needsReview }),
  };
}

/** No OCR runs inside admission/upload. This worker discovers stored assigned
 * bytes and commits a lease before any provider call. Completion is pinned to
 * the original source hash and lead, independently of the current binding. */
export class PostgresLoanDocumentExtractionService implements LoanDocumentExtractionHttpService {
  private readonly leaseMs: number;
  private readonly retryDelayMs: number;
  constructor(
    private readonly unitOfWork: TenantUnitOfWork,
    private readonly store: LoanPrivateFileStore,
    private readonly extractor: LoanDocumentExtractionEngine,
    private readonly clock: Clock = { now: () => new Date() },
    private readonly options: {
      leaseMs?: number;
      retryDelayMs?: number;
      telemetry?: LoanTelemetrySink;
      resolveExtractor?: (
        actor: ActorContext,
      ) => Promise<LoanDocumentExtractionEngine>;
    } = {},
  ) {
    this.leaseMs = options.leaseMs ?? 240_000;
    this.retryDelayMs = options.retryDelayMs ?? 30_000;
    if (
      !validText(extractor.provider, 100) ||
      !validText(extractor.version, 200) ||
      !Number.isInteger(this.leaseMs) ||
      this.leaseMs < 1000 ||
      this.leaseMs > 600_000 ||
      !Number.isInteger(this.retryDelayMs) ||
      this.retryDelayMs < 1000 ||
      this.retryDelayMs > 3600_000
    )
      throw new Error("Invalid document extraction worker configuration");
  }

  async tick(
    actor: ActorContext,
    options: { limit?: number } = {},
  ): Promise<{
    discovered: number;
    processed: number;
    extracted: number;
    needsReview: number;
    failed: number;
    unsupported: number;
    retried: number;
  }> {
    if (this.options.resolveExtractor)
      return (await this.forCurrentConfiguration(actor)).tick(actor, options);
    const limit = options.limit ?? 5;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
      throw new Error("Invalid extraction batch size");
    const discovered = await this.discover(actor);
    const totals = {
      discovered,
      processed: 0,
      extracted: 0,
      needsReview: 0,
      failed: 0,
      unsupported: 0,
      retried: 0,
    };
    for (let index = 0; index < limit; index++) {
      const claimed = await this.claim(actor);
      if (!claimed) break;
      const { job, file, token } = claimed;
      let outcome: Outcome;
      if (claimed.cachedOutcome) outcome = claimed.cachedOutcome;
      else
        try {
          const bytes = await this.store.read(
            actor.workspaceId,
            file.storage_key,
          );
          if (
            createHash("sha256").update(bytes).digest("hex") !==
            job.source_sha256
          )
            throw extractionError("FILE_HASH_MISMATCH");
          validateLoanAttachmentBytes(bytes, file.mime_type, job.source_sha256);
          // A new structured recipe can reuse previously completed OCR from
          // the exact same private file. Keep the original immutable job/audit.
          const previous = this.extractor.structureExisting
            ? await this.unitOfWork.withActor(actor, async (scope) => {
                const rows = await sql<{
                  result: LoanDocumentExtractionResult;
                }>`
                  SELECT result FROM loan.document_extraction_jobs
                  WHERE workspace_id=${scope.workspaceId}::uuid AND attachment_id=${job.attachment_id}::uuid
                    AND source_sha256=${job.source_sha256} AND job_id<>${job.job_id}::uuid
                    AND contact_id=${job.contact_id} AND lead_id=${job.lead_id} AND campaign_id=${job.campaign_id}
                    AND status='EXTRACTED' AND result IS NOT NULL
                  ORDER BY created_at DESC,job_id DESC LIMIT 1`.execute(
                  tenantDatabase(scope),
                );
                if (!rows.rows[0]) return null;
                try {
                  return validateResult(rows.rows[0].result);
                } catch {
                  return null;
                }
              })
            : null;
          const extract = async () =>
            validateResult(
              previous && this.extractor.structureExisting
                ? await this.extractor.structureExisting(previous)
                : await this.extractor.extract({
                    bytes,
                    mimeType: file.mime_type,
                    fileName: file.original_filename,
                    sha256: job.source_sha256,
                  }),
            );
          const result = this.options.telemetry
            ? await this.options.telemetry.run(
                await this.documentCorrelation(actor, job),
                "document",
                extract,
              )
            : await extract();
          const review =
            result.needsReview === true ||
            result.documentData?.status === "NEEDS_REVIEW" ||
            result.warnings.length > 0 ||
            result.pages.some((page) => !page.text.trim()) ||
            result.pages.some(
              (page) => page.confidence !== null && page.confidence < 0.8,
            ) ||
            result.fields.some(
              (field) => field.confidence !== null && field.confidence < 0.8,
            );
          outcome = {
            status: review ? "NEEDS_REVIEW" : "EXTRACTED",
            result,
            code: review ? "EXTRACTION_REVIEW_REQUIRED" : null,
            retryable: false,
          };
        } catch (error) {
          outcome = failedOutcome(error);
        }
      const saved = await this.complete(actor, job, token, outcome);
      if (saved === null) continue;
      totals.processed++;
      if (saved === "EXTRACTED") totals.extracted++;
      else if (saved === "NEEDS_REVIEW") totals.needsReview++;
      else if (saved === "UNSUPPORTED") totals.unsupported++;
      else if (saved === "QUEUED") totals.retried++;
      else totals.failed++;
    }
    return totals;
  }

  async retry(
    actor: ActorContext,
    attachmentId: string,
    input: RetryLoanDocumentExtraction,
  ): Promise<{ extraction: LoanExtractionMetadata }> {
    if (this.options.resolveExtractor)
      return (await this.forCurrentConfiguration(actor)).retry(
        actor,
        attachmentId,
        input,
      );
    uuid(attachmentId);
    uuid(input.commandId);
    if (
      input.expectedSha256 !== undefined &&
      !/^[a-f0-9]{64}$/.test(input.expectedSha256)
    )
      throw failure("INPUT_INVALID", "VALIDATION");
    if (
      actor.principalType !== "HUMAN" ||
      actor.authenticationMethod === "WEBHOOK" ||
      !["OWNER", "OPERATOR"].includes(actor.membershipRole)
    )
      throw failure("FORBIDDEN", "AUTHORIZATION");
    const hash = createHash("sha256")
      .update(
        JSON.stringify({
          attachmentId,
          expectedSha256: input.expectedSha256 ?? null,
        }),
      )
      .digest("hex");
    return this.unitOfWork.withActor(actor, async (scope) => {
      await lock(scope, actor);
      const db = tenantDatabase(scope);
      const membership = await sql<{
        role: string;
      }>`SELECT role FROM iam.workspace_memberships WHERE workspace_id=${scope.workspaceId}::uuid AND principal_id=${actor.principalId}::uuid`.execute(
        db,
      );
      if (!["OWNER", "OPERATOR"].includes(membership.rows[0]?.role ?? ""))
        throw failure("FORBIDDEN", "AUTHORIZATION");
      const replay = await sql<{
        job_id: string;
        request_hash: string;
      }>`SELECT job_id,request_hash FROM loan.document_extraction_retries WHERE workspace_id=${scope.workspaceId}::uuid AND command_id=${input.commandId}::uuid`.execute(
        db,
      );
      if (replay.rows[0]) {
        if (replay.rows[0].request_hash !== hash)
          throw failure("RETRY_CONFLICT", "CONFLICT");
        return {
          extraction: projectLoanExtraction(
            (await readJob(scope, replay.rows[0].job_id))!,
          ),
        };
      }
      const selected =
        await sql<LoanExtractionJobRow>`SELECT j.* FROM loan.document_extraction_jobs j JOIN loan.lead_attachments a ON a.workspace_id=j.workspace_id AND a.attachment_id=j.attachment_id AND a.sha256=j.source_sha256
        WHERE j.workspace_id=${scope.workspaceId}::uuid AND j.attachment_id=${attachmentId}::uuid
          AND a.status='READY' AND a.lead_id=j.lead_id AND a.campaign_id=j.campaign_id ORDER BY j.updated_at DESC,j.created_at DESC,j.job_id DESC LIMIT 1 FOR UPDATE OF j`.execute(
          db,
        );
      let job = selected.rows[0];
      if (!job) throw failure("NOT_FOUND", "NOT_FOUND");
      if (
        input.expectedSha256 !== undefined &&
        input.expectedSha256 !== job.source_sha256
      )
        throw failure("SOURCE_CHANGED", "CONFLICT");
      if (!projectLoanExtraction(job).retryable)
        throw failure("NOT_RETRYABLE", "CONFLICT");
      if (job.extractor_version !== this.extractor.version) {
        // Retry uses the Owner's current selection even before the next worker
        // discovery pass, preserving the prior recipe's result and attempts.
        await sql`INSERT INTO loan.document_extraction_jobs(workspace_id,job_id,attachment_id,source_sha256,extractor_version,contact_id,campaign_id,lead_id,inbound_message_id,provider,provider_version,available_at)
          VALUES(${scope.workspaceId}::uuid,gen_random_uuid(),${job.attachment_id}::uuid,${job.source_sha256},${this.extractor.version},${job.contact_id},${job.campaign_id},${job.lead_id},${job.inbound_message_id},${this.extractor.provider},${this.extractor.version},${this.clock.now()})
          ON CONFLICT(workspace_id,attachment_id,source_sha256,extractor_version) DO NOTHING`.execute(
          db,
        );
        const target =
          await sql<LoanExtractionJobRow>`SELECT * FROM loan.document_extraction_jobs WHERE workspace_id=${scope.workspaceId}::uuid AND attachment_id=${attachmentId}::uuid AND source_sha256=${job.source_sha256} AND extractor_version=${this.extractor.version} FOR UPDATE`.execute(
            db,
          );
        job = target.rows[0]!;
        if (job.status !== "QUEUED" && !projectLoanExtraction(job).retryable)
          throw failure("NOT_RETRYABLE", "CONFLICT");
      }
      await sql`INSERT INTO loan.document_extraction_retries(workspace_id,command_id,job_id,attachment_id,request_hash,principal_id)
        VALUES(${scope.workspaceId}::uuid,${input.commandId}::uuid,${job.job_id}::uuid,${attachmentId}::uuid,${hash},${actor.principalId}::uuid)`.execute(
        db,
      );
      await sql`UPDATE loan.document_extraction_jobs SET status='QUEUED',available_at=${this.clock.now()},error_code=NULL,result=NULL,preview='',completed_at=NULL,updated_at=clock_timestamp()
        WHERE workspace_id=${scope.workspaceId}::uuid AND job_id=${job.job_id}::uuid`.execute(
        db,
      );
      await sql`UPDATE loan.lead_attachments SET extraction_status='NOT_ATTEMPTED',extracted_text=NULL WHERE workspace_id=${scope.workspaceId}::uuid AND attachment_id=${attachmentId}::uuid AND sha256=${job.source_sha256}`.execute(
        db,
      );
      await revision(scope, actor);
      return {
        extraction: projectLoanExtraction((await readJob(scope, job.job_id))!),
      };
    });
  }

  private async forCurrentConfiguration(
    actor: ActorContext,
  ): Promise<PostgresLoanDocumentExtractionService> {
    const extractor = await this.options.resolveExtractor!(actor);
    return new PostgresLoanDocumentExtractionService(
      this.unitOfWork,
      this.store,
      extractor,
      this.clock,
      {
        leaseMs: this.leaseMs,
        retryDelayMs: this.retryDelayMs,
        ...(this.options.telemetry
          ? { telemetry: this.options.telemetry }
          : {}),
      },
    );
  }

  private async documentCorrelation(
    actor: ActorContext,
    job: LoanExtractionJobRow,
  ): Promise<LoanTelemetryCorrelation> {
    const base: LoanTelemetryCorrelation = {
      workspaceId: actor.workspaceId,
      traceId: actor.traceId,
      contactId: job.contact_id,
      leadId: job.lead_id,
      campaignId: job.campaign_id,
      jobId: job.job_id,
      attempt: job.attempts,
    };
    try {
      const attribution = await this.unitOfWork.withActor(
        actor,
        async (scope) =>
          (
            await sql<{
              traceId: string;
              accountId: string;
              providerMessageId: string;
            }>`SELECT i.trace_id AS "traceId",i.account_id AS "accountId",i.provider_message_id AS "providerMessageId" FROM loan.whatsapp_admissions a JOIN loan.whatsapp_cloud_inbox i ON i.workspace_id=a.workspace_id AND i.account_id=a.account_id AND i.provider_message_id=a.provider_message_id WHERE a.workspace_id=${scope.workspaceId}::uuid AND a.inbound_message_id=${job.inbound_message_id} LIMIT 1`.execute(
              tenantDatabase(scope),
            )
          ).rows[0],
      );
      return attribution ? { ...base, ...attribution } : base;
    } catch {
      return base;
    }
  }

  private discover(actor: ActorContext): Promise<number> {
    return this.unitOfWork.withActor(actor, async (scope) => {
      await lock(scope, actor);
      const db = tenantDatabase(scope);
      const structuredVersion =
        this.extractor.documentDataSchemaVersion ?? null;
      const candidates = await sql<{
        attachment_id: string;
        contact_id: string;
      }>`SELECT a.attachment_id,a.contact_id
        FROM loan.lead_attachments a WHERE a.workspace_id=${scope.workspaceId}::uuid AND a.status='READY' AND a.storage_key IS NOT NULL AND a.sha256 IS NOT NULL AND a.lead_id IS NOT NULL
          AND (a.extraction_status<>'SUCCEEDED' OR ${structuredVersion}::text IS NOT NULL)
          AND NOT EXISTS(SELECT 1 FROM loan.document_extraction_jobs j WHERE j.workspace_id=a.workspace_id AND j.attachment_id=a.attachment_id AND j.source_sha256=a.sha256
            AND (j.extractor_version=${this.extractor.version} OR (j.status='EXTRACTED' AND (${structuredVersion}::text IS NULL OR j.result#>>'{documentData,schemaVersion}'=${structuredVersion}::text))))
          AND NOT EXISTS(SELECT 1 FROM loan.document_extraction_jobs j WHERE j.workspace_id=a.workspace_id AND j.attachment_id=a.attachment_id AND j.status='PROCESSING'
            AND (j.lease_until>${this.clock.now()} OR EXISTS(SELECT 1 FROM loan.document_extraction_attempts t WHERE t.workspace_id=j.workspace_id AND t.job_id=j.job_id AND t.attempt=j.attempts AND t.processing_token=j.processing_token AND t.result IS NOT NULL)))
          AND NOT EXISTS(SELECT 1 FROM loan.response_contact_locks l WHERE l.workspace_id=a.workspace_id AND l.contact_id=a.contact_id AND l.lease_until>clock_timestamp())
        ORDER BY a.created_at,a.attachment_id LIMIT 100`.execute(db);
      let count = 0;
      for (const candidate of candidates.rows) {
        if (await responseBusy(scope, candidate.contact_id)) continue;
        // Fence expired calls from an older recipe before creating replacement
        // work. A late provider response must not overwrite the new selection.
        await sql`UPDATE loan.document_extraction_attempts t SET status='ABANDONED',error_code='EXTRACTION_LEASE_EXPIRED',completed_at=${this.clock.now()}
          FROM loan.document_extraction_jobs j WHERE t.workspace_id=j.workspace_id AND t.job_id=j.job_id AND t.attempt=j.attempts AND t.status='PROCESSING'
          AND j.workspace_id=${scope.workspaceId}::uuid AND j.attachment_id=${candidate.attachment_id}::uuid AND j.status='PROCESSING' AND j.extractor_version<>${this.extractor.version}`.execute(
          db,
        );
        await sql`UPDATE loan.document_extraction_jobs SET status='FAILED',error_code='EXTRACTION_LEASE_EXPIRED',processing_token=NULL,lease_until=NULL,completed_at=${this.clock.now()},updated_at=clock_timestamp()
          WHERE workspace_id=${scope.workspaceId}::uuid AND attachment_id=${candidate.attachment_id}::uuid AND status='PROCESSING' AND extractor_version<>${this.extractor.version}`.execute(
          db,
        );
        const result =
          await sql`INSERT INTO loan.document_extraction_jobs(workspace_id,job_id,attachment_id,source_sha256,extractor_version,contact_id,campaign_id,lead_id,inbound_message_id,provider,provider_version,available_at)
          SELECT a.workspace_id,gen_random_uuid(),a.attachment_id,a.sha256,${this.extractor.version},a.contact_id,a.campaign_id,a.lead_id,a.inbound_message_id,${this.extractor.provider},${this.extractor.version},${this.clock.now()}
          FROM loan.lead_attachments a WHERE a.workspace_id=${scope.workspaceId}::uuid AND a.attachment_id=${candidate.attachment_id}::uuid
          ON CONFLICT(workspace_id,attachment_id,source_sha256,extractor_version) DO NOTHING RETURNING job_id`.execute(
            db,
          );
        count += result.rows.length;
      }
      return count;
    });
  }

  private claim(actor: ActorContext): Promise<{
    job: LoanExtractionJobRow;
    file: FileRow;
    token: string;
    cachedOutcome?: Outcome;
  } | null> {
    return this.unitOfWork.withActor(actor, async (scope) => {
      await lock(scope, actor);
      const db = tenantDatabase(scope);
      const now = this.clock.now();
      // A completed provider outcome awaiting a response lease is durable in the
      // private attempt row. Publish it before considering lease expiry/retry.
      const selected = await sql<
        LoanExtractionJobRow & { cached_outcome: Outcome | null }
      >`SELECT j.*,a.result AS cached_outcome FROM loan.document_extraction_jobs j
        LEFT JOIN loan.document_extraction_attempts a ON a.workspace_id=j.workspace_id AND a.job_id=j.job_id AND a.attempt=j.attempts AND a.processing_token=j.processing_token AND a.status IN ('EXTRACTED','NEEDS_REVIEW','FAILED','UNSUPPORTED')
        WHERE j.workspace_id=${scope.workspaceId}::uuid AND (j.extractor_version=${this.extractor.version} OR (j.status='PROCESSING' AND a.result IS NOT NULL))
        AND ((j.status='QUEUED' AND j.available_at<=${now} AND j.attempts<3) OR (j.status='PROCESSING' AND (j.lease_until<=${now} OR a.result IS NOT NULL)))
        AND NOT EXISTS(SELECT 1 FROM loan.document_extraction_jobs newer WHERE newer.workspace_id=j.workspace_id AND newer.attachment_id=j.attachment_id AND newer.source_sha256=j.source_sha256 AND newer.job_id<>j.job_id
          AND ((newer.status IN ('EXTRACTED','NEEDS_REVIEW') AND newer.updated_at>j.updated_at) OR (newer.status='PROCESSING' AND newer.lease_until>${now})))
        AND NOT EXISTS(SELECT 1 FROM loan.response_contact_locks l WHERE l.workspace_id=j.workspace_id AND l.contact_id=j.contact_id AND l.lease_until>clock_timestamp())
        ORDER BY (a.result IS NOT NULL) DESC,j.available_at,j.created_at,j.job_id LIMIT 1 FOR UPDATE OF j`.execute(
        db,
      );
      const job = selected.rows[0];
      if (!job) return null;
      if (await responseBusy(scope, job.contact_id)) return null;
      const files =
        await sql<FileRow>`SELECT * FROM loan.lead_attachments WHERE workspace_id=${scope.workspaceId}::uuid AND attachment_id=${job.attachment_id}::uuid FOR UPDATE`.execute(
          db,
        );
      const file = files.rows[0];
      if (!sameSource(job, file)) {
        await sql`UPDATE loan.document_extraction_jobs SET status='FAILED',error_code='SOURCE_CHANGED',processing_token=NULL,lease_until=NULL,completed_at=${now},updated_at=clock_timestamp() WHERE workspace_id=${scope.workspaceId}::uuid AND job_id=${job.job_id}::uuid`.execute(
          db,
        );
        return null;
      }
      // A previously used recipe may already have queued work, so discovery
      // does not always create a replacement row. Fence expired siblings here
      // too before allowing this job to run or publish a cached result.
      await sql`UPDATE loan.document_extraction_attempts t SET status='ABANDONED',error_code='EXTRACTION_LEASE_EXPIRED',completed_at=${now}
        FROM loan.document_extraction_jobs old WHERE t.workspace_id=old.workspace_id AND t.job_id=old.job_id AND t.attempt=old.attempts AND t.status='PROCESSING'
        AND old.workspace_id=${scope.workspaceId}::uuid AND old.attachment_id=${job.attachment_id}::uuid AND old.job_id<>${job.job_id}::uuid AND old.status='PROCESSING' AND old.lease_until<=${now}`.execute(
        db,
      );
      await sql`UPDATE loan.document_extraction_jobs SET status='FAILED',error_code='EXTRACTION_LEASE_EXPIRED',processing_token=NULL,lease_until=NULL,completed_at=${now},updated_at=clock_timestamp()
        WHERE workspace_id=${scope.workspaceId}::uuid AND attachment_id=${job.attachment_id}::uuid AND job_id<>${job.job_id}::uuid AND status='PROCESSING' AND lease_until<=${now}`.execute(
        db,
      );
      if (job.cached_outcome && job.processing_token) {
        await sql`UPDATE loan.document_extraction_jobs SET lease_until=${new Date(now.getTime() + this.leaseMs)} WHERE workspace_id=${scope.workspaceId}::uuid AND job_id=${job.job_id}::uuid`.execute(
          db,
        );
        return {
          job,
          file: file!,
          token: job.processing_token,
          cachedOutcome: job.cached_outcome,
        };
      }
      if (job.status === "PROCESSING") {
        await sql`UPDATE loan.document_extraction_attempts SET status='ABANDONED',error_code='EXTRACTION_LEASE_EXPIRED',completed_at=${now}
          WHERE workspace_id=${scope.workspaceId}::uuid AND job_id=${job.job_id}::uuid AND attempt=${job.attempts} AND status='PROCESSING'`.execute(
          db,
        );
        if (job.attempts >= 3) {
          await sql`UPDATE loan.document_extraction_jobs SET status='FAILED',error_code='EXTRACTION_LEASE_EXPIRED',processing_token=NULL,lease_until=NULL,completed_at=${now},updated_at=clock_timestamp()
            WHERE workspace_id=${scope.workspaceId}::uuid AND job_id=${job.job_id}::uuid`.execute(
            db,
          );
          return null;
        }
      }
      const token = randomUUID();
      await sql`UPDATE loan.document_extraction_jobs SET status='PROCESSING',attempts=attempts+1,processing_token=${token}::uuid,lease_until=${new Date(now.getTime() + this.leaseMs)},error_code=NULL,updated_at=clock_timestamp()
        WHERE workspace_id=${scope.workspaceId}::uuid AND job_id=${job.job_id}::uuid`.execute(
        db,
      );
      await sql`INSERT INTO loan.document_extraction_attempts(workspace_id,job_id,attempt,processing_token,status,started_at) VALUES(${scope.workspaceId}::uuid,${job.job_id}::uuid,${job.attempts + 1},${token}::uuid,'PROCESSING',${now})`.execute(
        db,
      );
      return {
        job: { ...job, attempts: job.attempts + 1 },
        file: file!,
        token,
      };
    });
  }

  private complete(
    actor: ActorContext,
    original: LoanExtractionJobRow,
    token: string,
    outcome: Outcome,
  ): Promise<LoanExtractionStatus | null> {
    return this.unitOfWork.withActor(actor, async (scope) => {
      await lock(scope, actor);
      const db = tenantDatabase(scope);
      const now = this.clock.now();
      const rows =
        await sql<LoanExtractionJobRow>`SELECT * FROM loan.document_extraction_jobs WHERE workspace_id=${scope.workspaceId}::uuid AND job_id=${original.job_id}::uuid
        AND status='PROCESSING' AND processing_token=${token}::uuid FOR UPDATE`.execute(
          db,
        );
      const job = rows.rows[0];
      if (!job) return null;
      // The contact row is also locked by response claim. Merely checking for an
      // active lease would allow a response to start between check and publish.
      const busy = await responseBusy(scope, job.contact_id);
      const files =
        await sql<FileRow>`SELECT * FROM loan.lead_attachments WHERE workspace_id=${scope.workspaceId}::uuid AND attachment_id=${job.attachment_id}::uuid FOR UPDATE`.execute(
          db,
        );
      if (!sameSource(job, files.rows[0]))
        outcome = {
          status: "FAILED",
          code: "SOURCE_CHANGED",
          retryable: false,
          result: null,
        };
      await sql`UPDATE loan.document_extraction_attempts SET status=${outcome.status},error_code=${outcome.code},result=${JSON.stringify(outcome)}::jsonb,completed_at=${now}
        WHERE workspace_id=${scope.workspaceId}::uuid AND job_id=${job.job_id}::uuid AND attempt=${job.attempts} AND processing_token=${token}::uuid`.execute(
        db,
      );
      // Keep all context-visible metadata stable during a live response. A
      // later tick (including a restarted worker) publishes this cached outcome
      // without rereading bytes, spending another provider call or attempt.
      if (busy) return null;
      const again = outcome.retryable && job.attempts < 3;
      const status = again ? "QUEUED" : outcome.status;
      const preview = outcome.result ? extractionPreview(outcome.result) : "";
      const result =
        outcome.result === null ? null : JSON.stringify(outcome.result);
      await sql`UPDATE loan.document_extraction_jobs SET status=${status},processing_token=NULL,lease_until=NULL,error_code=${outcome.code},result=${result}::jsonb,preview=${preview},
        provider=${outcome.result?.provider ?? job.provider},provider_version=${outcome.result?.providerVersion ?? job.provider_version},
        available_at=${new Date(now.getTime() + this.retryDelayMs * 2 ** Math.max(0, job.attempts - 1))},completed_at=${again ? null : now},updated_at=clock_timestamp()
        WHERE workspace_id=${scope.workspaceId}::uuid AND job_id=${job.job_id}::uuid`.execute(
        db,
      );
      if (sameSource(job, files.rows[0])) {
        const legacy =
          status === "EXTRACTED"
            ? "SUCCEEDED"
            : status === "UNSUPPORTED"
              ? "UNSUPPORTED"
              : status === "FAILED"
                ? "FAILED"
                : "NOT_ATTEMPTED";
        await sql`UPDATE loan.lead_attachments SET extraction_status=${legacy},extracted_text=${status === "EXTRACTED" ? preview : null}
          WHERE workspace_id=${scope.workspaceId}::uuid AND attachment_id=${job.attachment_id}::uuid AND sha256=${job.source_sha256}`.execute(
          db,
        );
      }
      return status;
    });
  }
}

interface Outcome {
  status: "EXTRACTED" | "NEEDS_REVIEW" | "FAILED" | "UNSUPPORTED";
  result: LoanDocumentExtractionResult | null;
  code: string | null;
  retryable: boolean;
}
function failedOutcome(error: unknown): Outcome {
  const record =
    typeof error === "object" && error !== null
      ? (error as Record<string, unknown>)
      : {};
  const code =
    typeof record["code"] === "string" &&
    /^[A-Z][A-Z0-9_]{0,99}$/.test(record["code"])
      ? record["code"]
      : "EXTRACTION_FAILED";
  const unsupported = /(?:UNSUPPORTED|NOT_CONFIGURED|OCR_DISABLED)/.test(code);
  return {
    status: unsupported
      ? "UNSUPPORTED"
      : record["needsReview"] === true
        ? "NEEDS_REVIEW"
        : "FAILED",
    result: null,
    code,
    retryable:
      !unsupported &&
      record["needsReview"] !== true &&
      record["retryable"] === true,
  };
}
function extractionError(code: string): Error {
  return Object.assign(new Error("Private document extraction failed"), {
    code,
    retryable: false,
  });
}
function validateResult(
  raw: LoanDocumentExtractionResult,
): LoanDocumentExtractionResult {
  if (
    !raw ||
    !validText(raw.provider, 100) ||
    !validText(raw.providerVersion, 200) ||
    !isArray(raw.pages) ||
    raw.pages.length < 1 ||
    raw.pages.length > 50 ||
    !isArray(raw.fields) ||
    raw.fields.length > 100 ||
    !isArray(raw.warnings) ||
    raw.warnings.length > 50 ||
    (raw.needsReview !== undefined && typeof raw.needsReview !== "boolean")
  )
    throw extractionError("EXTRACTION_RESULT_INVALID");
  const pages = new Set<number>();
  let total = 0;
  for (const page of raw.pages) {
    if (
      !Number.isInteger(page.pageNumber) ||
      page.pageNumber < 1 ||
      page.pageNumber > 50 ||
      pages.has(page.pageNumber) ||
      typeof page.text !== "string" ||
      page.text.includes("\u0000") ||
      !confidence(page.confidence)
    )
      throw extractionError("EXTRACTION_RESULT_INVALID");
    pages.add(page.pageNumber);
    total += page.text.length;
  }
  for (const field of raw.fields)
    if (
      !validText(field.label, 500) ||
      !validText(field.value, 4000) ||
      !pages.has(field.pageNumber) ||
      !confidence(field.confidence)
    )
      throw extractionError("EXTRACTION_RESULT_INVALID");
  if (
    total > 100_000 ||
    raw.warnings.some((warning) => !validText(warning, 1000))
  )
    throw extractionError("EXTRACTION_RESULT_INVALID");
  const result: LoanDocumentExtractionResult = {
    provider: raw.provider,
    providerVersion: raw.providerVersion,
    pages: raw.pages.map((p) => ({
      pageNumber: p.pageNumber,
      text: p.text,
      confidence: p.confidence,
    })),
    fields: raw.fields.map((f) => ({
      label: f.label,
      value: f.value,
      pageNumber: f.pageNumber,
      confidence: f.confidence,
    })),
    warnings: [...raw.warnings],
    ...(raw.documentData === undefined
      ? {}
      : {
          documentData: validateLoanDocumentData(raw.documentData, raw.pages),
        }),
    ...(raw.needsReview === undefined ? {} : { needsReview: raw.needsReview }),
  };
  if (Buffer.byteLength(JSON.stringify(result), "utf8") > 240_000)
    throw extractionError("EXTRACTION_RESULT_INVALID");
  return result;
}
function confidence(value: number | null): boolean {
  return (
    value === null ||
    (typeof value === "number" &&
      Number.isFinite(value) &&
      value >= 0 &&
      value <= 1)
  );
}
// Preserve the declared element type while checking untrusted provider output
// at runtime (Array.isArray would narrow readonly arrays to any[]).
function isArray(value: unknown): boolean {
  return Array.isArray(value);
}
function validText(value: unknown, max: number): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= max &&
    !value.includes("\u0000")
  );
}
function safeSlice(value: string, length: number): string {
  const text = value.slice(0, length);
  const end = text.charCodeAt(text.length - 1);
  return end >= 0xd800 && end <= 0xdbff ? text.slice(0, -1) : text;
}
function extractionPreview(result: LoanDocumentExtractionResult): string {
  return safeSlice(
    result.pages
      .map((page) => `[Page ${page.pageNumber}]\n${page.text}`)
      .join("\n\n"),
    12_000,
  );
}
function sameSource(
  job: LoanExtractionJobRow,
  file: FileRow | undefined,
): boolean {
  return (
    !!file &&
    file.status === "READY" &&
    file.sha256 === job.source_sha256 &&
    !!file.storage_key &&
    file.lead_id === job.lead_id &&
    file.campaign_id === job.campaign_id &&
    file.contact_id === job.contact_id &&
    file.inbound_message_id === job.inbound_message_id
  );
}
async function readJob(
  scope: TenantScope,
  id: string,
): Promise<LoanExtractionJobRow | undefined> {
  return (
    await sql<LoanExtractionJobRow>`SELECT * FROM loan.document_extraction_jobs WHERE workspace_id=${scope.workspaceId}::uuid AND job_id=${id}::uuid`.execute(
      tenantDatabase(scope),
    )
  ).rows[0];
}
async function responseBusy(
  scope: TenantScope,
  contactId: string,
): Promise<boolean> {
  const db = tenantDatabase(scope);
  await sql`INSERT INTO loan.response_contact_locks(workspace_id,contact_id) VALUES(${scope.workspaceId}::uuid,${contactId}) ON CONFLICT DO NOTHING`.execute(
    db,
  );
  const row = await sql<{
    busy: boolean;
  }>`SELECT COALESCE(lease_until>clock_timestamp(),false) AS busy FROM loan.response_contact_locks
    WHERE workspace_id=${scope.workspaceId}::uuid AND contact_id=${contactId} FOR UPDATE`.execute(
    db,
  );
  return row.rows[0]?.busy === true;
}
async function lock(scope: TenantScope, actor: ActorContext): Promise<void> {
  if (
    !actor.grantedPermissions.includes("loan:read") ||
    !actor.grantedPermissions.includes("loan:write")
  )
    throw failure("FORBIDDEN", "AUTHORIZATION");
  const result = await sql<{
    allowed: boolean;
  }>`SELECT loan.assert_current_actor(${actor.permissionsVersion},${actor.principalType},ARRAY['loan:read','loan:write']::text[]) AS allowed`.execute(
    tenantDatabase(scope),
  );
  if (!result.rows[0]?.allowed) throw failure("FORBIDDEN", "AUTHORIZATION");
  await sql`SELECT revision FROM loan.workspaces WHERE workspace_id=${scope.workspaceId}::uuid FOR UPDATE`.execute(
    tenantDatabase(scope),
  );
}
async function revision(
  scope: TenantScope,
  actor: ActorContext,
): Promise<void> {
  await sql`UPDATE loan.workspaces SET revision=revision+1,updated_at=clock_timestamp(),updated_by_principal_id=${actor.principalId}::uuid WHERE workspace_id=${scope.workspaceId}::uuid`.execute(
    tenantDatabase(scope),
  );
}
function uuid(value: string): void {
  if (
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(
      value,
    )
  )
    throw failure("INPUT_INVALID", "VALIDATION");
}
function failure(
  code: string,
  category: "AUTHORIZATION" | "VALIDATION" | "NOT_FOUND" | "CONFLICT",
): Error {
  return applicationFailure({
    code: `LOAN_DOCUMENT_EXTRACTION_${code}`,
    category,
    retryable: false,
    safeMessage:
      "Private document extraction is unavailable or cannot be retried",
  });
}
