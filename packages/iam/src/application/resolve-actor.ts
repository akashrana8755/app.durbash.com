import {
  applicationFailure,
  type ActorContext,
  type TenantUnitOfWork,
  type VerifiedIdentity,
} from "@durbash/shared";

import type { MembershipRepository } from "./ports/membership-repository.js";

export class ResolveActor {
  constructor(
    private readonly unitOfWork: TenantUnitOfWork,
    private readonly memberships: MembershipRepository,
  ) {}

  async execute(identity: VerifiedIdentity): Promise<ActorContext> {
    const membership = await this.unitOfWork.withIdentity(identity, (scope) =>
      this.memberships.findActive(
        scope,
        identity.workspaceId,
        identity.principalId,
      ),
    );

    if (membership === null) {
      throw applicationFailure({
        code: "AUTHENTICATION_REQUIRED",
        category: "AUTHENTICATION",
        retryable: false,
        safeMessage: "Authentication is invalid or no longer active",
      });
    }

    if (membership.principalType !== identity.principalType) {
      throw applicationFailure({
        code: "AUTHENTICATION_REQUIRED",
        category: "AUTHENTICATION",
        retryable: false,
        safeMessage: "Authentication is invalid or no longer active",
      });
    }

    return Object.freeze({
      ...identity,
      membershipRole: membership.role,
      grantedPermissions: Object.freeze([...membership.permissions].sort()),
      permissionsVersion: membership.permissionsVersion,
    });
  }
}
