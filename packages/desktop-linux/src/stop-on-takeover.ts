import { HumanControlActiveError, checkHumanLeaseBusy, type EnvLike, type HumanLease } from "@pickforge/lab-core";

const WAIT_POLL_MS = 100;
const DRAG_POLL_MS = 32;

/**
 * A takeover publishes its lease before it drains permits. An operation that sees
 * the lease stops its commands, so its permit drains well before the timeout.
 */
export async function stopOnTakeover<T>(
  sessionId: string,
  env: EnvLike,
  action: (signal: AbortSignal) => Promise<T>,
  operation: "wait" | "drag" | "type",
): Promise<T> {
  const controller = new AbortController();
  let lease: HumanLease | undefined;
  let checking = false;
  const timer = setInterval(() => {
    if (checking || controller.signal.aborted) return;
    checking = true;
    // A failed read leaves the drain timeout as the bound.
    void checkHumanLeaseBusy(sessionId, env).then((found) => {
      if (found === undefined) return;
      lease = found;
      controller.abort();
    }, () => {}).finally(() => { checking = false; });
  }, operation === "wait" ? WAIT_POLL_MS : DRAG_POLL_MS);
  try {
    return await action(controller.signal);
  } catch (error) {
    // Input evidence treats HumanControlActiveError as a pre-dispatch
    // refusal. A cancelled drag may already have moved the pointer.
    if (lease !== undefined && operation === "wait") throw new HumanControlActiveError(lease);
    throw error;
  } finally {
    clearInterval(timer);
  }
}
