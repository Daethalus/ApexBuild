# ApexBuild for Android

The web app of an ApexBuild server, or of the desktop app on your computer, as an app on the
phone. It is only a client: no server, database, worker or agent runs on the phone. What the app
adds to the web app, and the contract between them, is in `docs/architecture.md` §7.1.

It needs Android 10 or newer with Android System WebView 120 or newer (Google Play updates it).

## Install it

There is no published app yet. Build one, or take the newest from GitHub, which builds each push to
`main`: Actions → Android, the newest run, then the artifact `ApexBuild-android` (kept 7 days;
GitHub wants you signed in). Open the `.apk` on the phone and allow the
installation from there, or `adb install <file>`.

The first start asks for the server's address:

- **`https://…`** for a server on the internet ([docs/deploy.md](../../docs/deploy.md)).
- **`http://…`** only within a private network, such as `192.168.1.20:3000`, after a warning:
  others in that network can read along. This is how to try a server that runs on your computer
  with `npm run dev` or Docker; publish its port for the network, not only for `127.0.0.1`.
- **The desktop app on your computer**: allow it there under Settings → This computer → Other
  devices, and enter the address shown there. The app then asks for a code, which "Pair a device"
  shows on the computer. Through Tailscale the address starts with `100.`; it is encrypted, so
  there is no warning ([more about it](../desktop/README.md#from-other-devices)).

Later the server is changed with "Connect to a server…" in the menu under your name, or by a
long press on the app's icon.

## Work on it

Needs a JDK 17 or newer and the Android SDK (`ANDROID_HOME`); Android Studio has both. Open
this folder in it, or:

```sh
./gradlew assembleDebug        # build/outputs/apk/debug/apexbuild-debug.apk
./gradlew installDebug         # onto the connected phone or emulator
./gradlew lint testDebugUnitTest
```

- A debug build is an app of its own, `app.apexbuild.android.dev`, beside a released one. All
  are signed with `debug.keystore`, so one updates another wherever it was built.
- An emulator reaches this computer's server at `10.0.2.2:3000`. A phone on USB does at
  `localhost:3000` after `adb reverse tcp:3000 tcp:3000`.
- `chrome://inspect` in Chrome shows the page of a debug build.
- The version is that of `apps/server`.
- `bridge.js`, which runs in the pages, is tested with the web app, without a phone:
  `npx playwright test --config tests/playwright.config.ts mobile` in `apps/web`.

## Release it

`./gradlew assembleRelease` signs with the key these variables name, and leaves the `.apk`
unsigned without them: `APEX_ANDROID_KEYSTORE` (a file), `APEX_ANDROID_KEYSTORE_PASSWORD`,
`APEX_ANDROID_KEY_ALIAS` and, if it has its own, `APEX_ANDROID_KEY_PASSWORD`. Android updates an
app only to one signed with the same key: keep it, and keep it out of the repository.

## What it can't do

- **Tell at once while it is closed.** Android then lets it look into the inbox about every 15
  minutes. More needs a push service between the server and the phone.
- **Sign in with Google**, which refuses to inside apps. Email and password work, and GitHub.
- **Use a passkey** at a sign-in in the app, GitHub's too.
