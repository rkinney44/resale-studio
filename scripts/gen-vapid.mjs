#!/usr/bin/env node
// Makes the key pair that identifies this site to phone push services (VAPID, RFC 8292): a P-256 key pair, printed
// base64url-encoded in the form the app expects (public: 65-byte uncompressed point; private: 32-byte scalar).
// Run once per environment and paste the two values into the hosting settings. The private key is a secret.
// Changing the keys later disconnects every device that turned alerts on; they simply turn alerts on again.
import { createECDH } from "node:crypto";

const ecdh = createECDH("prime256v1");
ecdh.generateKeys();
console.log(`VAPID_PUBLIC_KEY=${ecdh.getPublicKey().toString("base64url")}`);
const d = ecdh.getPrivateKey();
console.log(`VAPID_PRIVATE_KEY=${Buffer.concat([Buffer.alloc(32 - d.length), d]).toString("base64url")}`); // always 32 bytes
console.log("# also set VAPID_SUBJECT=mailto:<an address that reaches whoever looks after the site>");
