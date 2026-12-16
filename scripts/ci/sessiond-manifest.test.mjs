import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { processBundle, signBeta } from "./sessiond-manifest.mjs";

test("sessiond release requires both artifacts and matching pinned signatures", t => {
  const dir = mkdtempSync(join(tmpdir(), "tinyssh-manifest-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const version = JSON.parse(readFileSync(new URL("../../ui/package.json", import.meta.url))).version;
  const env = {
    GITHUB_REF_TYPE: "tag", GITHUB_REF_NAME: "v" + version, GITHUB_RUN_NUMBER: "10", GITHUB_SHA: "a".repeat(40),
    TINYSSH_SESSIOND_KEY_ID: "test",
    TINYSSH_SESSIOND_PUBKEY_HEX: Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url").toString("hex"),
  };
  const sign = { ...env, TINYSSH_SESSIOND_SIGNING_KEY: privateKey.export({ type: "pkcs8", format: "pem" }) };
  const file = arch => join(dir, `tinyssh-sessiond_${version}_linux_${arch}_musl`);
  writeFileSync(file("x86_64"), "test-x64");
  assert.throws(() => processBundle("sign", dir, sign), /ENOENT/);
  const arm = file("aarch64");
  writeFileSync(arm, "test-arm");
  assert.throws(() => processBundle("sign", dir, env));
  assert.throws(() => processBundle("sign", dir, { ...sign, TINYSSH_SESSIOND_PUBKEY_HEX: "01".repeat(32) }));
  processBundle("sign", dir, sign);
  processBundle("verify", dir, env);
  assert.throws(() => processBundle("verify", dir, { ...env, GITHUB_REF_NAME: "v0" }));
  assert.throws(() => processBundle("verify", dir, { ...env, GITHUB_SHA: "b".repeat(40) }));
  writeFileSync(arm, "tampered");
  assert.throws(() => processBundle("verify", dir, env));
  writeFileSync(arm, "test-arm");
  writeFileSync(arm + ".manifest.json.sig", Buffer.alloc(64));
  assert.throws(() => processBundle("verify", dir, env));
  assert.throws(() => signBeta(dir, { ...env, VER: "2.0.0" }));
  if (version.startsWith("2.1.")) {
    assert.throws(() => signBeta(dir, { ...env, VER: version }), /matching 2.0 prerelease/);
  }
});

for (const version of ["2.0.0-beta.4", "2.0.0-rc.1"]) {
  test("temporary signing key and sequence validation for " + version, async t => {
    // Load the unchanged signing script against an isolated package version.
    const dir = mkdtempSync(join(tmpdir(), "tinyssh-prerelease-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const script = join(dir, "scripts/ci/sessiond-manifest.mjs");
    mkdirSync(join(dir, "scripts/ci"), { recursive: true });
    mkdirSync(join(dir, "ui"));
    writeFileSync(join(dir, "ui/package.json"), JSON.stringify({ version }));
    copyFileSync(new URL("./sessiond-manifest.mjs", import.meta.url), script);
    const { processBundle, signBeta } = await import(pathToFileURL(script).href);
    const env = { GITHUB_REF_TYPE: "tag", GITHUB_REF_NAME: "v" + version,
      GITHUB_RUN_NUMBER: "10", GITHUB_SHA: "a".repeat(40) };
    for (const arch of ["x86_64","aarch64"]) {
      writeFileSync(join(dir, 'tinyssh-sessiond_' + version + '_linux_' + arch + '_musl'), "sample-" + arch);
    }
    for (const value of ["1e2", "+10", "10\n", "0", "9007199254740992"]) {
      assert.throws(() => signBeta(dir, { ...env, VER: version, GITHUB_RUN_NUMBER: value }), /sequence/);
    }
    const trust = signBeta(dir, { ...env, VER: version });
    assert.deepEqual(Object.keys(trust).sort(), ["TINYSSH_SESSIOND_KEY_ID", "TINYSSH_SESSIOND_PUBKEY_HEX"]);
    processBundle("verify", dir, { ...env, ...trust });
    assert.throws(() => processBundle("verify", dir, env));
  });
}
