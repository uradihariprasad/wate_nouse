import crypto from "node:crypto";

const SECRET = process.env.ENGINE_SESSION_SECRET || process.env.NEXTAUTH_SECRET;

if (process.env.NODE_ENV === "production" && !SECRET) {
  throw new Error("ENGINE_SESSION_SECRET is required in production to encrypt session tokens safely");
}

// Local development fallback is intentionally non-production. Production
// deployments must provide a stable secret independent of DATABASE_URL.
const KEY = crypto
  .createHash("sha256")
  .update(SECRET || "dynamic-engine-local-development-only")
  .digest();

/** AES-256-GCM. Access tokens never leave the server in plaintext. */
export function encryptSecret(plain: string): { cipher: string; iv: string; tag: string } {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", KEY, iv);
  const enc = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return {
    cipher: enc.toString("base64"),
    iv: iv.toString("base64"),
    tag: c.getAuthTag().toString("base64"),
  };
}

export function decryptSecret(cipher: string, iv: string, tag: string): string {
  const d = crypto.createDecipheriv("aes-256-gcm", KEY, Buffer.from(iv, "base64"));
  d.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([d.update(Buffer.from(cipher, "base64")), d.final()]).toString("utf8");
}

export function newSessionId(): string {
  return crypto.randomBytes(24).toString("base64url");
}

export function sha1(value: string): string {
  return crypto.createHash("sha1").update(value).digest("hex");
}
