import { useEffect, useState } from "react";
import {
  advisorQueueAfterFailure,
  loadAdvisorQueue,
  watchAdvisorQueue,
  type AdvisorQueue,
  type AdvisorQueueOptions,
} from "./advisor-queue";

export function useAdvisorQueue(token: string, options: AdvisorQueueOptions) {
  const { offset, sort, sentiment } = options;
  const queryKey = JSON.stringify([token, offset, sort, sentiment]);
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<{
    queryKey: string;
    queue: AdvisorQueue | null;
    error: string;
    loading: boolean;
  }>({ queryKey, queue: null, error: "", loading: true });
  useEffect(() => {
    const controller = new AbortController();
    const stop = watchAdvisorQueue({
      load: (signal) =>
        loadAdvisorQueue(token, { offset, sort, sentiment }, signal),
      signal: controller.signal,
      isVisible: () => document.visibilityState !== "hidden",
      onData: (queue) =>
        setState({ queryKey, queue, error: "", loading: false }),
      onError: (error) =>
        setState((current) => ({
          queryKey,
          queue: advisorQueueAfterFailure(
            current.queryKey === queryKey ? current.queue : null,
            error,
          ),
          loading: false,
          error:
            error instanceof Error
              ? error.message
              : "Unable to load the advisor queue.",
        })),
    });
    return () => {
      controller.abort();
      stop();
    };
  }, [offset, queryKey, revision, sentiment, sort, token]);
  // Filters can change before the replacement request completes. Hide the old
  // result synchronously while keeping the controls (and keyboard focus) mounted.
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
