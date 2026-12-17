export async function askJev(key: string, body: string, signal: AbortSignal, image = false): Promise<unknown> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(2000)]);
  deadline.throwIfAborted();
  const result = await fetch("https://api.typesafe.ai/v1/systemone", {
    method: "POST", redirect: "error", signal: deadline, body,
    headers: {
      "Content-Type": "application/json", Authorization: `Bearer ${key}`,
      ...(image ? { "TypeSafe-Danger-Zone-Images": "true" } : {}),
    },
  }).catch(() => undefined);
  if (!result) throw new Error("Jev unavailable or cancelled. Keep local control.");
  if (!result.ok) {
    await result.body?.cancel().catch(() => {});
    throw new Error(`Jev returned HTTP ${result.status}. No changes applied.`);
  }
  const raw: unknown = await result.json().catch(() => undefined);
  if (deadline.aborted) throw new Error("Jev request expired or cancelled");
  return raw;
}
