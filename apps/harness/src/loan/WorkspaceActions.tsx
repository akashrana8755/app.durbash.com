import { createContext, useContext } from "react";
import type { OutboundCapabilities } from "./outbound-api";

export interface WorkspaceActions {
  token: string;
  ready: boolean;
  capabilities: OutboundCapabilities | null;
  capabilityStatus?: "loading" | "configured" | "unconfigured" | "error";
  refreshCapabilities?: () => Promise<void>;
  refreshMetadata: () => Promise<void>;
}
export const WorkspaceActionsContext = createContext<WorkspaceActions | null>(
  null,
);
export const useWorkspaceActions = () => useContext(WorkspaceActionsContext);
