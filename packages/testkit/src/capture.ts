export class CaptureSink<T> {
  protected readonly captured: T[] = [];

  get values(): readonly T[] {
    return [...this.captured];
  }

  get count(): number {
    return this.captured.length;
  }

  get last(): T | undefined {
    return this.captured.at(-1);
  }

  capture(value: T): void {
    this.captured.push(value);
  }

  write(value: T): void {
    this.capture(value);
  }

  clear(): void {
    this.captured.length = 0;
  }

  drain(): T[] {
    return this.captured.splice(0);
  }
}

export class CaptureEventSink<TEvent = unknown> extends CaptureSink<TEvent> {
  emit(event: TEvent): void {
    this.capture(event);
  }

  async publish(event: TEvent): Promise<void> {
    this.capture(event);
  }
}

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface CapturedLog {
  level: LogLevel;
  message: string;
  context?: Readonly<Record<string, unknown>>;
}

export class CaptureLogSink extends CaptureSink<CapturedLog> {
  log(
    level: LogLevel,
    message: string,
    context?: Readonly<Record<string, unknown>>,
  ): void {
    this.capture(
      context === undefined ? { level, message } : { level, message, context },
    );
  }

  debug(message: string, context?: Readonly<Record<string, unknown>>): void {
    this.log("debug", message, context);
  }

  info(message: string, context?: Readonly<Record<string, unknown>>): void {
    this.log("info", message, context);
  }

  warn(message: string, context?: Readonly<Record<string, unknown>>): void {
    this.log("warn", message, context);
  }

  error(message: string, context?: Readonly<Record<string, unknown>>): void {
    this.log("error", message, context);
  }

  get entries(): readonly CapturedLog[] {
    return this.values;
  }
}

export interface CapturedTrace {
  name: string;
  data?: unknown;
}

export class CaptureTraceSink<
  TTrace = CapturedTrace,
> extends CaptureSink<TTrace> {
  record(trace: TTrace): void {
    this.capture(trace);
  }

  emit(trace: TTrace): void {
    this.capture(trace);
  }
}

export const CapturingEventSink = CaptureEventSink;
export const CapturingLogSink = CaptureLogSink;
export const CapturingTraceSink = CaptureTraceSink;
