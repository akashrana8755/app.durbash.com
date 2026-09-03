import { isDeepStrictEqual } from "node:util";

export type Awaitable<T> = T | Promise<T>;
export type ScriptExpectation<TRequest> =
  | Partial<TRequest>
  | ((request: TRequest, callIndex: number) => boolean | void);

interface ScriptStepBase<TRequest> {
  label?: string;
  expect?: ScriptExpectation<TRequest>;
}

export interface ScriptResponseStep<
  TRequest,
  TResponse,
> extends ScriptStepBase<TRequest> {
  response:
    | TResponse
    | ((request: TRequest, callIndex: number) => Awaitable<TResponse>);
}

export interface ScriptErrorStep<TRequest> extends ScriptStepBase<TRequest> {
  error:
    | Error
    | string
    | number
    | boolean
    | null
    | Readonly<Record<string, unknown>>
    | ((request: TRequest, callIndex: number) => unknown);
}

export interface ScriptHandlerStep<
  TRequest,
  TResponse,
> extends ScriptStepBase<TRequest> {
  handle: (request: TRequest, callIndex: number) => Awaitable<TResponse>;
}

export type ScriptStep<TRequest, TResponse> =
  | ScriptResponseStep<TRequest, TResponse>
  | ScriptErrorStep<TRequest>
  | ScriptHandlerStep<TRequest, TResponse>;

export class ScriptExhaustedError extends Error {
  constructor(providerName: string, callIndex: number) {
    super(`${providerName} script exhausted at call ${callIndex}`);
    this.name = "ScriptExhaustedError";
  }
}

export class ScriptMismatchError extends Error {
  constructor(providerName: string, callIndex: number, label?: string) {
    super(
      `${providerName} request did not match scripted expectation at call ${callIndex}${label ? ` (${label})` : ""}`,
    );
    this.name = "ScriptMismatchError";
  }
}

export class UnconsumedScriptError extends Error {
  constructor(providerName: string, remaining: number) {
    super(
      `${providerName} has ${remaining} unconsumed scripted step${remaining === 1 ? "" : "s"}`,
    );
    this.name = "UnconsumedScriptError";
  }
}

function partialMatch(actual: unknown, expected: unknown): boolean {
  if (isDeepStrictEqual(actual, expected)) return true;
  if (
    expected === null ||
    typeof expected !== "object" ||
    actual === null ||
    typeof actual !== "object"
  )
    return false;
  if (Array.isArray(expected)) {
    return (
      Array.isArray(actual) &&
      expected.length === actual.length &&
      expected.every((value, index) => partialMatch(actual[index], value))
    );
  }
  return Object.entries(expected).every(([key, value]) =>
    partialMatch((actual as Record<string, unknown>)[key], value),
  );
}

function expectationMatches<TRequest>(
  expectation: ScriptExpectation<TRequest>,
  request: TRequest,
  callIndex: number,
): boolean {
  if (typeof expectation === "function") {
    return expectation(request, callIndex) !== false;
  }
  return partialMatch(request, expectation);
}

export class ScriptedProvider<TRequest, TResponse> {
  readonly name: string;
  readonly requests: TRequest[] = [];
  #steps: ScriptStep<TRequest, TResponse>[];

  constructor(
    steps: readonly ScriptStep<TRequest, TResponse>[],
    name = "scripted provider",
  ) {
    this.#steps = [...steps];
    this.name = name;
  }

  get calls(): readonly TRequest[] {
    return [...this.requests];
  }

  get remaining(): number {
    return this.#steps.length;
  }

  async invoke(request: TRequest): Promise<TResponse> {
    const callIndex = this.requests.length;
    this.requests.push(request);
    const step = this.#steps.shift();
    if (step === undefined)
      throw new ScriptExhaustedError(this.name, callIndex);
    if (
      step.expect !== undefined &&
      !expectationMatches(step.expect, request, callIndex)
    ) {
      throw new ScriptMismatchError(this.name, callIndex, step.label);
    }
    if ("error" in step) {
      throw typeof step.error === "function"
        ? step.error(request, callIndex)
        : step.error;
    }
    if ("handle" in step) return step.handle(request, callIndex);
    return typeof step.response === "function"
      ? (
          step.response as (
            request: TRequest,
            callIndex: number,
          ) => Awaitable<TResponse>
        )(request, callIndex)
      : step.response;
  }

  assertExhausted(): void {
    if (this.remaining !== 0)
      throw new UnconsumedScriptError(this.name, this.remaining);
  }
}

export class ScriptedLlmProvider<
  TRequest = unknown,
  TResponse = unknown,
> extends ScriptedProvider<TRequest, TResponse> {
  constructor(steps: readonly ScriptStep<TRequest, TResponse>[]) {
    super(steps, "scripted LLM provider");
  }

  complete(request: TRequest): Promise<TResponse> {
    return this.invoke(request);
  }

  generate(request: TRequest): Promise<TResponse> {
    return this.invoke(request);
  }
}

export interface ScriptedToolCall<TInput = unknown> {
  name: string;
  input?: TInput;
}

export interface CapturedToolCall<TInput = unknown> {
  name: string;
  input: TInput | undefined;
}

export type ToolScript<TInput = unknown, TResponse = unknown> = Readonly<
  Record<string, readonly ScriptStep<TInput, TResponse>[]>
>;

export class ScriptedToolProvider<TInput = unknown, TResponse = unknown> {
  readonly calls: CapturedToolCall<TInput>[] = [];
  readonly #providers = new Map<string, ScriptedProvider<TInput, TResponse>>();

  constructor(script: ToolScript<TInput, TResponse>) {
    for (const [name, steps] of Object.entries(script)) {
      this.#providers.set(
        name,
        new ScriptedProvider(steps, `scripted tool provider (${name})`),
      );
    }
  }

  execute(call: ScriptedToolCall<TInput>): Promise<TResponse>;
  execute(name: string, input?: TInput): Promise<TResponse>;
  execute(
    callOrName: ScriptedToolCall<TInput> | string,
    input?: TInput,
  ): Promise<TResponse> {
    const name = typeof callOrName === "string" ? callOrName : callOrName.name;
    const request = typeof callOrName === "string" ? input : callOrName.input;
    const provider = this.#providers.get(name);
    this.calls.push({ name, input: request });
    if (provider === undefined)
      throw new ScriptExhaustedError(`scripted tool provider (${name})`, 0);
    return provider.invoke(request as TInput);
  }

  remaining(name?: string): number {
    if (name !== undefined) return this.#providers.get(name)?.remaining ?? 0;
    return [...this.#providers.values()].reduce(
      (total, provider) => total + provider.remaining,
      0,
    );
  }

  assertExhausted(): void {
    for (const provider of this.#providers.values()) provider.assertExhausted();
  }
}
