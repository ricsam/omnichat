# Publishing the Android app on Google Play

The official Android app is `io.github.ricsam.omnichat`, built with Firebase Cloud Messaging and the official [push relay](push.md#the-push-relay). Organizations that manage Android work profiles (Android Enterprise, e.g. Microsoft Intune) approve the public Google Play app in managed Google Play and assign it to their users; they need no build of their own.

The developer account is a personal one created after November 2023, so Google requires a **closed test with at least 12 testers, opted in for 14 days in a row**, before it grants access to production.

## What lives where

| What                           | Where                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Store listing texts and images | [`mobile/android/fastlane/metadata/android/en-US/`](../mobile/android/fastlane/metadata/android/en-US/) (fastlane layout: title, short and full description, release notes per `versionCode` in `changelogs/`, icon, feature graphic, phone screenshots)                                                                                          |
| Privacy policy                 | [privacy.md](privacy.md), published at `https://media.omnichat.fyi/privacy.html` (see below)                                                                                                                                                                                                                                                      |
| Upload key                     | account secret `OMNICHAT_ANDROID_UPLOAD_KEYSTORE` (base64 PKCS12, alias `upload`) and `OMNICHAT_ANDROID_UPLOAD_KEYSTORE_PASSWORD`. Google Play App Signing holds the app signing key. Certificate SHA-256 `CB:F9:BE:2C:9B:E6:DB:2B:0A:DB:BF:DB:A6:37:8A:3E:B6:5D:5A:79:1B:02:20:DC:B5:01:82:69:4B:55:B9:E5`                                       |
| Firebase client config         | account secret `OMNICHAT_ANDROID_GOOGLE_SERVICES` (Firebase project `omnichat-22afe`)                                                                                                                                                                                                                                                             |
| Review server                  | `https://omnichat-staging.r5d.app` (workspace "Northwind" with fictional members), review account `review@omnichat-staging.r5d.app`, password in `OMNICHAT_STAGING_REVIEW_PASSWORD`. Huddles use the LiveKit Cloud project `omnichat-staging` (`OMNICHAT_STAGING_LIVEKIT`). Keep staging and the account available while Google reviews a release |
| Contact                        | `support@omnichat.fyi` (RoutedMail inbox "Omnichat")                                                                                                                                                                                                                                                                                              |

## The privacy policy and the demo video

`media.omnichat.fyi` serves the Cloudflare R2 bucket `omnichat-media` (public through that custom domain only, no `r2.dev` address, no listing, and a `robots.txt` that asks search engines to stay away). It holds `privacy.html` with its font and icon, and the huddle demo video under an unguessable name, which is in the account variable `OMNICHAT_PLAY_FGS_VIDEO_URL` and should stay out of this repository.

To change the policy, edit [privacy.md](privacy.md), render it to HTML in the same style and upload `privacy.html` over the old one in the bucket (Cloudflare dashboard → R2 → `omnichat-media` → Upload). Keep the contact address between `<!--email_off-->` and `<!--/email_off-->`: the zone's email obfuscation otherwise replaces it with a script, and readers without JavaScript see no address. Update the date at the top of the policy.

## Build a release

Raise `versionCode` in [`app/build.gradle.kts`](../mobile/android/app/build.gradle.kts) for every upload, on any track, and set `versionName`. Add `changelogs/<versionCode>.txt` (at most 500 characters). Then, with JDK 17 and Android SDK Platform 36:

```sh
cd mobile/android
cp "$OMNICHAT_ANDROID_GOOGLE_SERVICES" app/google-services.json
base64 -d "$OMNICHAT_ANDROID_UPLOAD_KEYSTORE" > /path/outside/the/repo/upload.p12
export ORG_GRADLE_PROJECT_releaseKeystorePassword="$(cat "$OMNICHAT_ANDROID_UPLOAD_KEYSTORE_PASSWORD")"
./gradlew -PwithFcm=true -PpushRelayUrl=https://push.omnichat.fyi \
  -PpushRelayKey=1:BP_HqEVT_f5_XYSfrTIzOCjuYEr02MtQVZUDP_yFqlmP_pCvCvSjvLxGxX7Nv6-fnW5fG7YDn4Pf8ATlgeBuSJs \
  -PcompressNativeLibs=false -PreleaseKeystore=/path/outside/the/repo/upload.p12 \
  clean testReleaseUnitTest lintRelease bundleRelease
```

The bundle is `app/build/outputs/bundle/release/app-release.aab`. Delete the decoded keystore and `google-services.json` afterwards. Check it before uploading:

```sh
jarsigner -verify -certs app-release.aab   # signed by CN=Omnichat Android upload key
java -jar bundletool.jar dump manifest --bundle app-release.aab | grep -E 'versionCode|targetSdkVersion|extractNativeLibs'
```

To try it on a device, `bundletool build-apks --connected-device` and `install-apks` install the same split APKs Google Play would deliver. Version 1.0.0 (1) was tested that way on an Android 16 emulator with Google Play services against staging: sign-in, conversations, threads, predictive back, push through the relay, a ring answered from the lock screen, a LiveKit Cloud huddle with its ongoing call notification, and leaving.

## One-time setup in Play Console

1. **Create the app:** name "Omnichat – Team Chat", default language English (United States), App, Free. Accept the declarations.
2. **App signing:** keep Google-generated app signing (the default for a new app). The first upload registers the upload key.
3. **Store listing:** paste the texts and upload the images from the metadata folder. Category **Business**; contact email `support@omnichat.fyi`; website `https://github.com/ricsam/omnichat`; privacy policy URL as above.
4. **App content:** answer the forms below.

### App content answers

| Form                           | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Privacy policy                 | `https://media.omnichat.fyi/privacy.html`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| App access                     | All or some functionality is restricted. Instructions: "Omnichat connects to a self-hosted team server. On the first screen enter `https://omnichat-staging.r5d.app`, tap Continue and sign in with the email and password below. The demo workspace has channels and direct messages with fictional members. Huddles (audio calls) are in each conversation's menu: Start huddle." Credentials: `review@omnichat-staging.r5d.app` and the password from `OMNICHAT_STAGING_REVIEW_PASSWORD`                                                                                                                                                 |
| Ads                            | No ads                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Content rating                 | Fill in the questionnaire as a communication app: users can communicate with each other (yes), no user-generated content shared publicly outside the team, no location sharing, no purchases, no unrestricted web browsing                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Target audience                | 18 and over; not designed for children                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| News app                       | No                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Data safety                    | See below                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Government app                 | No                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Financial features             | None                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Health                         | No                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Foreground service permissions | `FOREGROUND_SERVICE_PHONE_CALL` and `FOREGROUND_SERVICE_MICROPHONE`, both for the huddle call: "Huddles are voice calls between members of the team's Omnichat server. When the user starts, joins or answers a huddle, the app runs a foreground service of type phoneCall and microphone, so the call audio continues with the screen off or the app in the background. The service shows an ongoing call notification with Hang up and Mute, and stops when the user leaves the huddle." Video: the huddle demo (ring, answer, background, notification, leave), its unlisted link in the account variable `OMNICHAT_PLAY_FGS_VIDEO_URL` |
| Full-screen intent             | Calling: "A new huddle in a direct message rings the phone like an incoming call for up to 30 seconds, with Answer and Decline, also on the lock screen."                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

### Data safety

Data goes to the server the user enters, and for notifications through Google and the relay. Nothing is sold; the publisher has no analytics.

| Data type                                                 | Collected                                  | Shared | Ephemeral | Required                              | Purpose                               |
| --------------------------------------------------------- | ------------------------------------------ | ------ | --------- | ------------------------------------- | ------------------------------------- |
| Personal info: name, email address, user IDs              | Yes (to the user's server)                 | No     | No        | Required                              | App functionality, account management |
| Messages: other in-app messages                           | Yes (to the user's server)                 | No     | No        | Required                              | App functionality                     |
| Audio: voice or sound recordings (live huddle audio)      | Yes (to the server's LiveKit)              | No     | Yes       | Optional                              | App functionality                     |
| Device or other IDs (FCM token, Firebase installation ID) | Yes (Google, the relay, the user's server) | No     | No        | Optional (only with notifications on) | App functionality                     |

Security practices: data is encrypted in transit. Account creation: the app doesn't let users create accounts (administrators, or the organization's single sign-on when the operator allows it, create them on the server); deletion is up to the server's operator, and the phone's data goes with sign-out or uninstalling.

## Testing and release

1. **Internal testing** (optional): upload the bundle to the internal track and install it from Play on a test phone to check delivery from Play (split APKs, Play App Signing) before the closed test.
2. **Closed testing:** create a track, add at least 12 testers (an email list or a Google Group) and share the opt-in link. Testers need an Android phone and a Google account; they keep the app installed and use it now and then for 14 days. Work profiles can't join: managed Google Play offers closed tracks only after a production release.
3. **Apply for production access** in the Dashboard after 14 days, describing the test and what changed. Google usually answers within a week.
4. **Production:** create the release from the tested bundle, roll out (a staged rollout is fine) and wait for review.

## After launch: managed work profiles

In Microsoft Intune: Apps → All Apps → Create → Android / Store app / Managed Google Play app → search "Omnichat" → Select → Sync, then assign it as Required (or Available) to an Entra group. It installs in the work profile without asking the user. Users enter their server address, such as the organization's Omnichat origin, and sign in with single sign-on. Push works through the relay when the server has it on (the default).

## Every year

Google raises the required target API level each August. Before the deadline, raise `compileSdk` and `targetSdk`, review that Android version's behavior changes, and test again on an emulator or phone.
