import { describe, expect, it } from "vitest";
import {
  classifyStoredSecret,
  decodeAes256Key,
  isRevokedGoogleGrant,
  redactSecrets,
} from "../../../supabase/functions/_shared/googleToken";

describe("klucz i redakcja tokenów Google", () => {
  it("przyjmuje dokładnie 32 bajty po Base64 i odrzuca krótszy klucz", () => {
    const ok = Buffer.alloc(32, 7).toString("base64");
    expect(decodeAes256Key(ok).byteLength).toBe(32);
    const short = Buffer.alloc(16, 7).toString("base64");
    expect(() => decodeAes256Key(short)).toThrow(/32 bajty/);
  });

  it("nie uznaje starego plaintextu ani starego blobu za szyfr AES-GCM", () => {
    expect(classifyStoredSecret("ya29.a0AfH6plaintext-access-token")).toBe("legacy");
    expect(classifyStoredSecret("aGVsbG9vbGRyZWZyZXNodG9rZW4=")).toBe("legacy");
    expect(classifyStoredSecret(null)).toBe("legacy");
    const iv = Buffer.alloc(12, 3).toString("base64");
    const body = Buffer.alloc(16, 9).toString("base64");
    expect(classifyStoredSecret(`${iv}.${body}`)).toBe("current");
  });

  it("rozpoznaje cofnięty refresh token Google", () => {
    const body = '{ "error": "invalid_grant", "error_description": "Token has been expired or revoked." }';
    expect(isRevokedGoogleGrant(400, body)).toBe(true);
    expect(isRevokedGoogleGrant(401, body)).toBe(true);
    expect(isRevokedGoogleGrant(400, "invalid_client")).toBe(false);
    expect(isRevokedGoogleGrant(500, body)).toBe(false);
  });

  it("wycina access token i refresh token z tekstu błędu", () => {
    const raw = 'fail ya29.abc-DEF_123 {"access_token":"secret","refresh_token":"other"} refresh_token=zzz';
    const clean = redactSecrets(raw);
    expect(clean).not.toContain("ya29.abc");
    expect(clean).not.toContain("secret");
    expect(clean).not.toContain("other");
    expect(clean).not.toContain("zzz");
  });
});
