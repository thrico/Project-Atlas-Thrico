import fs from 'fs';
import path from 'path';
import xml2js from 'xml2js';
import sharp from 'sharp';
import { MobilePublishPayload } from '../types';

/** EAS channel and branch for a white-label app, from its native id (same as otaTarget in @thrico/database). */
export const otaTarget = (nativeId?: string): string => {
  if (!nativeId) throw new Error('An Android package name or iOS bundle ID is required to set the OTA channel');
  return `app-${nativeId.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
};

/** Replace one OTA setting in a file; fail the build if it isn't there (the app would follow Thrico's own updates). */
const setOtaSetting = (file: string, pattern: RegExp, value: string) => {
  const content = fs.readFileSync(file, 'utf8');
  if (!pattern.test(content)) throw new Error(`OTA setting not found in ${file}`);
  fs.writeFileSync(file, content.replace(pattern, `$1${value}$2`));
};

/** Put the app's own Expo project in app.json (store builds and OTA sends), instead of Thrico's. */
export function pointAtProject(dir: string, d: NonNullable<MobilePublishPayload['expo']>) {
  const p = path.join(dir, 'app.json');
  const json = JSON.parse(fs.readFileSync(p, 'utf8'));
  const expo = (json.expo ??= {});
  if (d.owner) expo.owner = d.owner;
  if (d.slug) expo.slug = d.slug;
  expo.extra = { ...expo.extra, eas: { ...expo.extra?.eas, projectId: d.projectId } };
  expo.updates = {
    ...expo.updates,
    url: `https://u.expo.dev/${d.projectId}`,
    requestHeaders: { ...expo.updates?.requestHeaders, 'expo-channel-name': d.channel },
  };
  fs.writeFileSync(p, JSON.stringify(json, null, 2));
}

const THRICO_ID = 'com.pulseplaydigital.thrico';

/** Replace with `pattern`'s groups kept; fail the build when it isn't there rather than ship thrico://. */
const replaceIn = (file: string, pattern: RegExp, replacement: string, what: string) => {
  const content = fs.readFileSync(file, 'utf8');
  if (!pattern.test(content)) throw new Error(`${what} not found in ${file}`);
  fs.writeFileSync(file, content.replace(pattern, replacement));
};

/**
 * The app's own URL scheme and link domains. app.json always (the JS bundle reads the scheme, OTA too);
 * Info.plist, entitlements and the manifest only for store builds.
 */
