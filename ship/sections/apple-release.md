<!-- AUTO-GENERATED from apple-release.md.tmpl — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->
# Apple App Store release

<!-- Ported from time-attack/gstack (GStack 2) APPLE-RELEASE.md. Portions
     copyright (c) 2026 Sina Matian, time-attack/gstack, MIT. -->

For an App Store or TestFlight release of an Apple app. Work from the branch the user is on, the base branch included. `/gstack-ship`'s steps apply only if they also want code landed.

Use fastlane for all of it (`brew install fastlane` when it's missing): `produce` (app record), `cert` and `sigh` (signing), `gym` (archive), `pilot` (TestFlight), `deliver` (listing and submission). Only the archive and the upload need a Mac. Elsewhere, run those two on a macOS CI runner with the upload key as a CI secret.

## Ask once, before you start

In one question:

1. A paid Apple Developer Program membership (US$99 a year). Without one, stop: there is no TestFlight and no App Store.
2. Permission to upload, and to submit for review if they want that.
3. For a new app: free or paid, and the price. Never choose this yourself.
4. A phone number for App Review. Take name and email from the Apple ID.
5. Sign-in: the user runs `fastlane spaceauth -u <apple-id>` themselves, so the password and code go only to Apple. Skip it when `~/.gstack/apple/api-key.json` exists and the app already has its record.

Save the answers with `gstack-decision-log` (scope `repo`) and look there first next time (`gstack-decision-search --scope repo --query "<topic>"`). Ask again only about a missing icon or missing screenshots: the user's own files, simulator captures framed with `frameit`, or an installed screenshot skill.

## Check before you archive

- The tests pass, and the working tree is clean.
- A development team is set. The build number is higher than every uploaded build of this version.
- `xcodebuild -resolvePackageDependencies` succeeds.
- The app has a 1024 pt icon, a launch screen, a usage text for each protected API, its privacy manifests and `ITSAppUsesNonExemptEncryption`.

## The upload key

Apple's upload tool needs an API key, not the web session. Make it yourself from the signed-in session, after `produce` made the app record. Don't ask the user for an app-specific password. With fastlane's spaceship (`Spaceship::Tunes.login`):

1. `POST https://appstoreconnect.apple.com/iris/v1/apiKeys` with `{data:{type:"apiKeys",attributes:{nickname:"gstack-upload",allAppsVisible:false,roles:["APP_MANAGER"],keyType:"PUBLIC_API"},relationships:{apps:{data:[{type:"apps",id:"<app id>"}]}}}}`. Keep it limited to this one app; without the `apps` part, uploads fail.
2. `GET .../iris/v1/apiKeys/<id>?fields[apiKeys]=privateKey` works once. Base64-decode it into `~/.appstoreconnect/private_keys/AuthKey_<id>.p8`, mode 0600. The issuer ID is `provider.publicProviderId` from `GET https://appstoreconnect.apple.com/olympus/v1/session`.
3. Save key ID, issuer ID and key as fastlane's JSON in `~/.gstack/apple/api-key.json`, mode 0600, and pass it as `api_key_path`. For another app, add that app to the key's `apps` (`PATCH .../iris/v1/apiKeys/<id>`).

Never print, commit or pass as an argument any password, session or key. If Apple refuses the key because the Apple ID isn't Admin or Account Holder, the user can make an app-specific password and enter it into fastlane's own prompt.

## Upload and submit

An upload or a submission can't be taken back, so never do one twice.

1. Build the signed `.ipa` with `gym`.
2. Before `pilot` or `deliver`, look in App Store Connect for this build, and in `$GSTACK_STATE_ROOT/projects/$SLUG/apple-effects.log` for `appstore.upload.<bundle-id>.<build>`. If either has it, don't upload it again. Otherwise append that line, then upload.
3. Set a price with `POST /v1/appPriceSchedules`; fastlane's `price_tier` is broken. `deliver` sends the description, the screenshots and the build.
4. Submit only with the user's permission, in the same way as step 2, with `appstore.submit.<bundle-id>.<version>`.

A 401, a 403 or an expired session is a sign-in problem: ask the user to sign in again. Any other error is about the listing or the build: read it, fix that and retry.

A paid app also needs Apple's Paid Apps agreement with bank and tax details. Only the user can sign it, in App Store Connect.

## Finish

Say what was uploaded or submitted, and that App Review usually takes a day or two. If you made a key, add: "This created an App Store Connect key (`gstack-upload`, for this app only). Remove it under Users and Access, Integrations, or delete `~/.gstack/apple/api-key.json`."
