// Self-check for the parts that talk to thrico-logic: log batching, key files and OTA jobs. No network, no build.
//   npm run check
import assert from "assert";
import fs from "fs";
import http from "http";
import os from "os";
import path from "path";
import { BuildReporter, retryDelays, workerCall } from "./api";
import { prepareBuild } from "./steps/config";
import { keystoreAlias, playRetry, privateKeyAliases, uploadAndroid } from "./steps/android";
import { execFileSync } from "child_process";
import { BuildBundle } from "./types";
import { MobileBuildWorker, visibility } from "./worker";
import { networkRetry, otaTimeLimit, otaWorkRoot } from "./ota";
import { REPO } from "./steps/repository";
import sharp from "sharp";
import { applyBranding } from "./steps/assets";
import { AssetGenerator } from "./utils/assetGenerator";
import { applyDeepLinks } from "./utils/brandingEngine";
import { securityVerdict } from "./steps/security";

(async () => {
  const calls: { url: string; body: any }[] = [];
  let logStatus = 200;
  // Canned answers for GET /worker/ota/sends/<id> (where an OTA send publishes).
  const sendDetails: Record<string, { status?: number; body: unknown }> = {};
  const cdnHits: string[] = []; // the app's logo comes from the CDN, stubbed here
  const logoPng = await sharp({ create: { width: 4, height: 4, channels: 3, background: "#f00" } }).webp().toBuffer();
  let flaky = 0; // /flaky answers 502 this many times, then 200
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      if (req.url!.startsWith("/cdn/")) {
        cdnHits.push(req.url!);
        return res.end(logoPng);
      }
      assert.equal(req.headers.authorization, `Bearer ${process.env.BUILD_WORKER_TOKEN}`);
      calls.push({ url: req.url!, body: JSON.parse(raw || "{}") });
      const canned = sendDetails[req.url!];
      if (canned) {
        res.statusCode = canned.status ?? 200;
        return res.end(JSON.stringify(canned.body));
      }
      res.statusCode = req.url!.endsWith("/logs") ? logStatus : req.url === "/flaky" && flaky-- > 0 ? 502 : req.url === "/bad" ? 400 : 200;
      res.end("{}");
    });
  });
  await new Promise<void>((r) => server.listen(0, r));
  process.env.THRICO_API_URL = `http://127.0.0.1:${(server.address() as any).port}/`;
  process.env.BUILD_WORKER_TOKEN = "t".padEnd(32, "x");

  // A 5xx is retried until it clears; a 4xx is not.
  retryDelays.ms = [1, 1, 1];
  flaky = 2;
  await workerCall("/flaky", { a: 1 });
  assert.equal(calls.filter((c) => c.url === "/flaky").length, 3);
  flaky = 9;
  await assert.rejects(workerCall("/flaky", { a: 1 }), /502/);
  await assert.rejects(workerCall("/bad", { a: 1 }), /400/);
  assert.equal(calls.filter((c) => c.url === "/bad").length, 1);
  calls.length = 0;

  // Logs: split per step, at most 500 lines per call.
  let gone = 0;
  const r = new BuildReporter("b1", () => gone++);
  r.step = "Clone";
  for (let i = 0; i < 1201; i++) r.log(`line ${i}`);
  r.step = "Build";
  r.log("built");
  await r.flush();
  const logs = calls.filter((c) => c.url === "/worker/builds/b1/logs");
  assert.deepEqual(logs.map((c) => [c.body.step, c.body.lines.length]), [["Clone", 500], ["Clone", 500], ["Clone", 201], ["Build", 1]]);
  assert.equal(logs[2].body.lines[200], "line 1200");

  // A 409 on logs means the build was cancelled: stop.
  logStatus = 409;
  r.log("after cancel");
  await r.close();
  assert.equal(gone, 1);

  // Keys: fixed names inside the build folder, 0600, uploaded file names ignored.
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "atlas-check-"));
  const file = (s: string) => ({ kind: "file" as const, fileName: "../../evil", value: Buffer.from(s).toString("base64") });
  const bundle: BuildBundle = {
    build: { id: "b1", platform: "android", gitRef: "release/1.0.0", versionName: "1.0.0", buildNumber: 7 },
    app: {
      id: "a1", entityId: "e1", appName: "Brand", androidPackageName: "com.brand.app", iosBundleId: "com.brand.app",
      branding: { appIcon: "x/icon.png", splashImage: "https://other/s.png", primaryColor: "#000" },
      android: { keystoreAlias: "upload" }, ios: { appleTeamId: "TEAM" }, eas: {}, cdnUrl: "https://cdn.example/",
    },
    secrets: {
      android_keystore: file("KEYSTORE"),
      android_keystorePassword: { kind: "text", value: "store-pass" },
      android_keyPassword: { kind: "text", value: "key-pass" },
      android_googleServicesJson: file("{}"),
    },
  };
  const p = prepareBuild(workDir, bundle);
  assert.equal(p.android.keystorePath, path.join(workDir, ".build-keys", "release.keystore"));
  assert.equal(fs.readFileSync(p.android.keystorePath!, "utf8"), "KEYSTORE");
  assert.equal(fs.statSync(p.android.keystorePath!).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(workDir, ".build-keys")).mode & 0o777, 0o700);
  assert.equal(fs.readFileSync(path.join(workDir, "android", "app", "google-services.json"), "utf8"), "{}");
  assert.equal(p.android.keystorePasswordSecret, "store-pass");
  assert.equal(p.android.versionCode, 7);
  assert.equal(p.android.serviceJsonPath, undefined); // missing key stays missing; the upload step fails on it
  assert.equal(p.ios.signingCertPath, undefined);
  assert.equal(p.branding.icon, "https://cdn.example/x/icon.png");
  assert.equal(p.branding.splash, "https://other/s.png");
  assert.ok(!fs.existsSync(path.join(workDir, "..", "evil")));

  // Key alias read from the keystore when the app has none set.
  const ks = path.join(workDir, "t.ks");
  const gen = (alias: string) =>
    execFileSync("keytool", ["-genkeypair", "-keystore", ks, "-storepass", "pass123456", "-keypass", "pass123456", "-alias", alias, "-keyalg", "RSA", "-dname", "CN=x", "-validity", "1"], { stdio: "ignore" });
  gen("my-upload");
  assert.equal(keystoreAlias(ks, "pass123456"), "my-upload");
  assert.throws(() => keystoreAlias(ks, "wrong-pass"), /Could not open the keystore/);
  gen("second");
  assert.throws(() => keystoreAlias(ks, "pass123456"), /holds 2 keys \(my-upload, second\)/);
  assert.deepEqual(privateKeyAliases("Alias name: ca\nEntry type: trustedCertEntry\n\nAlias name: k\nEntry type: PrivateKeyEntry\n"), ["k"]);

  // OTA jobs: routed by `type`, run with stub git/yarn/npx on PATH that log their args.
  const bin = path.join(workDir, "bin");
  const cmdLog = path.join(workDir, "commands.log");
  fs.mkdirSync(bin);
  const stub = (name: string, body: string) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${cmdLog}"\n${body}\n`, { mode: 0o755 });
  const gitBody = `case "$1" in
  clone) for a; do d=$a; done; mkdir -p "$d"; echo '{"expo": {"name": "Thrico"}}' > "$d/app.json";;
  init) for a; do d=$a; done; mkdir -p "$d";;
  fetch) [ -f "${cmdLog}.fetchfail" ] && { rm "${cmdLog}.fetchfail"; echo "fatal: early EOF" >&2; exit 128; };;
  merge-base) [ -n "$FAKE_NOT_ON_OTA" ] && exit 1;;
  log) echo "Fix the feed";;
  checkout) echo '{"name": "thrico"}' > package.json; echo '{"expo": {"name": "Thrico", "owner": "thrico_1", "slug": "thrico-thriving-communities"}}' > app.json;;
esac
exit 0`;
  stub("git", gitBody);
  stub("yarn", "exit 0");
  // Scanners write the report named by --report-path / --output; FAKE_<NAME> is its content (empty: nothing found).
  for (const name of ["gitleaks", "trivy", "semgrep"])
    stub(name, `[ -n "$FAKE_SEMGREP_FAIL" ] && [ "${name}" = semgrep ] && exit 2
out=; prev=; for a; do case "$prev" in --report-path|--output) out=$a;; esac; prev=$a; done
printf '%s' "$FAKE_${name.toUpperCase()}" > "$out"`);
  // node: the brand's theme/font scripts are only logged; `node -e` and scripts in bin/ run for real.
  fs.writeFileSync(path.join(bin, "node"), `#!/bin/sh\ncase "$1" in -e|${bin}/*) exec "${process.execPath}" "$@";; esac\necho "node $*" >> "${cmdLog}"\n`, { mode: 0o755 });
  // What eas update would bundle: branding.json, the in-app logo (now a real PNG) and .env.
  fs.writeFileSync(path.join(bin, "brandcheck.js"), `const fs = require("fs");
const b = JSON.parse(fs.readFileSync("src/theme/branding.json", "utf8"));
const png = fs.readFileSync("assets/images/logo.png").subarray(1, 4).toString();
const pkg = /EXPO_PUBLIC_PACKAGE="([^"]*)"/.exec(fs.readFileSync(".env", "utf8"))[1];
console.log("  branded", b.primaryColor, b.font, b.logo, "logo=" + png, "package=" + pkg, "keys=" + fs.existsSync(".build-keys"));`);
  const npxBody = `echo "  env $NODE_OPTIONS $EXPO_TOKEN $EXPO_PUBLIC_API_URL $EXPO_PUBLIC_SENTRY_DSN" >> "${cmdLog}"
case "$3" in
  update) echo '[{"group":"0f1e2d3c-4b5a","runtimeVersion":"1.0.0","platform":"android","message":"Fix the feed"},{"group":"0f1e2d3c-4b5a","runtimeVersion":"1.0.0","platform":"ios","message":"Fix the feed"}]';;
  channel:create) exit 1;;
  update:republish) [ -n "$FAKE_REPUBLISH_FAIL" ] && exit 1;;
  install) grep -o '"packageManager": "[^"]*"' package.json >> "${cmdLog}";;
esac
project() { node -e 'const e=require("./app.json").expo;console.log("  project", e.owner, e.slug, e.extra.eas.projectId, e.updates.url, "token="+process.env.EXPO_TOKEN)' >> "${cmdLog}"; }
case "$4" in
  --channel) project; node "${bin}/brandcheck.js" >> "${cmdLog}";;
  --group) project;;
esac
exit 0`;
  stub("npx", npxBody);
  process.env.PATH = `${bin}:${process.env.PATH}`;
  Object.assign(process.env, { EXPO_TOKEN: "expo-tok", APP_API_URL: "https://api.example/graphql", APP_SENTRY_DSN: "dsn", APP_WS_URL: "wss://api.example", APP_GOOGLE_MAPS_API_KEY: "maps" });
  otaWorkRoot.dir = path.join(workDir, "ota");
  logStatus = 200;
  const commands = () => {
    const lines = fs.existsSync(cmdLog) ? fs.readFileSync(cmdLog, "utf8").trim().split("\n") : [];
    fs.rmSync(cmdLog, { force: true });
    return lines.map((l) => l.replace(otaWorkRoot.dir, "<work>").replace(/\S*\/atlas-scan-[^/]+\//, "<reports>/"));
  };
  const deleted: string[] = [];
  const worker = new MobileBuildWorker() as any;
  worker.sqs = { send: async (cmd: any) => deleted.push(cmd.input.ReceiptHandle) };
  const deliver = (body: unknown, receipt: string, count = 1) =>
    worker.handle({ Body: JSON.stringify(body), ReceiptHandle: receipt, Attributes: { ApproximateReceiveCount: String(count) } });
  const sha = "abcdef0123456789abcdef0123456789abcdef01";
  const events = () => calls.splice(0).filter((c) => c.url === "/worker/ota/events").map((c) => c.body);

  calls.length = 0;
  networkRetry.delayMs = 10;
  fs.writeFileSync(`${cmdLog}.fetchfail`, ""); // the first fetch times out, the retry works
  await deliver({ type: "ota-candidate", commit: sha }, "c1");
  const npxUpdate = `npx -y eas-cli@27.2.0 update --branch ota-abcdef0 --message Fix the feed --platform all --non-interactive --json`;
  assert.deepEqual(commands(), [
    `git init -q <work>/ota-${sha}`,
    `git fetch --depth 50 --no-tags ${REPO} +refs/heads/ota:refs/remotes/origin/ota`,
    `git fetch --depth 50 --no-tags ${REPO} +refs/heads/ota:refs/remotes/origin/ota`, // first try timed out
    `git merge-base --is-ancestor ${sha} origin/ota`,
    `git checkout --detach ${sha}`,
    `git log -1 --pretty=%s`,
    // Security scan of the checkout, before install: the Security Gates of Thrico's other repos.
    `gitleaks dir . --no-banner --redact --report-format json --report-path <reports>/gitleaks.json --exit-code 0`,
    `trivy fs . --scanners vuln,secret,misconfig --severity CRITICAL,HIGH --ignore-unfixed --skip-dirs node_modules --format json --output <reports>/trivy.json --quiet`,
    `semgrep scan --config p/owasp-top-ten --config p/typescript --config p/javascript --config p/secrets --exclude node_modules --json --output <reports>/semgrep.json --metrics=off --quiet .`,
    `npx -y yarn@1.22.22 install --frozen-lockfile`,
    `  env  expo-tok  `, // Yarn 1 pinned through npx, not the Mac's global yarn
    `"packageManager": "yarn@1.22.22"`, // and declared, so a parent folder's packageManager isn't used
    npxUpdate,
    `  env --max-old-space-size=8192 expo-tok https://api.example/graphql dsn`,
  ]);
  assert.deepEqual(events(), [
    { event: "ota.candidate", groupId: "0f1e2d3c-4b5a", commit: sha, branch: "ota-abcdef0", message: "Fix the feed", runtimeVersion: "1.0.0", platforms: ["android", "ios"] },
  ]);
  assert.deepEqual(deleted.splice(0), ["c1"]);
  assert.ok(!fs.existsSync(path.join(otaWorkRoot.dir, `ota-${sha}`)));

  // Not on origin/ota: nothing published or registered, message still deleted.
  process.env.FAKE_NOT_ON_OTA = "1";
  await deliver({ type: "ota-candidate", commit: sha }, "c2");
  delete process.env.FAKE_NOT_ON_OTA;
  assert.ok(!commands().some((c) => c.startsWith("npx")));
  assert.deepEqual(events(), []);
  assert.deepEqual(deleted.splice(0), ["c2"]);

  // A leaked secret or a CRITICAL CVE stops the candidate before install: nothing published or registered.
  for (const [env, report] of [
    ["FAKE_GITLEAKS", [{ RuleID: "aws-access-token", File: "src/api.ts", StartLine: 3 }]],
    ["FAKE_TRIVY", { Results: [{ Target: "yarn.lock", Vulnerabilities: [{ Severity: "CRITICAL", VulnerabilityID: "CVE-1", PkgName: "x", InstalledVersion: "1" }] }] }],
  ] as const) {
    process.env[env] = JSON.stringify(report);
    await deliver({ type: "ota-candidate", commit: sha }, "c3");
    delete process.env[env];
    const cmds = commands();
    assert.ok(cmds.some((c) => c.startsWith("semgrep")) && !cmds.some((c) => c.includes("yarn") || c.includes("eas-cli")), env);
    assert.deepEqual([events(), deleted.splice(0)], [[], ["c3"]]);
  }
  // The policy: secrets and fixable CRITICALs block; HIGH, misconfigs and Semgrep ERROR/WARNING are reported only.
  assert.deepEqual(
    securityVerdict({
      gitleaks: [{ RuleID: "gcp-api-key", File: "google-services.json", StartLine: 18 }],
      trivy: { Results: [
        { Target: "yarn.lock", Vulnerabilities: [
          { Severity: "CRITICAL", VulnerabilityID: "CVE-1", PkgName: "a", InstalledVersion: "1.0.0", FixedVersion: "1.0.1" },
          { Severity: "HIGH", VulnerabilityID: "CVE-2", PkgName: "b", InstalledVersion: "2.0.0" },
        ] },
        { Target: ".env", Secrets: [{ RuleID: "github-pat", StartLine: 1 }] },
        { Target: "Dockerfile", Misconfigurations: [{ ID: "DS002" }] },
      ] },
      semgrep: { results: [
        { check_id: "rules.js.eval-detected", path: "a.js", start: { line: 4 }, extra: { severity: "WARNING" } },
        { check_id: "rules.info-only", path: "b.js", start: { line: 1 }, extra: { severity: "INFO" } },
      ] },
    }),
    {
      blocking: ["secret gcp-api-key in google-services.json:18", "CRITICAL CVE-1 in a 1.0.0, fixed in 1.0.1", "secret github-pat in .env:1"],
      reported: ["HIGH CVE-2 in b 2.0.0", "misconfig DS002 in Dockerfile", "semgrep WARNING eval-detected in a.js:4"],
    },
  );
  assert.deepEqual(securityVerdict({ gitleaks: null, trivy: null, semgrep: null }), { blocking: [], reported: [] });

  // Store build: the native files point at the same Expo project and channel a send publishes to.
  const manifest = "android/app/src/main/AndroidManifest.xml";
  const plist = "ios/Thrico/Supporting/Expo.plist";
  const storeBuild = async (name: string, eas: Record<string, any>) => {
    const dir = path.join(workDir, name);
    const write = (f: string, text: string) => (fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }), fs.writeFileSync(path.join(dir, f), text));
    write(manifest, `<meta-data android:name="expo.modules.updates.EXPO_UPDATE_URL" android:value="https://u.expo.dev/thrico"/>
<meta-data android:name="expo.modules.updates.UPDATES_CONFIGURATION_REQUEST_HEADERS_KEY" android:value="{&quot;expo-channel-name&quot;:&quot;production&quot;}"/>`);
    write(plist, `<key>EXUpdatesURL</key>\n<string>https://u.expo.dev/thrico</string>\n<key>expo-channel-name</key>\n<string>production</string>`);
    write("app.json", JSON.stringify({ expo: { name: "Thrico", owner: "thrico_1", slug: "thrico", extra: { router: {}, eas: { projectId: "thrico" } }, updates: { enabled: true, url: "https://u.expo.dev/thrico" } } }));
    await applyBranding(dir, prepareBuild(dir, { ...bundle, app: { ...bundle.app, eas }, secrets: {} }));
    return [manifest, plist].map((f) => {
      const text = fs.readFileSync(path.join(dir, f), "utf8");
      return [/u\.expo\.dev\/([^"<]*)/.exec(text)![1], /expo-channel-name(?:&quot;:&quot;|<\/key>\s*<string>)([^&<]*)/.exec(text)![1]];
    });
  };
  const easProjectId = "bc86f517-0000-4000-8000-000000000000";
  assert.deepEqual(await storeBuild("s-own", { easProjectId, otaChannel: "1.0.229" }), [[easProjectId, "1.0.229"], [easProjectId, "1.0.229"]]);
  await storeBuild("s-json", { easProjectId, otaChannel: "live", expoOwner: "acme", slug: "acme-app" });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(workDir, "s-json", "app.json"), "utf8")).expo, {
    name: "Thrico", owner: "acme", slug: "acme-app", extra: { router: {}, eas: { projectId: easProjectId } },
    updates: { enabled: true, url: `https://u.expo.dev/${easProjectId}`, requestHeaders: { "expo-channel-name": "live" } },
  });
  assert.deepEqual(await storeBuild("s-default", { easProjectId }), [[easProjectId, "production"], [easProjectId, "production"]]);
  assert.deepEqual(await storeBuild("s-none", {}), [["thrico", "app-com-brand-app"], ["thrico", "app-com-brand-app"]]);
  await assert.rejects(storeBuild("s-bad", { easProjectId, otaChannel: "my channel" }), /Invalid OTA channel "my channel"/);

  // Deep links: the app's own scheme replaces thrico://, hosts become app links and associated domains.
  {
    const dir = path.join(workDir, "deep-links");
    const write = (f: string, text: string) => (fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }), fs.writeFileSync(path.join(dir, f), text));
    const read = (f: string) => fs.readFileSync(path.join(dir, f), "utf8");
    // Shapes copied from thrico-mobile.
    write("app.json", JSON.stringify({ expo: { name: "Thrico", scheme: "thrico" } }));
    write("ios/Thrico/Info.plist", `<key>CFBundleURLSchemes</key>\n\t\t\t<array>\n\t\t\t\t<string>thrico</string>\n\t\t\t\t<string>com.pulseplaydigital.thrico</string>\n\t\t\t</array>`);
    write("ios/Thrico/Thrico.entitlements", `<plist version="1.0">\n  <dict>\n    <key>aps-environment</key>\n    <string>production</string>\n  </dict>\n</plist>`);
    write(manifest, `<activity android:name=".MainActivity" android:exported="true">
      <intent-filter>
        <data android:scheme="thrico"/>
        <data android:scheme="com.pulseplaydigital.thrico"/>
      </intent-filter>
    </activity>
    <activity android:name="com.facebook.react.devsupport.DevSettingsActivity" android:exported="false"/>`);
    const links = { scheme: "acme", domains: [{ label: "Community", host: "community.acme.com" }, { label: "Web", host: "acme.com" }] };
    const payload = prepareBuild(dir, { ...bundle, app: { ...bundle.app, deepLinks: links }, secrets: {} });
    assert.deepEqual(payload.deepLinks, { scheme: "acme", hosts: ["community.acme.com", "acme.com"] });
    applyDeepLinks(dir, payload.deepLinks, { ids: { ios: "com.acme.App", android: "com.acme.app" } });
    assert.equal(JSON.parse(read("app.json")).expo.scheme, "acme");
    // Expo's bundle-ID scheme becomes the app's own ID, so no two apps share a scheme.
    assert.match(read("ios/Thrico/Info.plist"), /<string>acme<\/string>\s*<string>com\.acme\.App<\/string>/);
    const m = read(manifest);
    assert.ok(m.includes(`<data android:scheme="acme"/>`) && !m.includes(`android:scheme="thrico"`));
    assert.ok(m.includes(`<data android:scheme="com.acme.app"/>`) && !m.includes("pulseplaydigital"));
    assert.match(m, /<intent-filter android:autoVerify="true">[\s\S]*android:scheme="https"[\s\S]*android:host="community\.acme\.com"[\s\S]*android:host="acme\.com"[\s\S]*<\/intent-filter>\s*<\/activity>\s*<activity android:name="com\.facebook/);
    const ent = read("ios/Thrico/Thrico.entitlements");
    assert.match(ent, /aps-environment[\s\S]*associated-domains<\/key>\s*<array>\s*<string>applinks:community\.acme\.com<\/string>\s*<string>applinks:acme\.com<\/string>\s*<\/array>\s*<\/dict>/);
    // A second build replaces the domains instead of adding another key.
    applyDeepLinks(dir, { scheme: undefined, hosts: ["x.acme.com"] });
    assert.equal(read("ios/Thrico/Thrico.entitlements").match(/associated-domains/g)!.length, 1);
    // OTA: only app.json changes.
    write("app.json", JSON.stringify({ expo: { scheme: "thrico" } }));
    write(manifest, "untouched");
    applyDeepLinks(dir, payload.deepLinks, { native: false });
    assert.deepEqual([JSON.parse(read("app.json")).expo.scheme, read(manifest)], ["acme", "untouched"]);
    // Nothing set: files keep thrico://.
    applyDeepLinks(dir, { hosts: [] });
    assert.equal(read(manifest), "untouched");
    // No scheme on the dashboard: thrico:// stays, but the bundle-ID scheme is still the app's own.
    write("ios/Thrico/Info.plist", `<key>CFBundleURLSchemes</key>\n\t\t\t<array>\n\t\t\t\t<string>thrico</string>\n\t\t\t\t<string>com.pulseplaydigital.thrico</string>\n\t\t\t</array>`);
    applyDeepLinks(dir, { hosts: [] }, { ids: { ios: "com.other.app" } });
    assert.match(read("ios/Thrico/Info.plist"), /<string>thrico<\/string>\s*<string>com\.other\.app<\/string>/);
    // Thrico's own build, or an ID that can't be a scheme, leaves the file alone.
    write("ios/Thrico/Info.plist", `<key>CFBundleURLSchemes</key>\n\t\t\t<array>\n\t\t\t\t<string>thrico</string>\n\t\t\t\t<string>com.pulseplaydigital.thrico</string>\n\t\t\t</array>`);
    applyDeepLinks(dir, { hosts: [] }, { ids: { ios: "com.pulseplaydigital.thrico", android: "com.my_app" } });
    assert.match(read("ios/Thrico/Info.plist"), /<string>com\.pulseplaydigital\.thrico<\/string>/);
    // Bad values from the API never reach the native files.
    assert.throws(() => prepareBuild(dir, { ...bundle, app: { ...bundle.app, deepLinks: { scheme: "a\"/><x" } }, secrets: {} }), /Invalid URL scheme/);
    assert.throws(() => prepareBuild(dir, { ...bundle, app: { ...bundle.app, deepLinks: { domains: [{ label: "x", host: "a.com\"/>" }] } }, secrets: {} }), /Invalid link domain/);
  }

  // OTA send: always into the app's own Expo project, with the app's token, branded for the app.
  const eas = "npx -y eas-cli@27.2.0";
  const send = { type: "ota-send", requestId: "o1", appId: "ibpc", groupId: "0f1e2d3c-4b5a", target: "app-com-ibpc-dubai", message: "Fix the feed" };
  const app = {
    entityId: "e1", appName: "IBPC Dubai", androidPackageName: "com.ibpc.dubai", iosBundleId: "com.ibpc.dubai",
    branding: { appIcon: "brand/icon.png", logo: "brand/logo.png", primaryColor: "#112233", secondaryColor: "#445566", font: "@expo-google-fonts/inter" },
    android: {}, ios: {}, eas: {}, cdnUrl: `${process.env.THRICO_API_URL}cdn/`,
  };
  const ownProject = { mode: "own", commit: sha, projectId: "bc86f517-0000-4000-8000-000000000000", owner: "thrico_1", slug: "ipbc-dubai", channel: "production", expoToken: "own-tok", app };
  const details = (id: string, body: unknown, status?: number) => (sendDetails[`/worker/ota/sends/${id}`] = { status, body });

  details("o1", { ...ownProject, action: "send" });
  await deliver(send, "o1");
  const ownCmds = commands().filter((c) => !c.startsWith("  env"));
  assert.deepEqual(ownCmds.slice(ownCmds.indexOf("npx -y yarn@1.22.22 install --frozen-lockfile")), [
    "npx -y yarn@1.22.22 install --frozen-lockfile",
    `"packageManager": "yarn@1.22.22"`,
    "npx yarn add @expo-google-fonts/inter", // the brand's font, then its theme, as a store build does
    "node scripts/ci-set-font.js @expo-google-fonts/inter",
    "node scripts/ci-set-theme.js #112233 #445566",
    `${eas} update --channel production --message Fix the feed --platform all --non-interactive --json`,
    "  project thrico_1 ipbc-dubai bc86f517-0000-4000-8000-000000000000 https://u.expo.dev/bc86f517-0000-4000-8000-000000000000 token=own-tok",
    `  branded #112233 @expo-google-fonts/inter ${app.cdnUrl}brand/logo.png logo=PNG package=com.ibpc.dubai keys=false`,
  ]);
  assert.deepEqual(cdnHits.splice(0), ["/cdn/brand/icon.png"]);
  assert.ok(!ownCmds.some((c) => c.includes("republish") || c.includes("channel:create") || c.includes("branch:create")), "nothing copied or created in thrico-mobile's project");
  assert.deepEqual(events(), [{ event: "ota.sent", appId: "ibpc", requestId: "o1", status: "success", groupId: "0f1e2d3c-4b5a" }]);

  details("o2", { ...ownProject, action: "rollback", groupId: "9e8d7c6b-1111" });
  await deliver({ ...send, requestId: "o2" }, "o2");
  const rbCmds = commands();
  assert.ok(rbCmds.includes(`${eas} update:republish --group 9e8d7c6b-1111 --destination-channel production --message Fix the feed --non-interactive --json`));
  assert.ok(rbCmds.some((c) => c.startsWith("  project thrico_1 ipbc-dubai") && c.endsWith("token=own-tok")));
  assert.ok(!rbCmds.some((c) => c.includes("yarn") || c.includes("branded")), "rollback needs no install or branding");
  assert.deepEqual(events(), [{ event: "ota.sent", appId: "ibpc", requestId: "o2", status: "success", groupId: "9e8d7c6b-1111" }]);

  process.env.FAKE_REPUBLISH_FAIL = "1";
  await deliver({ ...send, requestId: "o2" }, "o2b");
  delete process.env.FAKE_REPUBLISH_FAIL;
  commands();
  assert.deepEqual(events(), [{ event: "ota.sent", appId: "ibpc", requestId: "o2", status: "failure", error: "[eas update:republish] Failed with exit code 1" }]);

  details("o5", { ...ownProject, action: "send" });
  process.env.FAKE_GITLEAKS = JSON.stringify([{ RuleID: "aws-access-token", File: "src/api.ts", StartLine: 3 }]);
  await deliver({ ...send, requestId: "o5" }, "o5");
  delete process.env.FAKE_GITLEAKS;
  assert.ok(!commands().some((c) => c.includes("eas-cli")), "a blocked send publishes nothing");
  assert.deepEqual(events(), [{ event: "ota.sent", appId: "ibpc", requestId: "o5", status: "failure", error: "Security scan blocked the build: secret aws-access-token in src/api.ts:3" }]);

  details("o4", { ...ownProject, action: "send", channel: "1.0.229" });
  process.env.FAKE_SEMGREP_FAIL = "1"; // report-only: Semgrep not running doesn't stop a send
  await deliver({ ...send, requestId: "o4" }, "o4");
  delete process.env.FAKE_SEMGREP_FAIL;
  assert.ok(commands().includes(`${eas} update --channel 1.0.229 --message Fix the feed --platform all --non-interactive --json`), "a channel named after a version");
  assert.equal(events()[0].status, "success");
  cdnHits.splice(0);

  details("o3", { error: "This OTA send is not pending" }, 409);
  await deliver({ ...send, requestId: "o3" }, "o3");
  assert.deepEqual([commands(), events()], [[], []], "a send that is no longer pending does nothing");

  // An old backend (shared mode, or no app branding) never gets a plain Thrico bundle sent.
  details("n1", { mode: "shared" });
  details("n2", { ...ownProject, action: "send", app: undefined });
  await deliver({ ...send, requestId: "n1" }, "n1");
  await deliver({ ...send, requestId: "n2" }, "n2");
  // A badly typed Expo field is named, with its value.
  for (const [id, bad] of Object.entries({ f1: { owner: "@thrico_1" }, f2: { slug: "IBPC Dubai" }, f3: { channel: "production " } })) {
    details(id, { ...ownProject, action: "send", ...bad });
    await deliver({ ...send, requestId: id }, id);
  }
  // Bad input never reaches a command; too many deliveries give up with a failure event.
  await deliver({ ...send, requestId: "x; rm -rf /" }, "s3");
  await deliver(send, "s4", 4);
  assert.deepEqual(commands(), []);
  assert.deepEqual(events().map((e) => [e.status, e.error]), [
    ["failure", "The backend is out of date; update thrico-logic"],
    ["failure", "The backend is out of date; update thrico-logic"],
    ["failure", 'Invalid Expo owner "@thrico_1"'],
    ["failure", 'Invalid Expo app slug "IBPC Dubai"'],
    ["failure", 'Invalid OTA channel "production "'],
    ["failure", "Invalid request x; rm -rf /"],
    ["failure", "The build worker gave up after 3 attempts"],
  ]);
  await deliver({ type: "nope" }, "x1");
  assert.deepEqual(deleted.splice(0), ["o1", "o2", "o2b", "o5", "o4", "o3", "n1", "n2", "f1", "f2", "f3", "s3", "s4", "x1"]);

  // Time limit kills the running command and fails the send.
  otaTimeLimit.ms = 200;
  stub("npx", "sleep 5");
  await deliver({ ...send, requestId: "o2" }, "s5");
  const [timedOut] = events();
  assert.equal(timedOut.status, "failure");
  assert.match(timedOut.error, /Timed out after/);
  commands();
  assert.deepEqual(deleted.splice(0), ["s5"]);

  // Heartbeat: while a job runs its message's hold is renewed (short), and it stops once the job ends.
  visibility.heartbeatMs = 50;
  otaTimeLimit.ms = 10_000;
  stub("npx", "sleep 0.4");
  const sqsCalls: { name: string; input: any }[] = [];
  worker.sqs = { send: async (cmd: any) => void sqsCalls.push({ name: cmd.constructor.name, input: cmd.input }) };
  await deliver({ ...send, requestId: "o2" }, "h1");
  const holds = sqsCalls.filter((c) => c.name === "ChangeMessageVisibilityCommand");
  assert.ok(holds.length >= 3, `heartbeat renewed the hold (${holds.length}x)`);
  assert.ok(holds.every((c) => c.input.ReceiptHandle === "h1" && c.input.VisibilityTimeout === visibility.seconds));
  assert.equal(sqsCalls.at(-1)!.name, "DeleteMessageCommand");
  const after = sqsCalls.length;
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(sqsCalls.length, after, "no renewals after the job ended");
  events();
  commands();

  // Play upload: an expired edit is uploaded again (3 tries in all); any other Play error is final.
  playRetry.delayMs = 10;
  const play = { android: { serviceJsonPath: "/k.json", packageName: "com.x" } } as any;
  const playError = (message: string, failures: number) => {
    fs.writeFileSync(`${cmdLog}.fails`, "x".repeat(failures));
    stub("fastlane", `n=$(wc -c < "${cmdLog}.fails"); [ "$n" -eq 0 ] && exit 0
printf '%*s' $((n - 1)) '' > "${cmdLog}.fails"; echo "[!] Google Api Error: Invalid request - ${message}" >&2; exit 1`);
  };
  playError("This edit has expired, please create a new Edit.", 1);
  await uploadAndroid(workDir, play);
  assert.deepEqual(commands(), ["fastlane publish", "fastlane publish"]);
  playError("This edit has expired, please create a new Edit.", 9);
  await assert.rejects(uploadAndroid(workDir, play), /exit code 1/);
  assert.equal(commands().length, 3);
  playError("Version code 18 has already been used.", 9);
  await assert.rejects(uploadAndroid(workDir, play), /exit code 1/);
  assert.equal(commands().length, 1);

  // Android adaptive icon: the whole icon sits in the visible middle 72/108, with its edge colour around it.
  const iconDir = fs.mkdtempSync(path.join(os.tmpdir(), "icon-check-"));
  const iconFile = path.join(iconDir, "icon.png");
  const square = await sharp({ create: { width: 240, height: 240, channels: 3, background: "#00f" } }).png().toBuffer();
  await sharp({ create: { width: 480, height: 480, channels: 3, background: "#f00" } })
    .composite([{ input: square, left: 0, top: 0 }]).png().toFile(iconFile);
  await AssetGenerator.generateIcons(iconFile, iconDir);
  const foreground = await sharp(path.join(iconDir, "android/app/src/main/res/mipmap-xxxhdpi/ic_launcher_foreground.png"))
    .removeAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([foreground.info.width, foreground.info.height], [432, 432]);
  const pixel = (x: number, y: number) => [...foreground.data.subarray((y * 432 + x) * 3, (y * 432 + x) * 3 + 3)];
  assert.deepEqual(pixel(0, 0), [0, 0, 255]);
  assert.deepEqual(pixel(200, 200), [0, 0, 255]);
  assert.deepEqual(pixel(232, 232), [255, 0, 0]);
  assert.deepEqual(pixel(431, 431), [255, 0, 0]);
  fs.rmSync(iconDir, { recursive: true, force: true });

  fs.rmSync(workDir, { recursive: true, force: true });
  server.close();
  console.log("worker.check: ok");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