export function applyDeepLinks(
  dir: string,
  links: MobilePublishPayload['deepLinks'],
  { native = true, ids = {} as { ios?: string; android?: string } } = {}
) {
  const { scheme, hosts } = links;
  if (scheme) {
    const p = path.join(dir, 'app.json');
    const json = JSON.parse(fs.readFileSync(p, 'utf8'));
    (json.expo ??= {}).scheme = scheme;
    fs.writeFileSync(p, JSON.stringify(json, null, 2));
  }
  if (!native) return;
  const manifest = path.join(dir, 'android', 'app', 'src', 'main', 'AndroidManifest.xml');
  if (scheme) {
    replaceIn(path.join(dir, 'ios', 'Thrico', 'Info.plist'), /(<key>CFBundleURLSchemes<\/key>\s*<array>\s*<string>)thrico(<\/string>)/, `$1${scheme}$2`, 'The thrico URL scheme');
    replaceIn(manifest, /(<data android:scheme=")thrico("\/>)/, `$1${scheme}$2`, 'The thrico URL scheme');
  }
  // Expo also registers the bundle ID / package as a scheme. Left as Thrico's, every app would share
  // com.pulseplaydigital.thrico://, so it becomes the app's own ID (always unique; no dashboard setting needed).
  const ID_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*$/;
  const ownId = (file: string, pattern: RegExp, id: string | undefined) => {
    if (!id || id === THRICO_ID || !ID_SCHEME.test(id) || !fs.existsSync(file)) return;
    const content = fs.readFileSync(file, 'utf8');
    if (pattern.test(content)) fs.writeFileSync(file, content.replace(pattern, `$1${id}$2`));
  };
  ownId(path.join(dir, 'ios', 'Thrico', 'Info.plist'), /(<key>CFBundleURLSchemes<\/key>\s*<array>[\s\S]*?<string>)com\.pulseplaydigital\.thrico(<\/string>)/, ids.ios);
  ownId(manifest, /(<data android:scheme=")com\.pulseplaydigital\.thrico("\/>)/, ids.android);
  if (hosts.length) {
    const data = hosts.map((h) => `\n        <data android:host="${h}"/>`).join('');
    // Verified https links open the app instead of the browser; each host serves /.well-known/assetlinks.json.
    replaceIn(
      manifest,
      /(<activity android:name="\.MainActivity"[\s\S]*?)(\n\s*<\/activity>)/,
      `$1\n      <intent-filter android:autoVerify="true">\n        <action android:name="android.intent.action.VIEW"/>\n        <category android:name="android.intent.category.DEFAULT"/>\n        <category android:name="android.intent.category.BROWSABLE"/>\n        <data android:scheme="https"/>${data}\n      </intent-filter>$2`,
      'MainActivity'
    );
    const entitlements = path.join(dir, 'ios', 'Thrico', 'Thrico.entitlements');
    const domains = `<key>com.apple.developer.associated-domains</key>\n    <array>${hosts.map((h) => `\n      <string>applinks:${h}</string>`).join('')}\n    </array>`;
    const content = fs.readFileSync(entitlements, 'utf8');
    const existing = /<key>com\.apple\.developer\.associated-domains<\/key>\s*<array>[\s\S]*?<\/array>/;
    if (existing.test(content)) fs.writeFileSync(entitlements, content.replace(existing, domains));
    else replaceIn(entitlements, /(\n\s*<\/dict>\s*<\/plist>)/, `\n    ${domains}$1`, 'The entitlements dict');
  }
  console.log(`Deep links: scheme ${scheme ?? 'thrico (not set)'}, domains ${hosts.join(', ') || 'none'}`);
}

