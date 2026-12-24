/** The part of Node's module that the brain uses (`nodejs_compat`); workers-types does not declare it. */
declare module "node:async_hooks" {
  export class AsyncLocalStorage<T> {
    run<R>(store: T, callback: () => R): R;
    getStore(): T | undefined;
  }
}
