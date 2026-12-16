import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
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
  if (!/^[1-9]\d*$/.test(env.GITHUB_RUN_NUMBER) || !Number.isSafeInteger(sequence) || !env.GITHUB_SHA)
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

// Beta 的签名私钥仅在本进程使用，构建与复核作业只得到公钥。
export function signBeta(dir, env) {
  const version = JSON.parse(readFileSync(new URL("../../ui/package.json", import.meta.url))).version;
  if (!/^2\.0\.0-(?:beta|rc)\.[1-9]\d{0,2}$/.test(version) || env.VER !== version)
    throw Error("Expected matching 2.0 prerelease version");
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const trust = {
    TINYSSH_SESSIOND_KEY_ID: "tinyssh-sessiond-" + version + "-" + env.GITHUB_RUN_NUMBER,
    TINYSSH_SESSIOND_PUBKEY_HEX: Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url").toString("hex"),
  };
  processBundle("sign", dir, {
    ...env, ...trust, TINYSSH_SESSIOND_SIGNING_KEY: privateKey.export({ type: "pkcs8", format: "pem" }),
  });
  return trust;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , mode, dir] = process.argv;
  if (mode === "sign-beta") {
    if (!process.env.GITHUB_OUTPUT?.trim()) throw Error("Missing GITHUB_OUTPUT");
    const trust = signBeta(dir, process.env);
    for (const [name, value] of Object.entries(trust))
      appendFileSync(process.env.GITHUB_OUTPUT, name + "=" + value + "\n");
  } else processBundle(mode, dir, process.env);
}