export class BrandingEngine {
  /** `native: false` (OTA sends) changes only what the JS bundle reads; native files are left alone. */
  static async applyBranding(workingDir: string, payload: MobilePublishPayload, { native = true } = {}) {
    console.log(`Applying branding for ${payload.app.name}...`);

    // 1. Android - Update App Name in strings.xml
    const androidStringsPath = path.join(workingDir, 'android', 'app', 'src', 'main', 'res', 'values', 'strings.xml');
    if (native && fs.existsSync(androidStringsPath)) {
      const xmlString = fs.readFileSync(androidStringsPath, 'utf8');
      const parser = new xml2js.Parser();
      const builder = new xml2js.Builder();
      const result = await parser.parseStringPromise(xmlString);

      if (result.resources && result.resources.string) {
        for (const str of result.resources.string) {
          if (str.$ && str.$.name === 'app_name') {
            str._ = payload.app.name;
          }
        }
      }
      fs.writeFileSync(androidStringsPath, builder.buildObject(result));
      console.log('Updated Android app name');
    }

    // 2. iOS - Update App Name and Version in Info.plist (Simulated via naive replacement for POC)
    const iosInfoPlistPath = path.join(workingDir, 'ios', 'Thrico', 'Info.plist');
    if (native && fs.existsSync(iosInfoPlistPath)) {
      let plistContent = fs.readFileSync(iosInfoPlistPath, 'utf8');

      // Update App Name
      const nameRegex = /<key>CFBundleDisplayName<\/key>\s*<string>.*?<\/string>/;
      plistContent = plistContent.replace(nameRegex, `<key>CFBundleDisplayName</key>\n\t<string>${payload.app.name}</string>`);

      // Update Version Name
      const vName = payload.ios?.version || payload.app.version;
      const vCode = payload.ios?.buildNumber || payload.app.buildNumber;

      const versionRegex = /<key>CFBundleShortVersionString<\/key>\s*<string>.*?<\/string>/;
      plistContent = plistContent.replace(versionRegex, `<key>CFBundleShortVersionString</key>\n\t<string>${vName}</string>`);

      // Update Build Number
      const buildRegex = /<key>CFBundleVersion<\/key>\s*<string>.*?<\/string>/;
      plistContent = plistContent.replace(buildRegex, `<key>CFBundleVersion</key>\n\t<string>${vCode}</string>`);

      // Update hardcoded permission names
      plistContent = plistContent.replace(/Thrico needs/g, `${payload.app.name} needs`);

      fs.writeFileSync(iosInfoPlistPath, plistContent);
      console.log(`Updated iOS app name to ${payload.app.name}, version ${vName} (${vCode})`);
    }

    // 3. Inject colors (simulate creating a branding.json or theme.json for RN)
    const themePath = path.join(workingDir, 'src', 'theme', 'branding.json');
    if (fs.existsSync(path.dirname(themePath)) || true) {
      fs.mkdirSync(path.dirname(themePath), { recursive: true });
      fs.writeFileSync(themePath, JSON.stringify(payload.branding, null, 2));
      console.log('Updated app color theme');
    }

    // 4. Update iOS Bundle ID in project.pbxproj
    const pbxprojPath = path.join(workingDir, 'ios', 'Thrico.xcodeproj', 'project.pbxproj');
    if (native && fs.existsSync(pbxprojPath)) {
      let pbxprojContent = fs.readFileSync(pbxprojPath, 'utf8');
      const bundleIdRegex = /PRODUCT_BUNDLE_IDENTIFIER\s*=\s*[^;]+;/g;
      pbxprojContent = pbxprojContent.replace(bundleIdRegex, `PRODUCT_BUNDLE_IDENTIFIER = ${payload.ios.bundleId};`);
      fs.writeFileSync(pbxprojPath, pbxprojContent);
      console.log('Updated iOS Bundle ID');
    }

    // Sanitize Android package name to ensure it is a valid Java package (no hyphens)
    const sanitizedPackageName = payload.android.packageName.replace(/-/g, '_');

    // 5. Update Android applicationId, versionCode, and versionName in app/build.gradle
    const androidBuildGradlePath = path.join(workingDir, 'android', 'app', 'build.gradle');
    if (native && fs.existsSync(androidBuildGradlePath)) {
      let gradleContent = fs.readFileSync(androidBuildGradlePath, 'utf8');

      const appIdRegex = /applicationId\s+["'][^"']+["']/g;
      gradleContent = gradleContent.replace(appIdRegex, `applicationId "${sanitizedPackageName}"`);

      const vName = payload.android?.versionName || payload.app.version;
      const vCode = payload.android?.versionCode || payload.app.buildNumber;

      const vNameRegex = /versionName\s+["'][^"']+["']/g;
      gradleContent = gradleContent.replace(vNameRegex, `versionName "${vName}"`);

      const vCodeRegex = /versionCode\s+\d+/g;
      gradleContent = gradleContent.replace(vCodeRegex, `versionCode ${vCode}`);

      fs.writeFileSync(androidBuildGradlePath, gradleContent);
      console.log(`Updated Android applicationId, versionName (${vName}) and versionCode (${vCode})`);
    }

    // 6. Patch google-services.json to prevent build failures due to package name mismatch
    const googleServicesPath = path.join(workingDir, 'android', 'app', 'google-services.json');
    if (native && fs.existsSync(googleServicesPath)) {
      try {
        const gsContent = fs.readFileSync(googleServicesPath, 'utf8');
        const gsJson = JSON.parse(gsContent);
        if (gsJson.client && gsJson.client.length > 0 && gsJson.client[0].client_info) {
          gsJson.client[0].client_info.android_client_info.package_name = sanitizedPackageName;
          fs.writeFileSync(googleServicesPath, JSON.stringify(gsJson, null, 2));
          console.log('Updated Android google-services.json package name');
        }
      } catch (e) {
        console.error('Failed to parse or update google-services.json', e);
      }
    }

    // 7. Overwrite in-app assets (assets/logo.png AND assets/images/logo.png)
    const rootLogoPath = path.join(workingDir, 'logo.png');

    if (fs.existsSync(rootLogoPath)) {
      const inAppLogoDir1 = path.join(workingDir, 'assets');
      const inAppLogoDir2 = path.join(workingDir, 'assets', 'images');

      if (!fs.existsSync(inAppLogoDir1)) fs.mkdirSync(inAppLogoDir1, { recursive: true });
      if (!fs.existsSync(inAppLogoDir2)) fs.mkdirSync(inAppLogoDir2, { recursive: true });

      // Use sharp to convert WebP/mismatched format to a true PNG to prevent AAPT compilation errors
      await sharp(rootLogoPath)
        .png()
        .toFile(path.join(inAppLogoDir1, 'logo.png'));

      await sharp(rootLogoPath)
        .png()
        .toFile(path.join(inAppLogoDir2, 'logo.png'));

      console.log('Updated in-app assets/logo.png and assets/images/logo.png (converted to true PNG)');
    }

    // 8. Inject Environment Variables into .env
    const envPath = path.join(workingDir, '.env');
    // App-wide settings come from the worker's environment (see .env.example), never from source.
    const required = (name: string) => {
      const value = process.env[name];
      if (!value) throw new Error(`Missing ${name} in the build worker's environment`);
      return value;
    };
    const envVars = [
      `EXPO_PUBLIC_GOOGLE_MAPS_API_KEY="${required('APP_GOOGLE_MAPS_API_KEY')}"`,
      `EXPO_PUBLIC_SENTRY_DSN=${process.env.APP_SENTRY_DSN ?? ''}`,
      `EXPO_PUBLIC_API_URL=${required('APP_API_URL')}`,
      `EXPO_PUBLIC_WS_URL=${required('APP_WS_URL')}`,
      'EXPO_PUBLIC_APP_TYPE=custom',
      `EXPO_PUBLIC_ENTITY_ID="${payload.android?.packageName}"`,

      `EXPO_PUBLIC_PACKAGE="${payload.android?.packageName}"`
    ].join('\n');

    if (fs.existsSync(envPath)) {
      fs.appendFileSync(envPath, '\n' + envVars + '\n');
    } else {
      fs.writeFileSync(envPath, envVars + '\n');
    }
    console.log('Injected environment variables into .env');

    // 9. Deep links: the app's own scheme and link domains (app.json for OTA too).
    applyDeepLinks(workingDir, payload.deepLinks, {
      native,
      ids: { ios: payload.ios?.bundleId, android: sanitizedPackageName },
    });

    // 10. OTA: the app follows its own Expo project and channel, where the dashboard's Send publishes.
    //    Without a project it gets a channel of its own in Thrico's, so Thrico's updates never reach it.
    if (!native) return;
    const channel = payload.expo?.channel ?? otaTarget(payload.android?.packageName || payload.ios?.bundleId);
    const manifestPath = path.join(workingDir, 'android', 'app', 'src', 'main', 'AndroidManifest.xml');
    const expoPlistPath = path.join(workingDir, 'ios', 'Thrico', 'Supporting', 'Expo.plist');
    setOtaSetting(manifestPath, /(&quot;expo-channel-name&quot;:&quot;)[^&]*(&quot;)/, channel);
    setOtaSetting(expoPlistPath, /(<key>expo-channel-name<\/key>\s*<string>)[^<]*(<\/string>)/, channel);
    if (payload.expo) {
      pointAtProject(workingDir, payload.expo);
      const url = `https://u.expo.dev/${payload.expo.projectId}`;
      setOtaSetting(manifestPath, /(android:name="expo\.modules\.updates\.EXPO_UPDATE_URL" android:value=")[^"]*(")/, url);
      setOtaSetting(expoPlistPath, /(<key>EXUpdatesURL<\/key>\s*<string>)[^<]*(<\/string>)/, url);
    }
    console.log(`Set OTA channel to ${channel} in ${payload.expo ? `Expo project ${payload.expo.projectId}` : "Thrico's Expo project (the app has none set)"}`);
  }
}
