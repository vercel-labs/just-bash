import { _promiseThen } from "../security/trusted-globals.js";

/**
 * `Promise.all` for work that can still be running when the command that
 * started it ends.
 *
 * `Promise.all` fails on the first rejection and leaves the rest running. One
 * that rejects after the command's execution has been deactivated has its
 * handler blocked by the patched `Promise.prototype.then`, which re-raises the
 * error on a promise nothing holds: an unhandled rejection, which ends a Node
 * process that has no handler. The intrinsic `then` keeps handling them.
 */
export function settleBatch<T>(work: readonly Promise<T>[]): Promise<T[]> {
  return new Promise<T[]>((resolve, reject) => {
    const values = new Array<T>(work.length);
    let remaining = work.length;
    if (remaining === 0) resolve(values);
    work.forEach((promise, index) => {
      _promiseThen.call(
        promise,
        (value) => {
          values[index] = value as T;
          remaining--;
          if (remaining === 0) resolve(values);
        },
        reject,
      );
    });
  });
}
