import { useEffect, useState } from "react";
import { endpointUrl } from "../api";

export interface CampaignKnowledgeLinks {
  campaignId: string;
  agentId: string;
  assignedDocumentCount: number;
  linkedDocumentCount: number;
  readyDocumentCount: number;
  collections: {
    id: string;
    name: string;
    status: "READY" | "PARTIAL" | "UNAVAILABLE";
    agentAllowed: boolean;
    documentCount: number;
    readyDocumentCount: number;
  }[];
  documents: {
    loanDocumentId: string;
    name: string;
    knowledgeDocumentId: string | null;
    collectionId: string | null;
    status: string;
  }[];
}

export async function loadCampaignKnowledgeLinks(
  token: string,
  campaignId: string,
  signal: AbortSignal,
): Promise<CampaignKnowledgeLinks> {
  const response = await fetch(
    endpointUrl(
      `/api/v1/loan-context/campaigns/${encodeURIComponent(campaignId)}/knowledge-links`,
    ),
    {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      cache: "no-store",
      credentials: "omit",
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    },
  );
  if (!response.ok)
    throw new Error(
      response.status === 401
        ? "Reconnect your workspace to see linked databases."
        : response.status === 403
          ? "You need access to this campaign and its knowledge databases."
          : "Linked databases could not be loaded. Please try again.",
    );
  const result = (await response
    .json()
    .catch(() => null)) as CampaignKnowledgeLinks | null;
  if (
    !result ||
    result.campaignId !== campaignId ||
    !Array.isArray(result.collections) ||
    !Array.isArray(result.documents) ||
    !result.collections.every(
      (item) =>
        item &&
        typeof item.id === "string" &&
        typeof item.name === "string" &&
        ["READY", "PARTIAL", "UNAVAILABLE"].includes(item.status) &&
        Number.isSafeInteger(item.documentCount) &&
        item.documentCount >= 0 &&
        Number.isSafeInteger(item.readyDocumentCount) &&
        item.readyDocumentCount >= 0 &&
        typeof item.agentAllowed === "boolean",
    )
  )
    throw new Error(
      "The server returned invalid database links. Please refresh.",
    );
  return result;
}

export function useCampaignKnowledgeLinks(token: string, campaignId: string) {
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<{
    links: CampaignKnowledgeLinks | null;
    loading: boolean;
    error: string;
  }>({ links: null, loading: Boolean(token), error: "" });
  useEffect(() => {
    const controller = new AbortController();
    setState({ links: null, loading: Boolean(token), error: "" });
    if (token) {
      void loadCampaignKnowledgeLinks(token, campaignId, controller.signal)
        .then((links) => {
          if (!controller.signal.aborted)
            setState({ links, loading: false, error: "" });
        })
        .catch((error: unknown) => {
          if (!controller.signal.aborted)
            setState({
              links: null,
              loading: false,
              error:
                error instanceof Error && !(error instanceof TypeError)
                  ? error.message
                  : "Linked databases could not be loaded. Please try again.",
            });
        });
    }
    return () => controller.abort();
  }, [token, campaignId, revision]);
  return { ...state, refresh: () => setRevision((value) => value + 1) };
}
