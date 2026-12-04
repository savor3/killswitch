// Killswitch's x402 messages checked against the reference implementation (@x402/core, installed with AgentKit):
// a v2 402 made by @x402/core is read by readX402Ask, and the payment headers we answer with (v1 and v2) are decoded
// by @x402/core and pass its schemas. No network: format only.
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from "@x402/core/http";
import { PaymentPayloadV1Schema, PaymentPayloadV2Schema, PaymentRequiredV2Schema } from "@x402/core/schemas";
import { readX402Ask, readX402Receipt, x402PaymentHeaders } from "../../../shared/protocol.js";

const results: boolean[] = [];
const check = (t: string, ok: boolean, got: string) => {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"}  ${t.padEnd(30)} ${got}`);
};

const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const SELLER = "0x2222222222222222222222222222222222222222";
const WALLET = "0x3333333333333333333333333333333333333333";

// 1. a v2 PaymentRequired as a v2 seller sends it, with a Permit2 offer first and an EIP-3009 one second
const required = {
  x402Version: 2,
  error: "payment required",
  resource: { url: "https://api.example.com/report", description: "Market report — für alle", mimeType: "application/json" },
  accepts: [
    { scheme: "exact", network: "eip155:84532", asset: USDC, amount: "10000", payTo: SELLER, maxTimeoutSeconds: 300, extra: { name: "USDC", version: "2", assetTransferMethod: "permit2" } },
    { scheme: "exact", network: "eip155:84532", asset: USDC, amount: "10000", payTo: SELLER, maxTimeoutSeconds: 300, extra: { name: "USDC", version: "2" } },
  ],
};
check("official v2 402 is valid", PaymentRequiredV2Schema.safeParse(required).success, "PaymentRequiredV2Schema");
const res402 = new Response("{}", { status: 402, headers: { "PAYMENT-REQUIRED": encodePaymentRequiredHeader(required as any) } });
const ask = await readX402Ask(res402);
check("we read the v2 402", ask?.version === 2 && ask.offers.length === 2 && ask.offers[1].amount === "10000" && ask.offers[1].resource === required.resource.url,
  `version ${ask?.version}, ${ask?.offers.length} offers, amount ${ask?.offers[1]?.amount}, url ${ask?.offers[1]?.resource}`);
check("we keep non-ASCII text intact", ask?.offers[0].description === required.resource.description, String(ask?.offers[0].description));

// 2. our v2 payment, decoded and validated by @x402/core
const authorization = { from: WALLET, to: SELLER, value: "10000", validAfter: "0", validBefore: "1999999999", nonce: `0x${"ab".repeat(32)}` } as const;
const signature = `0x${"cd".repeat(32)}` as const;
const v2 = x402PaymentHeaders(ask!, ask!.offers[1], { authorization: authorization as any, signature });
const v2Payload = decodePaymentSignatureHeader(v2["PAYMENT-SIGNATURE"]);
const v2Valid = PaymentPayloadV2Schema.safeParse(v2Payload);
check("our v2 header name", Object.keys(v2)[0] === "PAYMENT-SIGNATURE", Object.keys(v2)[0]);
check("our v2 payment passes the schema", v2Valid.success, v2Valid.success ? "PaymentPayloadV2Schema" : JSON.stringify(v2Valid.error.issues).slice(0, 200));
check("v2 repeats the offer taken", JSON.stringify((v2Payload as any).accepted) === JSON.stringify(required.accepts[1]) && (v2Payload as any).resource?.url === required.resource.url,
  "accepted + resource match");

// 3. our v1 payment, decoded and validated by @x402/core
const v1Ask = { version: 1 as const, offers: [{ version: 1 as const, scheme: "exact", network: "base-sepolia", asset: USDC, amount: "10000", payTo: SELLER, resource: "https://api.example.com/report", raw: {} }] };
const v1 = x402PaymentHeaders(v1Ask as any, v1Ask.offers[0] as any, { authorization: authorization as any, signature });
const v1Valid = PaymentPayloadV1Schema.safeParse(decodePaymentSignatureHeader(v1["X-PAYMENT"]));
check("our v1 header name", Object.keys(v1)[0] === "X-PAYMENT", Object.keys(v1)[0]);
check("our v1 payment passes the schema", v1Valid.success, v1Valid.success ? "PaymentPayloadV1Schema" : JSON.stringify(v1Valid.error.issues).slice(0, 200));

// 4. a v2 receipt made by @x402/core, read by us
const settle = { success: true, transaction: `0x${"ef".repeat(32)}`, network: "eip155:84532", payer: WALLET };
const receipt = readX402Receipt(new Response("ok", { headers: { "PAYMENT-RESPONSE": encodePaymentResponseHeader(settle as any) } }));
check("we read the v2 receipt", receipt?.transaction === settle.transaction, String(receipt?.transaction).slice(0, 20) + "…");

console.log(results.every(Boolean) ? "\nALL PASS" : "\nSOME FAILED");
process.exit(results.every(Boolean) ? 0 : 1);
