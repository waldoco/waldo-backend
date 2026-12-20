# Passkeys

People can sign in to the app with a passkey as well as the email code, Apple or Google: Face ID or Touch ID on an iPhone, a fingerprint or the screen lock on Android. It is always an option, never the only way in. Contract: `packages/contracts/src/app/passkeys.ts`. Routes: `packages/runtime/src/channels/app-passkeys.ts`. Storage: migration `20261220090000_waldo_passkeys.sql`.

## What it keeps

The phone keeps the private key and unlocks it with the face or fingerprint, which never leave the phone. Waldo's directory keeps, per passkey:

- the credential id and public key
- its use counter and transports
- whether the phone syncs it
- the owner's label
- when it was made and last used

Waldo also keeps one random user handle per owner. All of it goes when the account is deleted.

## Switches

In `WALDO_SWITCHES` (`packages/runtime/wrangler.jsonc`):

| Switch | Production | Staging |
|---|---|---|
| `APP_PASSKEYS` | `0` | `1` |
| `WALDO_PASSKEY_RP_ID` | | `heywaldo.in` |
| `WALDO_PASSKEY_ORIGINS` | | `https://heywaldo.in,android:apk-key-hash:-sYXRdwJA3hvue3mKpYrOZ9zSPC7b4mbgzJmdZEDO5w` |

The origins are what each app's answer says it came from:

- **iPhone:** `https://heywaldo.in`.
- **Android:** `android:apk-key-hash:` followed by the base64url SHA-256 of the key the APK is signed with.

The one listed now is the Expo debug key (`FA:C6:17:45:…:3B:9C`), which the tester APKs and test-worker APKs carry. When release builds get their own key, add its hash to the list and its fingerprint to `assetlinks.json` below.

Every environment shares the domain `heywaldo.in`, but each keeps its own passkeys. A passkey made on staging doesn't sign in to production. Outside production the phone shows the account as `email (staging)`, so the two can be told apart. Test workers share staging's database, so staging passkeys sign in there too.

## The two files on heywaldo.in

iOS and Android only make or use a passkey for `heywaldo.in` once the site says the app may. Both files must be served:

- **Address:** at `https://heywaldo.in/.well-known/<name>`.
- **No redirect:** the apex redirects to www today, and that redirect must skip `/.well-known/`.
- **Content type:** `application/json`.

Both are public by design.

`/.well-known/apple-app-site-association` (no file extension):

```json
{ "webcredentials": { "apps": ["6R4AN5XP86.com.heywaldo.app"] } }
```

`/.well-known/assetlinks.json`:

```json
[
  {
    "relation": ["delegate_permission/common.get_login_creds"],
    "target": {
      "namespace": "android_app",
      "package_name": "com.heywaldo.app",
      "sha256_cert_fingerprints": ["FA:C6:17:45:DC:09:03:78:6F:B9:ED:E6:2A:96:2B:39:9F:73:48:F0:BB:6F:89:9B:83:32:66:75:91:03:3B:9C"]
    }
  },
  {
    "relation": ["delegate_permission/common.get_login_creds"],
    "target": {
      "namespace": "android_app",
      "package_name": "com.heywaldo.app.test.ashish",
      "sha256_cert_fingerprints": ["FA:C6:17:45:DC:09:03:78:6F:B9:ED:E6:2A:96:2B:39:9F:73:48:F0:BB:6F:89:9B:83:32:66:75:91:03:3B:9C"]
    }
  },
  {
    "relation": ["delegate_permission/common.get_login_creds"],
    "target": {
      "namespace": "android_app",
      "package_name": "com.heywaldo.app.test.shivansh",
      "sha256_cert_fingerprints": ["FA:C6:17:45:DC:09:03:78:6F:B9:ED:E6:2A:96:2B:39:9F:73:48:F0:BB:6F:89:9B:83:32:66:75:91:03:3B:9C"]
    }
  }
]
```

The iPhone app also needs the Associated Domains capability with `webcredentials:heywaldo.in` (in the app's entitlements). Apple reads the file through its own CDN, so a change can take a while to reach phones. A development build can bypass the CDN with `webcredentials:heywaldo.in?mode=developer`, once Developer Mode is on under Settings → Developer → Associated Domains Development.

Check both files once they're live:

```sh
curl -sI https://heywaldo.in/.well-known/apple-app-site-association   # 200, application/json, no redirect
curl -s  https://heywaldo.in/.well-known/assetlinks.json
curl -s "https://digitalassetlinks.googleapis.com/v1/statements:list?source.web.site=https://heywaldo.in&relation=delegate_permission/common.get_login_creds"
```

## Rollback

- **Turn it off:** set `APP_PASSKEYS` to `0` and deploy the Worker. Every route answers 404, and the app stops offering passkeys.
- **Remove the data:** `supabase/rollback/20261220090000_waldo_passkeys.down.sql` drops the tables and functions, and every stored passkey with them.

Other sign-ins are untouched either way.
