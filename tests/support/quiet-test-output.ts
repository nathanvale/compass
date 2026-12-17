import * as bunTest from "bun:test";
import { afterAll, mock, onTestFinished } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { formatWithOptions } from "node:util";

const heldConsoleMethods = ["log", "info", "debug"] as const;
type HeldConsoleMethod = (typeof heldConsoleMethods)[number];
type HeldConsoleCall = {
  readonly method: HeldConsoleMethod;
  readonly text: string;
};
type AnyFunction = (...args: unknown[]) => unknown;

const heldTestApiKeys = new Set<PropertyKey>([
  "each",
  "only",
  "skip",
  "todo",
  "if",
  "skipIf",
  "todoIf",
  "serial",
  "concurrent",
]);

const testConsole: Console = globalThis.console;
const realConsole: Record<HeldConsoleMethod, AnyFunction> = {
  log: testConsole.log.bind(testConsole),
  info: testConsole.info.bind(testConsole),
  debug: testConsole.debug.bind(testConsole),
};

type HeldTest = {
  readonly name: string;
  readonly calls: HeldConsoleCall[];
  finished: boolean;
  replayed: boolean;
};
type HookScope = {
  readonly parent: HookScope | undefined;
  afterEachCount: number;
};
type ConcurrentEntry = {
  readonly held: HeldTest | undefined;
  readonly scope: HookScope;
  readonly claimedHooks: Set<number>;
  remainingHooks: number;
};
type AfterEachClaim = {
  readonly held: HeldTest | undefined;
  readonly concurrent: ConcurrentEntry | undefined;
};
type TestBodyKind = "test" | "each";

const testApiTargets = new WeakMap<object, object>();
const heldTests = new AsyncLocalStorage<HeldTest>();
const testsWithoutFinishHook = new Set<HeldTest>();
const hangingAfterEach = new Set<HeldTest>();
const rootScope: HookScope = { parent: undefined, afterEachCount: 0 };
const scopeStack: HookScope[] = [rootScope];
const hookState: {
  serialAwaitingAfterEach: HeldTest | undefined;
  readonly concurrentAwaitingAfterEach: ConcurrentEntry[];
  nextHookId: number;
} = {
  serialAwaitingAfterEach: undefined,
  concurrentAwaitingAfterEach: [],
  nextHookId: 0,
};
const bunDescribe = bunTest.describe;
const bunBeforeEach = bunTest.beforeEach;
const bunAfterEach = bunTest.afterEach;
const bunTestFunction = bunTest.test;

function currentScope(): HookScope {
  return scopeStack.at(-1) ?? rootScope;
}

function afterEachCountFor(scope: HookScope): number {
  let total = 0;
  for (let node: HookScope | undefined = scope; node; node = node.parent)
    total += node.afterEachCount;
  return total;
}

function isWithinScope(scope: HookScope, ancestor: HookScope): boolean {
  for (let node: HookScope | undefined = scope; node; node = node.parent)
    if (node === ancestor) return true;
  return false;
}

const consoleObjectDepth = 2;

function startsWithFormatString(args: readonly unknown[]): boolean {
  return (
    args.length > 1 && typeof args[0] === "string" && args[0].includes("%")
  );
}

function textAtLogTime(args: readonly unknown[]): string {
  const colors = Bun.enableANSIColors;
  if (startsWithFormatString(args))
    return formatWithOptions({ colors }, ...args);
  return args
    .map((arg) =>
      typeof arg === "string"
        ? arg
        : Bun.inspect(arg, { colors, depth: consoleObjectDepth }),
    )
    .join(" ");
}

function replay(calls: readonly HeldConsoleCall[]): void {
  for (const call of calls) realConsole[call.method](call.text);
}

function isThenable(value: unknown): boolean {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof Reflect.get(value, "then") === "function"
  );
}

function applyFunction(
  target: unknown,
  receiver: unknown,
  args: readonly unknown[],
): unknown {
  if (typeof target !== "function") return undefined;
  const result: unknown = Reflect.apply(target, receiver, args);
  return result;
}

function endsWithFunction(bodyLength: number, args: unknown[]): boolean {
  return (
    bodyLength > 0 &&
    bodyLength === args.length &&
    typeof args.at(-1) === "function"
  );
}

function finishOnTimeout(held: HeldTest, finish: () => void): boolean {
  try {
    onTestFinished(finish);
    return true;
  } catch (error) {
    void error;
    testsWithoutFinishHook.add(held);
    return false;
  }
}

function replayOnce(held: HeldTest | undefined): void {
  if (held === undefined || held.replayed) return;
  held.replayed = true;
  replay(held.calls);
}

