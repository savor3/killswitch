// x402 on the wire, chain-neutral (no viem, so the Solana packages can use it): reading what a 402 asks for, in
// either version, and the seller's settlement receipt. protocol.ts builds the Base (EIP-3009) payment on top of it;
// solana-x402.ts the Solana one.
//   v1: the 402 body is JSON { x402Version: 1, accepts: [{ maxAmountRequired, resource, network, … }] };
//       the buyer answers with an X-PAYMENT header, the seller with X-PAYMENT-RESPONSE.
//   v2: the 402 carries a base64 PAYMENT-REQUIRED header { x402Version: 2, resource: { url, … }, accepts: [{ amount,
//       network (CAIP-2), … }] }; the buyer answers with PAYMENT-SIGNATURE, repeating the offer it took ("accepted")
//       and the resource; the seller with PAYMENT-RESPONSE. (As the reference implementation, @x402/core 2.x, does.)

/** base64 of UTF-8 text (resource descriptions may hold any character; btoa takes Latin-1 only). */
export const b64encode = (s: string) => btoa(Array.from(new TextEncoder().encode(s), (b) => String.fromCharCode(b)).join(""));
export const b64decode = (s: string) => new TextDecoder().decode(Uint8Array.from(atob(s), (c) => c.charCodeAt(0)));

/** One way a site will take payment, in either version's terms. */
export type X402OfferOf<A extends string = string> = {
  version: 1 | 2;
  scheme: string;
  network: string;
  asset: A;
  amount: string;
  payTo: A;
  maxTimeoutSeconds?: number;
  /** the paid URL, as the site names it */
  resource: string;
  description?: string;
  extra?: Record<string, unknown>;
  /** the offer exactly as the site sent it (v2 sends it back as "accepted") */
  raw: Record<string, unknown>;
};
export type X402AskOf<A extends string = string> = { version: 1 | 2; offers: X402OfferOf<A>[]; resource?: Record<string, unknown>; extensions?: Record<string, unknown>; error?: string };

/** What a 402 response asks for, whichever version the site speaks; null if it isn't an x402 answer. */
export async function readX402Ask<A extends string = string>(res: Response): Promise<X402AskOf<A> | null> {
  const header = res.headers.get("payment-required");
  if (header) {
    const pr = JSON.parse(b64decode(header)) as { x402Version?: number; error?: string; resource?: { url?: string; description?: string }; accepts?: any[]; extensions?: Record<string, unknown> };
    return {
      version: 2,
      resource: pr.resource as Record<string, unknown> | undefined,
      extensions: pr.extensions,
      error: pr.error,
      offers: (pr.accepts ?? []).map((r) => ({
        version: 2 as const, scheme: r.scheme, network: r.network, asset: r.asset, amount: String(r.amount), payTo: r.payTo,
        maxTimeoutSeconds: r.maxTimeoutSeconds, resource: pr.resource?.url ?? "", description: pr.resource?.description, extra: r.extra, raw: r,
      })),
    };
  }
  const body = (await res.json().catch(() => null)) as { x402Version?: number; error?: string; accepts?: any[] } | null;
  if (!body || !Array.isArray(body.accepts)) return null;
  return {
    version: 1,
    error: body.error,
    offers: body.accepts.map((r) => ({
      version: 1 as const, scheme: r.scheme, network: r.network, asset: r.asset, amount: String(r.maxAmountRequired), payTo: r.payTo,
      maxTimeoutSeconds: r.maxTimeoutSeconds, resource: r.resource ?? "", description: r.description, extra: r.extra, raw: r,
    })),
  };
}

/** The header that pays for an offer, in the version the site asked in, with the scheme's payload. */
export function x402Headers(ask: X402AskOf<any>, offer: X402OfferOf<any>, payload: unknown): Record<string, string> {
  if (offer.version === 2) {
    const body = { x402Version: 2, payload, extensions: ask.extensions, resource: ask.resource, accepted: offer.raw };
    return { "PAYMENT-SIGNATURE": b64encode(JSON.stringify(body)) };
  }
  return { "X-PAYMENT": b64encode(JSON.stringify({ x402Version: 1, scheme: offer.scheme, network: offer.network, payload })) };
}

/** The seller's settlement receipt, from either version's header. */
export function readX402Receipt(res: Response): { success: boolean; transaction?: string; network?: string; payer?: string } | undefined {
  const h = res.headers.get("payment-response") ?? res.headers.get("x-payment-response");
  if (!h) return undefined;
  try {
    return JSON.parse(b64decode(h));
  } catch {
    return undefined;
  }
}
