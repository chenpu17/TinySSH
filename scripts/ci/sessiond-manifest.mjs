import { createHash, createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// Recompute the manifest from the downloaded binaries in the release job.
// Only the signing step receives the private key.
export function processBundle(mode, dir, env) {
  if (!["sign", "verify"].includes(mode)) throw Error("Expected sign or verify");
  const version = JSON.parse(readFileSync(new URL("../../ui/package.json", import.meta.url))).version;
  if (env.GITHUB_REF_TYPE === "tag" && env.GITHUB_REF_NAME !== "v" + version)
    throw Error("Tag does not match client version");
  const keyId = env.TINYSSH_SESSIOND_KEY_ID?.trim();
  const hex = env.TINYSSH_SESSIOND_PUBKEY_HEX?.trim();
  if (!keyId || !/^[a-f0-9]{64}$/i.test(hex ?? "")) throw Error("Missing or invalid sessiond trust root");
  const pub = createPublicKey({
    key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(hex, "hex").toString("base64url") }, format: "jwk",
  });
  const key = mode === "sign" ? createPrivateKey(env.TINYSSH_SESSIOND_SIGNING_KEY ?? "") : null;
  if (key && (key.asymmetricKeyType !== "ed25519" || !createPublicKey(key).equals(pub)))
    throw Error("Signing key does not match client trust root");
  const sequence = Number(env.GITHUB_RUN_NUMBER);
  if (!Number.isSafeInteger(sequence) || sequence < 1 || !env.GITHUB_SHA)
    throw Error("Missing release sequence or commit");
  for (const arch of ["x86_64", "aarch64"]) {
    const bin = join(dir, `tinyssh-sessiond_${version}_linux_${arch}_musl`);
    const bytes = readFileSync(bin);
    if (!bytes.length || bytes.length > 5 * 1024 * 1024) throw Error("Invalid binary size for " + arch);
    const raw = Buffer.from(JSON.stringify({
      schema_version: 1, version, release_seq: sequence, target_os: "linux", target_arch: arch,
      abi: "musl", size_bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"),
      min_protocol_major: 2, max_protocol_major: 2, build_commit: env.GITHUB_SHA, key_id: keyId,
    }, null, 2) + "\n");
    const path = bin + ".manifest.json";
    if (key) {
      writeFileSync(path, raw);
      writeFileSync(path + ".sig", sign(null, raw, key));
    }
    if (!readFileSync(path).equals(raw) || !verify(null, raw, pub, readFileSync(path + ".sig")))
      throw Error("Manifest or signature mismatch for " + arch);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  processBundle(process.argv[2], process.argv[3], process.env);
