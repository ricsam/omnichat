# Omnichat apps privacy policy

_Last updated: 15 December 2026_

This policy covers the Omnichat apps for Android and iOS ("the apps") and the Omnichat push relay at `push.omnichat.fyi` ("the relay"). Both are published by Richard Samuelsson ("we", "us"). Questions: [support@omnichat.fyi](mailto:support@omnichat.fyi).

## In short

- **Omnichat is self-hosted.** The apps connect to the Omnichat server whose address you enter, run by your team or organization (the "operator"). Your account, messages, files and huddles live on that server, under the operator's control and privacy policy. We don't run your server and can't see what is on it.
- **No ads, analytics, crash reporting or tracking** in the apps.
- **Notifications are encrypted for your phone.** When you turn them on, they travel through Google or Apple and, for the official apps, through our relay, but only your phone can read what they say.

## What the apps handle on your phone

- **Server and account.** The server address you enter, and your name, email address and account ID as your server returns them.
- **Signing in.** Your password goes only to your server when you sign in, and the apps don't store it. Single sign-on happens in your browser, with your organization's identity provider. The apps keep your server session (a cookie), the server address, your account ID and when the session expires, encrypted with a key in the Android Keystore or the iOS Keychain, in storage that is never backed up.
- **Messages and drafts.** The apps load conversations from your server while you use them. Message history and unsent drafts are not saved on the phone.
- **Microphone.** Used only when you start, join or answer a huddle. The audio goes to the huddle (LiveKit) server your Omnichat server uses and is not recorded by the apps. On Android the app also asks for the microphone when you turn on notifications that ring, so that answering a huddle works.
- **Camera.** Used only when you turn it on in a huddle you are in, and only while the app is open: it is off when you join or answer, and pauses when you leave the app or lock the phone. The app asks for camera access the first time you turn it on. The video goes to the same huddle (LiveKit) server, which passes it to the others in the huddle; the apps don't record or store it.
- **Links.** "Open in browser" opens pages of your server in your browser, where your browser's own settings apply.

## Notifications

Notifications are off until you turn them on for a server in the app. Then:

1. The app gets a push token from Firebase Cloud Messaging (Android, by Google) or the Apple Push Notification service (iOS, which for huddle calls also uses a VoIP token).
2. It makes a random content key and registers with your server. The official apps encrypt their token for the relay first, so your server never sees it.
3. For each notification, your server encrypts the title and text (such as "#general" and "Alice: Are we shipping today?") with your phone's content key and sends it through the relay to Google or Apple, which deliver it. Your phone decrypts it.

Who sees what:

- **Your server** already has your messages. It also keeps the registration and your content key, encrypted.
- **The relay** sees your push token, your server's public key and IP address, when each notification is sent, its size in 256-byte steps and whether it is an alert, a call or a cancellation. It never sees message text, names or Omnichat IDs. It holds this only in memory, to deliver notifications and enforce rate limits; it stores nothing on disk, and its logs contain only counts. The relay runs on servers in the EU (Hetzner) behind Cloudflare, which handles the network traffic, including IP addresses, to deliver it.
- **Google or Apple** see your push token, when notifications arrive and their size, as for any app's notifications. On Android, Firebase Cloud Messaging also uses a Firebase installation ID. The app turns off Firebase's automatic start and analytics, and only contacts Firebase after you turn on notifications.

A server can also send notifications directly through its own Google or Apple account instead of the relay. Servers older than version 0.5.0 send unencrypted metadata with notifications: the server, user, conversation and message IDs and the kind of notification.

Turning notifications off, or signing out, deletes the content keys on your phone and asks your server to delete the registration. Registrations the relay accepts expire after 60 days unless the app renews them.

## Huddles

Huddle audio and video travel between participants through the LiveKit server that your Omnichat server is configured to use, chosen by the operator. The apps show the cameras and shared screens of others in the huddle; sharing your own screen opens in your browser.

## Data we collect

We don't collect personal data through the apps, other than what passes through the relay as described above, which we use only to deliver your notifications. We have no user accounts and no analytics. Google Play and the App Store give us aggregated statistics, such as installs and, if you allowed sharing with developers, crash reports, under their own privacy policies.

For the relay, our legal basis is delivering the notifications you asked for (GDPR Article 6(1)(b)). For your account and messages, your server's operator is the controller.

## How long data is kept

- **On your phone:** until you sign out, your session expires or you uninstall the app.
- **On the relay:** only in memory, while notifications are delivered.
- **On your server:** as your operator decides.

## Your choices and rights

- Turn notifications off in the app (Account, Push on this device) or in your phone's settings.
- Sign out to remove your session from the phone, or uninstall the app to remove everything.
- Your Omnichat account and its data are managed by your server's operator. The apps don't create accounts: administrators do, or your organization's single sign-on when the operator allows it. Ask the operator to access, correct or delete your account.
- For questions about the apps or the relay, write to [support@omnichat.fyi](mailto:support@omnichat.fyi). You can also complain to the data protection authority where you live.

## Children

Omnichat is made for teams and organizations and isn't directed at children.

## Security

The apps talk to your server only over HTTPS and check its certificate; they reject unencrypted connections. They store your session encrypted on the phone. Notification content is encrypted between your server and your phone. The apps, the server and the relay are open source, so anyone can check how they work: [github.com/ricsam/omnichat](https://github.com/ricsam/omnichat).

## Changes

When this policy changes, we update this page and the date at the top. Significant changes are also mentioned in the apps' release notes.
