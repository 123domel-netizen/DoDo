/** AES-GCM dla refresh tokenu i access tokenu. Klucz tylko w sekrecie funkcji. */

import { b64ToBytes, bytesToB64, decodeAes256Key } from "./googleToken.ts";

export { decodeAes256Key, redactSecrets } from "./googleToken.ts";

async function key(): Promise<CryptoKey> {
  const raw = Deno.env.get("GOOGLE_TOKEN_ENCRYPTION_KEY") ?? "";
  const bytes = decodeAes256Key(raw);
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function encryptSecret(plain: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    await key(),
    new TextEncoder().encode(plain),
  );
  return `${bytesToB64(iv)}.${bytesToB64(new Uint8Array(cipher))}`;
}

export async function decryptSecret(packed: string): Promise<string> {
  const [ivB64, cipherB64] = packed.split(".");
  if (!ivB64 || !cipherB64) throw new Error("uszkodzony token");
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: b64ToBytes(ivB64) },
    await key(),
    b64ToBytes(cipherB64),
  );
  return new TextDecoder().decode(plain);
}
