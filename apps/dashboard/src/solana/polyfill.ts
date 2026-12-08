// Solana's JavaScript libraries expect Node's Buffer; browsers don't have it. Loaded before them.
import { Buffer } from "buffer";

(globalThis as any).Buffer ??= Buffer;
