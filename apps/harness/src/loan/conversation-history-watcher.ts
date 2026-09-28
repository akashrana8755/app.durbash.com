/** Poll only while a conversation is open and the browser tab is visible. */
export function watchConversationHistory(options: {
  refresh: () => Promise<void>;
  isVisible: () => boolean;
  subscribe: (refresh: () => void) => () => void;
  intervalMs?: number;
}): () => void {
  let stopped = false;
  let running = false;
  const refresh = async () => {
    if (stopped || running || !options.isVisible()) return;
    running = true;
    try {
      await options.refresh();
    } finally {
      running = false;
    }
  };
  const tick = () => {
    void refresh().catch(() => undefined);
  };
  const unsubscribe = options.subscribe(tick);
  const timer = setInterval(tick, options.intervalMs ?? 3000);
  tick();
  return () => {
    stopped = true;
    clearInterval(timer);
    unsubscribe();
  };
}