function replayTestsThatNeverFinished(): void {
  for (const held of testsWithoutFinishHook) {
    if (held.finished || held.replayed || held.calls.length === 0) continue;
    held.replayed = true;
    realConsole.log(
      `Console output held from test "${held.name}", which never finished (it timed out or never settled):`,
    );
    replay(held.calls);
  }
  for (const held of hangingAfterEach) {
    if (held.replayed || held.calls.length === 0) continue;
    held.replayed = true;
    realConsole.log(
      `Console output held from test "${held.name}", whose afterEach hook never finished (it timed out or never settled):`,
    );
    replay(held.calls);
  }
  testsWithoutFinishHook.clear();
  hangingAfterEach.clear();
  hookState.concurrentAwaitingAfterEach.length = 0;
  hookState.serialAwaitingAfterEach = undefined;
}

function heldTestBody(
  body: unknown,
  kind: TestBodyKind,
  name: string,
  scope: HookScope,
): AnyFunction {
  const bodyLength = typeof body === "function" ? body.length : 0;
  function heldBody(this: unknown, ...args: unknown[]): unknown {
    const lastArgumentIsFunction = endsWithFunction(bodyLength, args);
    if (kind === "each" && lastArgumentIsFunction)
      return applyFunction(body, this, args);
    const held: HeldTest = {
      name,
      calls: [],
      finished: false,
      replayed: false,
    };
    let runsAlone = false;
    const finish = (passed: boolean) => {
      if (held.finished) return;
      held.finished = true;
      testsWithoutFinishHook.delete(held);
      if (runsAlone)
        hookState.serialAwaitingAfterEach = passed ? held : undefined;
      else {
        const remainingHooks = afterEachCountFor(scope);
        if (remainingHooks > 0)
          hookState.concurrentAwaitingAfterEach.push({
            held: passed ? held : undefined,
            scope,
            claimedHooks: new Set<number>(),
            remainingHooks,
          });
      }
      if (!passed) replayOnce(held);
    };
    runsAlone = finishOnTimeout(held, () => {
      finish(false);
      if (hookState.serialAwaitingAfterEach === held)
        hookState.serialAwaitingAfterEach = undefined;
    });
    if (runsAlone) {
      hookState.serialAwaitingAfterEach = undefined;
      hookState.concurrentAwaitingAfterEach.length = 0;
    }
    if (lastArgumentIsFunction) {
      const done = args.at(-1);
      args[args.length - 1] = (error?: unknown) => {
        finish(error === undefined || error === null);
        return applyFunction(done, undefined, [error]);
      };
      return heldTests.run(held, () => applyFunction(body, this, args));
    }
    let returned = false;
    let result: unknown;
    try {
      result = heldTests.run(held, () => applyFunction(body, this, args));
      returned = true;
    } finally {
      if (!returned) finish(false);
    }
    if (!isThenable(result)) {
      finish(true);
      return result;
    }
    return Promise.resolve(result).then(
      (value) => {
        finish(true);
        return value;
      },
      (error: unknown) => {
        finish(false);
        throw error;
      },
    );
  }
  Object.defineProperty(heldBody, "length", { value: bodyLength });
  return heldBody;
}

function claimAfterEachTarget(
  hookId: number,
  hookScope: HookScope,
): AfterEachClaim {
  if (hookState.serialAwaitingAfterEach !== undefined)
    return { held: hookState.serialAwaitingAfterEach, concurrent: undefined };
  const entry = hookState.concurrentAwaitingAfterEach.find(
    (candidate) =>
      !candidate.claimedHooks.has(hookId) &&
      isWithinScope(candidate.scope, hookScope),
  );
  if (entry !== undefined) entry.claimedHooks.add(hookId);
  return { held: entry?.held, concurrent: entry };
}

function dropConcurrentEntry(entry: ConcurrentEntry): void {
  const at = hookState.concurrentAwaitingAfterEach.indexOf(entry);
  if (at >= 0) hookState.concurrentAwaitingAfterEach.splice(at, 1);
}

function failAfterEachTarget({ held, concurrent }: AfterEachClaim): void {
  if (concurrent !== undefined) dropConcurrentEntry(concurrent);
  if (held === undefined) return;
  hangingAfterEach.delete(held);
  if (hookState.serialAwaitingAfterEach === held)
    hookState.serialAwaitingAfterEach = undefined;
  replayOnce(held);
}

function settleAfterEachTarget({ held, concurrent }: AfterEachClaim): void {
  if (held !== undefined) hangingAfterEach.delete(held);
  if (concurrent === undefined) return;
  concurrent.remainingHooks -= 1;
  if (concurrent.remainingHooks <= 0) dropConcurrentEntry(concurrent);
}

function heldCallbackHook(
  hook: AnyFunction,
  hookId: number,
  hookScope: HookScope,
): AnyFunction {
  return function heldCallback(this: unknown, done: unknown): unknown {
    const claim = claimAfterEachTarget(hookId, hookScope);
    if (claim.held !== undefined) hangingAfterEach.add(claim.held);
    let returned = false;
    try {
      const result = hook.call(this, (error?: unknown) => {
        if (error !== undefined && error !== null) failAfterEachTarget(claim);
        else settleAfterEachTarget(claim);
        return applyFunction(done, undefined, [error]);
      });
      returned = true;
      return result;
    } finally {
      if (!returned) failAfterEachTarget(claim);
    }
  };
}

