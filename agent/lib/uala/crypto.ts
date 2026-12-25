import crypto from "node:crypto";
import { UalaError } from "./errors.ts";

const ALGORITHM = "aes-256-gcm";
const VERSION = "v2";
const LEGACY_VERSION = "v1";

/**
 * Reads the encryption key for Ualá OAuth tokens from NOOK_TOKEN_KEY.
 * Accepts 32-byte keys encoded as base64, base64url, or hex.
 */
export function getTokenKey(): Buffer {
  const raw = process.env.NOOK_TOKEN_KEY?.trim();
  if (!raw) {
    throw new UalaError(
      "NOOK_TOKEN_KEY no está configurada. Generá una con `openssl rand -base64 32` y agregala al entorno.",
    );
  }
  const key = decodeKey(raw);
  if (key.length !== 32) {
    throw new UalaError(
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
  throw new UalaError("NOOK_TOKEN_KEY tiene un formato inválido.");
}

/**
 * Names the place a ciphertext belongs to. It is authenticated with the value,
 * so moving it to another user, client or column makes decryption fail.
 */
export function tokenContext(
  rowId: string,
  field: "access_token" | "refresh_token" | "client_secret",
): string {
  return `uala:v2:${rowId}:${field}`;
}

export function encryptToken(
  plaintext: string,
  context: string,
  key = getTokenKey(),
): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv, {
    authTagLength: 16,
  });
  cipher.setAAD(Buffer.from(context, "utf8"));
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  return [
    VERSION,
    iv.toString("base64url"),
    cipher.getAuthTag().toString("base64url"),
    ciphertext.toString("base64url"),
  ].join(".");
}

/**
 * Decrypts a v2 value, or a legacy v1 one, which has no context. The version
 * prefix alone decides: a v2 value that fails is never retried as v1.
 */
export function decryptToken(
  stored: string,
  context: string,
  key = getTokenKey(),
): string {
  const [version, iv, tag, ciphertext, ...rest] = stored
    .split(".")
    .map((part, index) => (index === 0 ? part : Buffer.from(part, "base64url")));
  if (
    (version !== VERSION && version !== LEGACY_VERSION) ||
    !Buffer.isBuffer(iv) ||
    iv.length !== 12 ||
    !Buffer.isBuffer(tag) ||
    tag.length !== 16 ||
    !Buffer.isBuffer(ciphertext) ||
    rest.length > 0
  ) {
    throw new UalaError("Token cifrado con formato inválido.");
  }
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv, {
    authTagLength: 16,
  });
  if (version === VERSION) {
    decipher.setAAD(Buffer.from(context, "utf8"));
  }
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    throw new UalaError(
      "No se pudieron descifrar las credenciales de Ualá: NOOK_TOKEN_KEY no es la misma con la que se guardaron.",
    );
  }
}
