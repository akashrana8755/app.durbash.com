import { afterEach, describe, expect, it, vi } from "vitest";
import { watchConversationHistory } from "./conversation-history-watcher";

afterEach(() => vi.useRealTimers());

describe("visible conversation updates", () => {
  it("refreshes on open, at three seconds and focus, while stopping when hidden or closed", async () => {
    vi.useFakeTimers();
    let visible = true;
    let onFocus: () => void = () => undefined;
    const unsubscribe = vi.fn();
    const refresh = vi.fn(async () => undefined);
    const stop = watchConversationHistory({
      refresh,
      isVisible: () => visible,
      subscribe: (callback) => {
        onFocus = callback;
        return unsubscribe;
      },
    });
    await vi.advanceTimersByTimeAsync(3000);
    expect(refresh).toHaveBeenCalledTimes(2);
    visible = false;
    onFocus();
    await vi.advanceTimersByTimeAsync(9000);
    expect(refresh).toHaveBeenCalledTimes(2);
    visible = true;
    onFocus();
    await Promise.resolve();
    expect(refresh).toHaveBeenCalledTimes(3);
    stop();
    onFocus();
    await vi.advanceTimersByTimeAsync(9000);
    expect(refresh).toHaveBeenCalledTimes(3);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("does not stack refreshes while a page is pending and immediately syncs on reopening", async () => {
    vi.useFakeTimers();
    let complete: () => void = () => undefined;
    const refresh = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          complete = resolve;
        }),
    );
    const options = {
      refresh,
      isVisible: () => true,
      subscribe: () => () => undefined,
    };
    const stop = watchConversationHistory(options);
    await vi.advanceTimersByTimeAsync(12000);
    expect(refresh).toHaveBeenCalledTimes(1);
    complete();
    await vi.advanceTimersByTimeAsync(3000);
    expect(refresh).toHaveBeenCalledTimes(2);
    stop();
    complete();
    const closeAgain = watchConversationHistory(options);
    expect(refresh).toHaveBeenCalledTimes(3);
    closeAgain();
    complete();
  });
});