function heldAfterEachHook(
  hook: AnyFunction,
  hookId: number,
  hookScope: HookScope,
): AnyFunction {
  if (hook.length > 0) return heldCallbackHook(hook, hookId, hookScope);
  return function heldHook(this: unknown): unknown {
    const claim = claimAfterEachTarget(hookId, hookScope);
    if (claim.held !== undefined) hangingAfterEach.add(claim.held);
    let returned = false;
    let result: unknown;
    try {
      result = hook.call(this);
      returned = true;
    } finally {
      if (!returned) failAfterEachTarget(claim);
    }
    if (!isThenable(result)) {
      settleAfterEachTarget(claim);
      return result;
    }
    return Promise.resolve(result).then(
      (value) => {
        settleAfterEachTarget(claim);
        return value;
      },
      (error: unknown) => {
        failAfterEachTarget(claim);
        throw error;
      },
    );
  };
}

function heldBeforeEachHook(hook: AnyFunction): AnyFunction {
  const clearPrior = () => {
    hookState.serialAwaitingAfterEach = undefined;
  };
  if (hook.length > 0)
    return function heldBeforeCallback(this: unknown, done: unknown): unknown {
      clearPrior();
      return hook.call(this, done);
    };
  return function heldBefore(this: unknown): unknown {
    clearPrior();
    return hook.call(this);
  };
}

function beforeEachClearingPrior(
  hook: AnyFunction,
  options?: Parameters<typeof bunBeforeEach>[1],
): void {
  bunBeforeEach(heldBeforeEachHook(hook), options);
}

function afterEachThatReplaysOnFailure(
  hook: AnyFunction,
  options?: Parameters<typeof bunAfterEach>[1],
): void {
  const hookScope = currentScope();
  hookScope.afterEachCount += 1;
  hookState.nextHookId += 1;
  bunAfterEach(
    heldAfterEachHook(hook, hookState.nextHookId, hookScope),
    options,
  );
}

function scopedDescribeBody(body: unknown, scope: HookScope): AnyFunction {
  return function scopedSuite(this: unknown, ...args: unknown[]): unknown {
    scopeStack.push(scope);
    try {
      return applyFunction(body, this, args);
    } finally {
      scopeStack.pop();
    }
  };
}

function scopedDescribeApi<Api extends object>(api: Api): Api {
  const wrapped = new Proxy(api, {
    apply(target, thisArgument, args: unknown[]) {
      const parent = currentScope();
      const result = applyFunction(
        target,
        unwrappedReceiver(thisArgument),
        args.map((arg) =>
          typeof arg === "function"
            ? scopedDescribeBody(arg, { parent, afterEachCount: 0 })
            : arg,
        ),
      );
      return typeof result === "function" ? scopedDescribeApi(result) : result;
    },
    get(target, key) {
      const value: unknown = Reflect.get(target, key);
      if (!heldTestApiKeys.has(key) || typeof value !== "function")
        return value;
      return scopedDescribeApi(value);
    },
  });
  testApiTargets.set(wrapped, api);
  return wrapped;
}

function unwrappedReceiver(receiver: unknown): unknown {
  return typeof receiver === "function"
    ? (testApiTargets.get(receiver) ?? receiver)
    : receiver;
}

function heldTestApi<Api extends object>(api: Api, kind: TestBodyKind): Api {
  const held = new Proxy(api, {
    apply(target, thisArgument, args: unknown[]) {
      const name = typeof args[0] === "string" ? args[0] : "unnamed test";
      const scope = currentScope();
      const result = applyFunction(
        target,
        unwrappedReceiver(thisArgument),
        args.map((arg) =>
          typeof arg === "function"
            ? heldTestBody(arg, kind, name, scope)
            : arg,
        ),
      );
      return typeof result === "function" ? heldTestApi(result, kind) : result;
    },
    get(target, key) {
      const value: unknown = Reflect.get(target, key);
      if (!heldTestApiKeys.has(key) || typeof value !== "function")
        return value;
      return heldTestApi(value, key === "each" ? "each" : kind);
    },
  });
  testApiTargets.set(held, api);
  return held;
}

export function holdTestOutput(): void {
  for (const method of heldConsoleMethods)
    testConsole[method] = (...args: unknown[]) => {
      const held = heldTests.getStore();
      if (held === undefined || held.finished) realConsole[method](...args);
      else held.calls.push({ method, text: textAtLogTime(args) });
    };
  afterAll(replayTestsThatNeverFinished);
  const test = heldTestApi(bunTestFunction, "test");
  const describe = scopedDescribeApi(bunDescribe);
  void mock.module("bun:test", () => ({
    ...bunTest,
    test,
    it: test,
    describe,
    beforeEach: beforeEachClearingPrior,
    afterEach: afterEachThatReplaysOnFailure,
  }));
}
