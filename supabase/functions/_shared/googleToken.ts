/** Czyste operacje na kluczu i tekstach. Bez Deno, żeby dało się je testować. */

export function bytesToB64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

export function b64ToBytes(value: string): Uint8Array {
  const bin = atob(value);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * Aktualny zapis to `base64(iv 12 B).base64(ciphertext)`.
 * Stary access token to plaintext `ya29.…`, a stary refresh token to jeden
 * blob base64 pod skasowanym kluczem hex. Tych nie wolno podawać do AES-GCM.
 */
export function classifyStoredSecret(packed: string | null | undefined): "current" | "legacy" {
  if (!packed) return "legacy";
  const parts = packed.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return "legacy";
  try {
    const iv = b64ToBytes(parts[0]);
    const body = b64ToBytes(parts[1]);
    if (iv.byteLength !== 12 || body.byteLength < 16) return "legacy";
    return "current";
  } catch {
    return "legacy";
  }
}

/** Klucz AES-256: dokładnie 32 bajty po dekodowaniu Base64. */
export function decodeAes256Key(raw: string): Uint8Array {
  const bytes = b64ToBytes(raw);
  if (bytes.byteLength !== 32) {
    throw new Error("GOOGLE_TOKEN_ENCRYPTION_KEY musi mieć 32 bajty w base64");
  }
  return bytes;
}

/** Google cofnął albo wygasił refresh token. Trzeba przejść zgodę od nowa. */
export function isRevokedGoogleGrant(status: number, body: string): boolean {
  if (status !== 400 && status !== 401) return false;
  return /invalid_grant/i.test(body);
}

/** Usuwa materiał tokenów z tekstu, zanim trafi do logu albo odpowiedzi. */
export function redactSecrets(message: string): string {
  return message
    .replace(/ya29\.[0-9A-Za-z\-_]+/g, "[redacted]")
    .replace(/("(?:refresh_token|access_token)"\s*:\s*")[^"]+"/gi, '$1[redacted]"')
    .replace(/((?:refresh_token|access_token)=)[^&\s]+/gi, "$1[redacted]")
    .slice(0, 500);
}
