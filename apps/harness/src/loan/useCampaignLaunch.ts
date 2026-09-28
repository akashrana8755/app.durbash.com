import { useEffect, useRef, useState } from "react";
import {
  campaignLaunchActive,
  readCampaignLaunch,
  readLatestCampaignLaunch,
  submitCampaignLaunch,
  type CampaignLaunchResult,
  type CampaignLaunchRequest,
} from "./outbound-api";
import { STAFF_ACCESS_EVENT } from "./staff-http";
import { makeId, type Campaign } from "./types";
import type { WorkspaceActions } from "./WorkspaceActions";
import { WorkspaceRequestError } from "./workspace-store";

interface LaunchState {
  key: string;
  launch: CampaignLaunchResult | null;
  commandId: string | null;
  busy: boolean;
  discovered: boolean;
  denied: boolean;
  retryAvailable: boolean;
  error: string;
}
const empty = (key: string): LaunchState => ({
  key,
  launch: null,
  commandId: null,
  busy: true,
  discovered: false,
  denied: false,
  retryAvailable: false,
  error: "",
});

/** Persist only request identifiers. Never store credentials or recipient results. */
async function storageKey(token: string, subject: string, campaignId: string) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify([token, subject])),
  );
  const namespace = Array.from(new Uint8Array(digest), (value) =>
    value.toString(16).padStart(2, "0"),
  ).join("");
  return `durbash.campaign-launch.v1.${namespace}.${encodeURIComponent(campaignId)}`;
}
type PendingLaunch = {
  commandId: string;
  campaignId?: string;
  templateId?: string;
};
const pendingMemory = new Map<string, PendingLaunch>();
function savedCommand(key: string): PendingLaunch | null {
  try {
    const memory = pendingMemory.get(key);
    if (memory) return memory;
    const saved = sessionStorage.getItem(key);
    if (!saved) return null;
    // Earlier versions saved only an ID; it remains checkable but cannot be replayed.
    if (/^[a-f0-9-]{36}$/i.test(saved)) return { commandId: saved };
    const value: unknown = JSON.parse(saved);
    if (
      value === null ||
      typeof value !== "object" ||
      !("commandId" in value) ||
      typeof value.commandId !== "string" ||
      !/^[a-f0-9-]{36}$/i.test(value.commandId) ||
      ("campaignId" in value && typeof value.campaignId !== "string") ||
      ("templateId" in value && typeof value.templateId !== "string")
    )
      return null;
    return {
      commandId: value.commandId,
      ...("campaignId" in value
        ? { campaignId: value.campaignId as string }
        : {}),
      ...("templateId" in value
        ? { templateId: value.templateId as string }
        : {}),
    };
  } catch {
    return pendingMemory.get(key) ?? null;
  }
}
function remember(key: string, pending: PendingLaunch | null) {
  if (pending) pendingMemory.set(key, pending);
  else pendingMemory.delete(key);
  try {
    if (pending) sessionStorage.setItem(key, JSON.stringify(pending));
    else sessionStorage.removeItem(key);
  } catch {
    /* Memory retains the request when browser storage is unavailable. */
  }
}

