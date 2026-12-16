# Publishing the Android app on Google Play

The official Android app is `io.github.ricsam.omnichat`, built with Firebase Cloud Messaging and the official [push relay](push.md#the-push-relay). Organizations that manage Android work profiles (Android Enterprise, e.g. Microsoft Intune) approve the public Google Play app in managed Google Play and assign it to their users; they need no build of their own. To publish a build of your own, use your own application ID, signing key, Firebase project and listing.

The developer account is a personal one created after November 2023, so Google requires a **closed test with at least 12 testers, opted in for 14 days in a row**, before it grants access to production.

## What lives where

The publisher keeps the official build's credentials, review server and account in private operator notes, outside this repository.

| What                           | Where                                                                                                                                                                                                                                                    |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Store listing texts and images | [`mobile/android/fastlane/metadata/android/en-US/`](../mobile/android/fastlane/metadata/android/en-US/) (fastlane layout: title, short and full description, release notes per `versionCode` in `changelogs/`, icon, feature graphic, phone screenshots) |
| Privacy policy                 | [privacy.md](privacy.md), published at `https://media.omnichat.fyi/privacy.html` (see below)                                                                                                                                                             |
| Upload key                     | A PKCS12 keystore with the alias `upload`, and its password, kept outside the repository. Google Play App Signing holds the app signing key.                                                                                                             |
| Firebase client config         | The Firebase project's `google-services.json` for the app, kept outside the repository and copied in only for the build                                                                                                                                  |
| Review server                  | An Omnichat server that Google's reviewers can reach, with a demo workspace of fictional members, a review account and huddles. Keep the server and the account available while Google reviews a release                                                 |
| Contact                        | `support@omnichat.fyi`                                                                                                                                                                                                                                   |

## The privacy policy and the demo video

`media.omnichat.fyi` serves the published policy, `privacy.html`, with its font and icon, and the huddle demo video for the foreground service declaration under an unlisted link, which stays out of this repository.

To change the policy, edit [privacy.md](privacy.md), render it to HTML in the same style, publish it over the old `privacy.html` and update the date at the top of the policy.

## Build a release

Raise `versionCode` in [`app/build.gradle.kts`](../mobile/android/app/build.gradle.kts) for every upload, on any track, and set `versionName`. Add `changelogs/<versionCode>.txt` (at most 500 characters). Then, with JDK 17 and Android SDK Platform 36:

```sh
cd mobile/android
cp /path/outside/the/repo/google-services.json app/google-services.json
export ORG_GRADLE_PROJECT_releaseKeystorePassword="$(cat /path/outside/the/repo/upload-password)"
./gradlew -PwithFcm=true -PpushRelayUrl=https://push.omnichat.fyi \
  -PpushRelayKey=1:BP_HqEVT_f5_XYSfrTIzOCjuYEr02MtQVZUDP_yFqlmP_pCvCvSjvLxGxX7Nv6-fnW5fG7YDn4Pf8ATlgeBuSJs \
  -PcompressNativeLibs=false -PreleaseKeystore=/path/outside/the/repo/upload.p12 \
  clean testReleaseUnitTest lintRelease bundleRelease
```

The bundle is `app/build/outputs/bundle/release/app-release.aab`. Remove `google-services.json` from the source tree afterwards. Check the bundle before uploading:

```sh
jarsigner -verify -certs app-release.aab   # signed by your upload certificate
java -jar bundletool.jar dump manifest --bundle app-release.aab | grep -E 'versionCode|targetSdkVersion|extractNativeLibs'
```

To try it on a device, `bundletool build-apks --connected-device` and `install-apks` install the same split APKs Google Play would deliver. Version 1.0.0 (1) was tested that way on an Android 16 emulator with Google Play services against staging: sign-in, conversations, threads, predictive back, push through the relay, a ring answered from the lock screen, a LiveKit Cloud huddle with its ongoing call notification, a three-person huddle showing the others' cameras, and leaving.

## One-time setup in Play Console

1. **Create the app:** name "Omnichat – Team Chat", default language English (United States), App, Free. Accept the declarations.
2. **App signing:** keep Google-generated app signing (the default for a new app). The first upload registers the upload key.
3. **Store listing:** paste the texts and upload the images from the metadata folder. Category **Business**; contact email `support@omnichat.fyi`; website `https://github.com/ricsam/omnichat`; privacy policy URL as above.
4. **App content:** answer the forms below.

### App content answers

| Form                           | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Privacy policy                 | `https://media.omnichat.fyi/privacy.html`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| App access                     | All or some functionality is restricted. Instructions: "Omnichat connects to a self-hosted team server. On the first screen enter `<review server address>`, tap Continue and sign in with the email and password below. The demo workspace has channels and direct messages with fictional members. Huddles (audio and video calls) are in each conversation's menu: Start huddle. On the call screen, Turn on camera starts video." Credentials: the review account's email and password                                                                                                                                                                                                                                     |
| Ads                            | No ads                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Content rating                 | Fill in the questionnaire as a communication app: users can communicate with each other (yes), no user-generated content shared publicly outside the team, no location sharing, no purchases, no unrestricted web browsing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Target audience                | 18 and over; not designed for children                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| News app                       | No                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Data safety                    | See below                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Government app                 | No                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Financial features             | None                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Health                         | No                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Foreground service permissions | `FOREGROUND_SERVICE_PHONE_CALL` and `FOREGROUND_SERVICE_MICROPHONE`, both for the huddle call: "Huddles are voice calls between members of the team's Omnichat server, with optional camera video while the app is open. When the user starts, joins or answers a huddle, the app runs a foreground service of type phoneCall and microphone, so the call audio continues with the screen off or the app in the background. The camera is never used in the background: it pauses when the app leaves the screen. The service shows an ongoing call notification with Hang up and Mute, and stops when the user leaves the huddle." Video: an unlisted link to the huddle demo (ring, answer, background, notification, leave) |
| Full-screen intent             | Calling: "A new huddle in a direct message rings the phone like an incoming call for up to 30 seconds, with Answer and Decline, also on the lock screen."                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

### Data safety

Data goes to the server the user enters, and for notifications through Google and the relay. Nothing is sold; the publisher has no analytics.

| Data type                                                 | Collected                                  | Shared | Ephemeral | Required                              | Purpose                               |
| --------------------------------------------------------- | ------------------------------------------ | ------ | --------- | ------------------------------------- | ------------------------------------- |
| Personal info: name, email address, user IDs              | Yes (to the user's server)                 | No     | No        | Required                              | App functionality, account management |
| Messages: other in-app messages                           | Yes (to the user's server)                 | No     | No        | Required                              | App functionality                     |
| Audio: voice or sound recordings (live huddle audio)      | Yes (to the server's LiveKit)              | No     | Yes       | Optional                              | App functionality                     |
| Photos and videos: videos (live huddle video)             | Yes (to the server's LiveKit)              | No     | Yes       | Optional (only with the camera on)    | App functionality                     |
| Device or other IDs (FCM token, Firebase installation ID) | Yes (Google, the relay, the user's server) | No     | No        | Optional (only with notifications on) | App functionality                     |

Security practices: data is encrypted in transit. Account creation: the app doesn't let users create accounts (administrators, or the organization's single sign-on when the operator allows it, create them on the server); deletion is up to the server's operator, and the phone's data goes with sign-out or uninstalling.

The camera needs no declaration of its own: the app uses it only while it is visible, and the call service keeps its `phoneCall` and `microphone` types (no `camera` type). Huddle video is in the first release, 1.0.0 (1): the data safety answers above include live video, and the published [privacy policy](privacy.md) covers the camera.

## Testing and release

1. **Internal testing** (optional): upload the bundle to the internal track and install it from Play on a test phone to check delivery from Play (split APKs, Play App Signing) before the closed test.
2. **Closed testing:** create a track, add at least 12 testers (an email list or a Google Group) and share the opt-in link. Testers need an Android phone and a Google account; they keep the app installed and use it now and then for 14 days. Work profiles can't join: managed Google Play offers closed tracks only after a production release.
3. **Apply for production access** in the Dashboard after 14 days, describing the test and what changed. Google usually answers within a week.
4. **Production:** create the release from the tested bundle, roll out (a staged rollout is fine) and wait for review.

## After launch: managed work profiles

In Microsoft Intune: Apps → All Apps → Create → Android / Store app / Managed Google Play app → search "Omnichat" → Select → Sync, then assign it as Required (or Available) to an Entra group. It installs in the work profile without asking the user. Users enter their server address, such as the organization's Omnichat origin, and sign in with single sign-on. Push works through the relay when the server has it on (the default).

## Every year

Google raises the required target API level each August. Before the deadline, raise `compileSdk` and `targetSdk`, review that Android version's behavior changes, and test again on an emulator or phone.
