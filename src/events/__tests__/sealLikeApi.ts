import { createCipheriv, randomBytes } from "node:crypto";

/** Seal a target exactly as vortex-api does (`enc:v1:` + iv:tag:ciphertext) */
export const sealLikeApi = (plaintext: string, key: string): string => {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(key, "base64"), iv, {
    authTagLength: 16,
  });
  const encrypted = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  return `enc:v1:${[iv, cipher.getAuthTag(), encrypted].map((b) => b.toString("base64")).join(":")}`;
};