export function useCampaignLaunch(
  workspace: WorkspaceActions | null,
  campaign: Campaign | undefined,
  subject: string,
) {
  const token = workspace?.token ?? "";
  const enabled = Boolean(
    workspace?.ready && workspace.capabilities?.campaignLaunch && campaign,
  );
  const campaignId = campaign?.id ?? "";
  const templateId = campaign?.templateId;
  const key = JSON.stringify([token, subject, campaignId, enabled]);
  const [state, setState] = useState<LaunchState>(() => empty(key));
  const actions = useRef<{
    key: string;
    start: () => void;
    check: () => void;
    retry: () => void;
  } | null>(null);
  const refreshMetadata = useRef(workspace?.refreshMetadata);
  refreshMetadata.current = workspace?.refreshMetadata;
  useEffect(() => {
    if (!enabled) {
      actions.current = null;
      setState({ ...empty(key), busy: false });
      return;
    }
    let active = true;
    let denied = false;
    let busy = false;
    let discovered = false;
    let savedKey = "";
    let commandId: string | null = null;
    let originalRequest: CampaignLaunchRequest | null = null;
    let retryAvailable = false;
    let launch: CampaignLaunchResult | null = null;
    let error = "";
    let timer: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | undefined;
    const emit = () => {
      if (active)
        setState({
          key,
          launch,
          commandId,
          busy,
          discovered,
          denied,
          retryAvailable,
          error,
        });
    };
    const schedule = () => {
      clearTimeout(timer);
      if (
        active &&
        !denied &&
        document.visibilityState !== "hidden" &&
        (error || (commandId && (!launch || campaignLaunchActive(launch))))
      )
        timer = setTimeout(() => void check(), 2000);
    };
    const accept = (next: CampaignLaunchResult | null) => {
      const changed =
        launch?.status !== next?.status ||
        launch?.completed !== next?.completed;
      launch = next;
      commandId = next?.commandId ?? commandId;
      retryAvailable = false;
      if (next) {
        // Once any job is confirmed, a later 404 must never make it replayable.
        // In particular, UNKNOWN delivery results require reconciliation, not submission.
        originalRequest = null;
        remember(
          savedKey,
          campaignLaunchActive(next) ? { commandId: next.commandId } : null,
        );
      }
      discovered = true;
      error = "";
      if (next && changed) void refreshMetadata.current?.().catch(() => {});
    };
    const fail = (reason: unknown, submitting = false) => {
      retryAvailable = false;
      if (
        reason instanceof WorkspaceRequestError &&
        [401, 403].includes(reason.status)
      ) {
        denied = true;
        launch = null;
        commandId = null;
      } else if (
        submitting &&
        reason instanceof WorkspaceRequestError &&
        reason.status >= 400 &&
        reason.status < 500 &&
        reason.status !== 408
      ) {
        // A definite rejection permits a later explicit submission, never an automatic POST.
        remember(savedKey, null);
        originalRequest = null;
        commandId = null;
      }
      error =
        reason instanceof Error
          ? reason.message
          : "The campaign launch status could not be confirmed. Check this launch again.";
    };
    async function check() {
      if (
        !active ||
        denied ||
        busy ||
        !savedKey ||
        document.visibilityState === "hidden"
      )
        return;
      busy = true;
      retryAvailable = false;
      clearTimeout(timer);
      const request = new AbortController();
      controller = request;
      emit();
      try {
        const next = commandId
          ? await readCampaignLaunch(
              token,
              campaignId,
              commandId,
              request.signal,
            )
          : await readLatestCampaignLaunch(token, campaignId, request.signal);
        if (active && !request.signal.aborted) accept(next);
      } catch (reason) {
        if (active && !request.signal.aborted) {
          if (
            commandId &&
            reason instanceof WorkspaceRequestError &&
            reason.status === 404
          ) {
            try {
              const latest = await readLatestCampaignLaunch(
                token,
                campaignId,
                request.signal,
              );
              if (active && !request.signal.aborted) {
                if (latest) accept(latest);
                else {
                  discovered = true;
                  launch = null;
                  retryAvailable = originalRequest?.commandId === commandId;
                  error = retryAvailable
                    ? "No launch was found for this request or campaign. You can explicitly retry the original request with the same ID."
                    : "No saved launch was found. Keep this request ID for an owner to investigate before starting another launch.";
                }
              }
            } catch (lookupError) {
              if (active && !request.signal.aborted) fail(lookupError);
            }
          } else fail(reason);
        }
      } finally {
        busy = false;
        if (active) {
          emit();
          schedule();
        }
      }
    }
    async function start() {
      if (!active || denied || busy || !discovered) return;
      if (commandId || launch) {
        await check();
        return;
      }
      await submit(
        {
          commandId: makeId(),
          campaignId,
          ...(templateId ? { templateId } : {}),
        },
        false,
      );
    }
    async function submit(input: CampaignLaunchRequest, retrying: boolean) {
      commandId = input.commandId;
      originalRequest = input;
      remember(savedKey, input);
      busy = true;
      retryAvailable = false;
      clearTimeout(timer);
      error = "";
      const request = new AbortController();
      controller = request;
      emit();
      try {
        const next = await submitCampaignLaunch(token, input, request.signal);
        if (active && !request.signal.aborted) accept(next);
      } catch (reason) {
        if (active && !request.signal.aborted) fail(reason, !retrying);
      } finally {
        busy = false;
        if (active) {
          emit();
          schedule();
        }
      }
    }
    async function retry() {
      if (!active || denied || busy || !retryAvailable || !originalRequest)
        return;
      const input = originalRequest;
      // Recheck both read endpoints at the user's click; background checks never submit.
      await check();
      if (
        active &&
        !denied &&
        !busy &&
        retryAvailable &&
        originalRequest?.commandId === input.commandId
      )
        await submit(input, true);
    }
    const accessChanged = () => {
      denied = true;
      controller?.abort();
      clearTimeout(timer);
      launch = null;
      commandId = null;
      retryAvailable = false;
      error =
        "Your session or workspace access changed. Reconnect to check campaign launches.";
      busy = false;
      emit();
    };
    const visibilityChanged = () => {
      clearTimeout(timer);
      if (
        document.visibilityState !== "hidden" &&
        (!discovered ||
          error ||
          (commandId && (!launch || campaignLaunchActive(launch))))
      )
        void check();
    };
    actions.current = {
      key,
      start: () => void start(),
      check: () => void check(),
      retry: () => void retry(),
    };
    setState(empty(key));
    window.addEventListener(STAFF_ACCESS_EVENT, accessChanged);
    document.addEventListener("visibilitychange", visibilityChanged);
    void storageKey(token, subject, campaignId)
      .then((value) => {
        if (!active) return;
        savedKey = value;
        const saved = savedCommand(savedKey);
        commandId = saved?.commandId ?? null;
        originalRequest =
          saved?.campaignId === campaignId
            ? (saved as CampaignLaunchRequest)
            : null;
        void check();
      })
      .catch(() => {
        if (!active) return;
        denied = true;
        error =
          "Campaign launch tracking is unavailable in this browser. Use a secure connection and reload.";
        emit();
      });
    return () => {
      active = false;
      controller?.abort();
      clearTimeout(timer);
      window.removeEventListener(STAFF_ACCESS_EVENT, accessChanged);
      document.removeEventListener("visibilitychange", visibilityChanged);
      if (actions.current?.key === key) actions.current = null;
    };
  }, [campaignId, enabled, key, subject, templateId, token]);
  const visible = state.key === key ? state : empty(key);
  return {
    ...visible,
    enabled,
    start: () => {
      if (actions.current?.key === key) actions.current.start();
    },
    check: () => {
      if (actions.current?.key === key) actions.current.check();
    },
    retry: () => {
      if (actions.current?.key === key) actions.current.retry();
    },
  };
}
