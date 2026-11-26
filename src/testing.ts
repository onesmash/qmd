// bun:test 的替代层：只用 node:test + node:assert 实现本仓库测试用到的那一部分。
//
// 为什么不是每个测试文件各改一遍：9 个测试文件里 563 处 toBe、136 处 toContain，
// 逐处翻译既慢又容易翻错。这里做一层薄适配，测试文件只换 import 一行。
// Node 的 before/after 就是 bun 的 beforeAll/afterAll（suite 级，跑一次）
export {
  describe,
  it,
  test,
  before,
  before as beforeAll,
  after,
  after as afterAll,
  beforeEach,
  afterEach,
} from "node:test";
import assert from "node:assert";

type AnyFn = (...args: any[]) => any;

function show(value: any): string {
  if (typeof value === "string") return JSON.stringify(value);
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function fail(message: string): never {
  throw new assert.AssertionError({ message });
}

function errorMatches(err: unknown, matcher?: string | RegExp | (new (...args: any[]) => any)): boolean {
  if (matcher === undefined) return true;
  const message = err instanceof Error ? err.message : String(err);
  if (typeof matcher === "string") return message.includes(matcher);
  if (matcher instanceof RegExp) return matcher.test(message);
  return err instanceof matcher;
}

class Matchers {
  #actual: any;
  #negate: boolean;

  constructor(actual: any, negate = false) {
    this.#actual = actual;
    this.#negate = negate;
  }

  #check(ok: boolean, message: string): void {
    if (this.#negate ? ok : !ok) fail(this.#negate ? `not: ${message}` : message);
  }

  get not(): Matchers {
    return new Matchers(this.#actual, !this.#negate);
  }

  toBe(expected: any): void {
    this.#check(Object.is(this.#actual, expected), `expected ${show(this.#actual)} to be ${show(expected)}`);
  }

  toEqual(expected: any): void {
    let ok = true;
    try {
      assert.deepStrictEqual(this.#actual, expected);
    } catch {
      ok = false;
    }
    this.#check(ok, `expected ${show(this.#actual)} to equal ${show(expected)}`);
  }

  toStrictEqual(expected: any): void {
    this.toEqual(expected);
  }

  toContain(expected: any): void {
    let ok = false;
    if (typeof this.#actual === "string") ok = this.#actual.includes(expected);
    else if (Array.isArray(this.#actual)) {
      ok = this.#actual.some((item) => {
        try {
          assert.deepStrictEqual(item, expected);
          return true;
        } catch {
          return Object.is(item, expected);
        }
      });
    }
    this.#check(ok, `expected ${show(this.#actual)} to contain ${show(expected)}`);
  }

  toHaveLength(expected: number): void {
    this.#check(this.#actual?.length === expected, `expected length ${this.#actual?.length} to be ${expected}`);
  }

  toMatch(pattern: string | RegExp): void {
    const ok = typeof pattern === "string" ? String(this.#actual).includes(pattern) : pattern.test(String(this.#actual));
    this.#check(ok, `expected ${show(this.#actual)} to match ${show(pattern)}`);
  }

  toThrow(matcher?: string | RegExp | (new (...args: any[]) => any)): void {
    let threw = false;
    let caught: unknown;
    try {
      this.#actual();
    } catch (err) {
      threw = true;
      caught = err;
    }
    this.#check(threw && errorMatches(caught, matcher), `expected function to throw${matcher ? ` ${show(matcher)}` : ""}`);
  }

  toBeGreaterThan(expected: number): void {
    this.#check(this.#actual > expected, `expected ${show(this.#actual)} > ${expected}`);
  }

  toBeGreaterThanOrEqual(expected: number): void {
    this.#check(this.#actual >= expected, `expected ${show(this.#actual)} >= ${expected}`);
  }

  toBeLessThan(expected: number): void {
    this.#check(this.#actual < expected, `expected ${show(this.#actual)} < ${expected}`);
  }

  toBeLessThanOrEqual(expected: number): void {
    this.#check(this.#actual <= expected, `expected ${show(this.#actual)} <= ${expected}`);
  }

  toBeNull(): void {
    this.#check(this.#actual === null, `expected ${show(this.#actual)} to be null`);
  }

  toBeUndefined(): void {
    this.#check(this.#actual === undefined, `expected ${show(this.#actual)} to be undefined`);
  }

  toBeDefined(): void {
    this.#check(this.#actual !== undefined, "expected value to be defined");
  }

  toBeTruthy(): void {
    this.#check(Boolean(this.#actual), `expected ${show(this.#actual)} to be truthy`);
  }

  toBeFalsy(): void {
    this.#check(!this.#actual, `expected ${show(this.#actual)} to be falsy`);
  }

  toBeInstanceOf(ctor: new (...args: any[]) => any): void {
    this.#check(this.#actual instanceof ctor, `expected ${show(this.#actual)} to be instance of ${ctor?.name}`);
  }

  toHaveProperty(path: string, ...rest: any[]): void {
    const parts = path.split(".");
    let value = this.#actual;
    let exists = true;
    for (const part of parts) {
      if (value == null || !(part in value)) {
        exists = false;
        break;
      }
      value = value[part];
    }
    if (exists && rest.length > 0) {
      let ok = true;
      try {
        assert.deepStrictEqual(value, rest[0]);
      } catch {
        ok = false;
      }
      this.#check(ok, `expected property ${path} to equal ${show(rest[0])}, got ${show(value)}`);
      return;
    }
    this.#check(exists, `expected object to have property ${path}`);
  }

  get rejects(): PromiseMatchers {
    return new PromiseMatchers(this.#actual, "rejects", this.#negate);
  }

  get resolves(): PromiseMatchers {
    return new PromiseMatchers(this.#actual, "resolves", this.#negate);
  }
}

class PromiseMatchers {
  #promise: Promise<any>;
  #mode: "rejects" | "resolves";
  #negate: boolean;

  constructor(promise: Promise<any>, mode: "rejects" | "resolves", negate: boolean) {
    this.#promise = promise;
    this.#mode = mode;
    this.#negate = negate;
  }

  async #settle(): Promise<{ ok: boolean; value?: any; error?: unknown }> {
    try {
      return { ok: true, value: await this.#promise };
    } catch (error) {
      return { ok: false, error };
    }
  }

  #expectMode(settled: { ok: boolean }): void {
    const wantReject = this.#mode === "rejects";
    const matched = wantReject ? !settled.ok : settled.ok;
    if (this.#negate ? matched : !matched) {
      fail(`expected promise to ${wantReject ? "reject" : "resolve"}`);
    }
  }

  async toThrow(matcher?: string | RegExp | (new (...args: any[]) => any)): Promise<void> {
    const settled = await this.#settle();
    this.#expectMode(settled);
    if (!errorMatches(settled.error, matcher)) fail(`promise rejected with wrong error: ${show(settled.error)}`);
  }

  async toBeUndefined(): Promise<void> {
    const settled = await this.#settle();
    this.#expectMode(settled);
    if (settled.value !== undefined) fail(`expected resolved value to be undefined, got ${show(settled.value)}`);
  }

  async toBe(expected: any): Promise<void> {
    const settled = await this.#settle();
    this.#expectMode(settled);
    if (!Object.is(settled.value, expected)) fail(`expected resolved value ${show(settled.value)} to be ${show(expected)}`);
  }
}

export function expect(actual: any): Matchers {
  return new Matchers(actual);
}

export function mock(fn: AnyFn = () => undefined): AnyFn {
  const calls: any[][] = [];
  const wrapped = ((...args: any[]) => {
    calls.push(args);
    return fn(...args);
  }) as AnyFn;
  (wrapped as any).mock = { calls };
  (wrapped as any).mockImplementation = (next: AnyFn) => mock(next);
  return wrapped;
}

export function spyOn(target: any, key: string): AnyFn {
  const original = target[key];
  const spy = mock(original.bind(target));
  target[key] = spy;
  (spy as any).mockRestore = () => {
    target[key] = original;
  };
  return spy;
}
