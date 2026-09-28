import { useEffect, useState } from "react";
import {
  loadHumanReplyQueue,
  queueAfterFailure,
  watchHumanReplyQueue,
  type HumanReplyQueue,
} from "./human-reply-queue";

export function useHumanReplyQueue(token: string, offset: number) {
  const queryKey = JSON.stringify([token, offset]);
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<{
    queryKey: string;
    queue: HumanReplyQueue | null;
    error: string;
    loading: boolean;
  }>({ queryKey, queue: null, error: "", loading: true });
  useEffect(() => {
    const controller = new AbortController();
    const stop = watchHumanReplyQueue({
      load: (signal) => loadHumanReplyQueue(token, offset, signal),
      signal: controller.signal,
      isVisible: () => document.visibilityState !== "hidden",
      onData: (queue) =>
        setState({ queryKey, queue, error: "", loading: false }),
      onError: (error) =>
        setState((current) => ({
          queryKey,
          queue: queueAfterFailure(
            current.queryKey === queryKey ? current.queue : null,
            error,
          ),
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
  }, [offset, queryKey, revision, token]);
  // A new page or token must never display the previous query's customer rows.
  const visible =
    state.queryKey === queryKey
      ? { queue: state.queue, error: state.error, loading: state.loading }
      : { queue: null, error: "", loading: true };
  return {
    ...visible,
    refresh: () => {
      setState((current) =>
        current.queryKey === queryKey
          ? { ...current, loading: true }
          : { queryKey, queue: null, error: "", loading: true },
      );
      setRevision((current) => current + 1);
    },
  };
}
