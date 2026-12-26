import { createHmac } from "node:crypto";
import { isIPv6 } from "node:net";

/** Chat without an account is open only where this server-only key is configured. */
export function guestProofKey(): string | null {
  const key = process.env.ONESA_GUEST_PROOF_KEY || "";
  return key.length >= 48 ? key : null;
}

/** One household or office is one visitor: IPv6 networks hand each device many addresses. */
export function visitorNetwork(address: string): string {
  if (!isIPv6(address)) return address;
  const [head, tail] = address.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = tail === undefined ? left
    : [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return groups.slice(0, 4).map(group => Number.parseInt(group, 16).toString(16)).join(":") + "::/64";
}

/**
 * Attests one visitor to the API for two minutes. The API receives a keyed one-way value that
 * changes every day, never the network address. Only headers written by the hosting platform
 * are read; anything a browser sends under these names is overwritten there.
 */
export function guestProof(headers: Headers, key: string, now = new Date()): string {
  const address = process.env.VERCEL
    ? (headers.get("x-vercel-forwarded-for") || headers.get("x-real-ip") || "unknown").split(",")[0].trim()
    : "local";
  const mac = (value: string) => createHmac("sha256", key).update(value).digest("hex");
  const visitor = mac(`visitor:${now.toISOString().slice(0, 10)}:${visitorNetwork(address)}`);
  const signed = `v1.${Math.floor(now.getTime() / 1000)}.${visitor}`;
  return `${signed}.${mac(signed)}`;
}
