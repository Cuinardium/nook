import crypto from "node:crypto";

const ALGORITHM = "aes-256-gcm";
const VERSION = "v1";

/**
 * Reads the encryption key for Ualá OAuth tokens from NOOK_TOKEN_KEY.
 * Accepts 32-byte keys encoded as base64, base64url, or hex.
 */
export function getTokenKey(): Buffer {
  const raw = process.env.NOOK_TOKEN_KEY?.trim();
  if (!raw) {
    throw new Error(
      "NOOK_TOKEN_KEY no está configurada. Generá una con `openssl rand -base64 32` y agregala al entorno.",
    );
  }
  const key = decodeKey(raw);
  if (key.length !== 32) {
    throw new Error(
      "NOOK_TOKEN_KEY inválida: debe representar exactamente 32 bytes (base64, base64url o hex).",
    );
  }
  return key;
}

function decodeKey(raw: string): Buffer {
  if (/^[0-9a-fA-F]{64}$/u.test(raw)) {
    return Buffer.from(raw, "hex");
  }
  if (/^[A-Za-z0-9+/]+={0,2}$/u.test(raw)) {
    return Buffer.from(raw, "base64");
  }
  if (/^[A-Za-z0-9_-]+$/u.test(raw)) {
    return Buffer.from(raw, "base64url");
  }
  throw new Error("NOOK_TOKEN_KEY tiene un formato inválido.");
}

export function encryptToken(plaintext: string, key = getTokenKey()): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv, {
    authTagLength: 16,
  });
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return [
    VERSION,
    iv.toString("base64url"),
    tag.toString("base64url"),
    ciphertext.toString("base64url"),
  ].join(".");
}

export function decryptToken(stored: string, key = getTokenKey()): string {
  const parts = stored.split(".");
  if (parts.length !== 4 || parts[0] !== VERSION) {
    throw new Error("Token cifrado con formato inválido.");
  }
  const iv = Buffer.from(parts[1] ?? "", "base64url");
  const tag = Buffer.from(parts[2] ?? "", "base64url");
  const ciphertext = Buffer.from(parts[3] ?? "", "base64url");
  if (iv.length !== 12 || tag.length !== 16) {
    throw new Error("Token cifrado con parámetros inválidos.");
  }
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv, {
    authTagLength: 16,
  });
  decipher.setAuthTag(tag);
  return Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]).toString("utf8");
}
