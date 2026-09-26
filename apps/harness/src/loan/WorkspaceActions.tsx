import { createContext, useContext } from "react";
import type { OutboundCapabilities } from "./outbound-api";

export interface WorkspaceActions {
  token: string;
  ready: boolean;
  capabilities: OutboundCapabilities | null;
  refreshMetadata: () => Promise<void>;
}
export const WorkspaceActionsContext = createContext<WorkspaceActions | null>(
  null,
);
export const useWorkspaceActions = () => useContext(WorkspaceActionsContext);
