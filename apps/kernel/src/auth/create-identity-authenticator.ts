import type { FederatedIdentityRepository } from "@durbash/iam";

import type { KernelConfig } from "../config/index.js";
import { DevJwtAuthenticator } from "./dev-jwt-authenticator.js";
import type { IdentityAuthenticator } from "./identity-authenticator.js";
import { OidcJwtAuthenticator } from "./oidc-jwt-authenticator.js";

export function createIdentityAuthenticator(
  config: KernelConfig["auth"],
  federatedIdentities: FederatedIdentityRepository,
): IdentityAuthenticator {
  switch (config.mode) {
    case "dev_jwt":
      return new DevJwtAuthenticator(config);
    case "oidc":
      return new OidcJwtAuthenticator(config, federatedIdentities);
  }
}
