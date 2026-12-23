import { isAddressLiteral, isPrivateHost } from './url.ts';

/**
 * Resolves a host name to all of its addresses, IPv4 and IPv6. The Node
 * implementation is `resolveHost` from `@formless63/provider-http/node`.
 */
export type ResolveHost = (
  hostname: string,
  options: { signal: AbortSignal }
) => Promise<readonly string[]>;

/** Settles with `work`, or rejects as soon as the signal aborts. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason as Error);
    if (signal.aborted) onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/**
 * Whether a host is public by `isPrivateHost` and every address it resolves to
 * is public too. A name without addresses, or an answer that is not an address,
 * is not public. Rejects when the resolver fails or the signal aborts.
 *
 * This is a check before connecting. Whatever connects resolves the name again,
 * so a DNS answer that changes in between (rebinding) is not stopped.
 */
export async function isPublicHost(
  hostname: string,
  options: { resolveHost: ResolveHost; signal?: AbortSignal }
): Promise<boolean> {
  if (isPrivateHost(hostname)) return false;
  if (isAddressLiteral(hostname)) return true;
  const signal = options.signal ?? new AbortController().signal;
  const addresses = await untilAborted(options.resolveHost(hostname, { signal }), signal);
  return (
    addresses.length > 0 &&
    addresses.every((address) => isAddressLiteral(address) && !isPrivateHost(address))
  );
}
