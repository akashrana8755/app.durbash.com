import type { ActorContext, TenantUnitOfWork } from "@durbash/shared";

import type {
  FoundationStatus,
  FoundationStatusRepository,
} from "./foundation-status.js";

export class ReadFoundationStatus {
  constructor(
    private readonly unitOfWork: TenantUnitOfWork,
    private readonly repository: FoundationStatusRepository,
  ) {}

  execute(actor: ActorContext): Promise<FoundationStatus> {
    return this.unitOfWork.withActor(actor, (scope) =>
      this.repository.read(scope),
    );
  }
}
