import { useEffect, useState } from "react";
import {
  loadHumanReplyQueue,
  queueAfterFailure,
  watchHumanReplyQueue,
  type HumanReplyQueue,
} from "./human-reply-queue";

export function useHumanReplyQueue(token: string, offset: number) {
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<{
    queue: HumanReplyQueue | null;
    error: string;
    loading: boolean;
  }>({ queue: null, error: "", loading: true });
  useEffect(() => {
    const controller = new AbortController();
    const stop = watchHumanReplyQueue({
      load: (signal) => loadHumanReplyQueue(token, offset, signal),
      signal: controller.signal,
      isVisible: () => document.visibilityState !== "hidden",
      onData: (queue) => setState({ queue, error: "", loading: false }),
      onError: (error) =>
        setState((current) => ({
          ...current,
          queue: queueAfterFailure(current.queue, error),
          loading: false,
          error:
            error instanceof Error
              ? error.message
              : "Unable to load the human reply queue.",
        })),
    });
    return () => {
      controller.abort();
      stop();
    };
  }, [offset, revision, token]);
  return {
    ...state,
    refresh: () => {
      setState((current) => ({ ...current, loading: true }));
      setRevision((current) => current + 1);
    },
  };
}
