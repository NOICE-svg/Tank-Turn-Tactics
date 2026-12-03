# Alliance — Tank Turn Tactics

A turnless, real-time multiplayer tactics game. The frontend is a static site; Firebase Authentication and Cloud Firestore provide accounts and shared game state. No application server or build step is required.

## Set up Firebase

The app already has the web config for project `tankgame-a2d64` in `firebase-config.js`. If that is the Firebase project you intend to use, keep it and follow these steps. Firebase Hosting is not needed; GitHub Pages hosts the site.

1. **Open the Firebase project.** Visit the [Firebase Console](https://console.firebase.google.com/) and select `tankgame-a2d64`. If it is not in your account, create a project and use that project's web config in step 3. Google Analytics is optional and the game does not use it.
2. **Register the web app.** In the Firebase project, click the gear icon → **Project settings** → **General**. Scroll to **Your apps** and click the Web (`</>`) icon. Enter `tankgameweb` as the app nickname and click **Register app**. You do not need to enable Firebase Hosting in the setup wizard. The App ID should match the one already shown in `firebase-config.js`.
3. **Check the web config.** In the web app setup page, find **SDK setup and configuration**. Either **Use npm** or **Use a `<script>` tag** will show the web config object; only the `firebaseConfig` values are relevant here. This project imports Firebase modules directly from Google's CDN, so do not run `npm install` and do not add the wizard's separate `initializeApp` or Analytics code. Compare the displayed `apiKey`, `authDomain`, `projectId`, `storageBucket`, `messagingSenderId`, `appId`, and optional `measurementId` with `firebase-config.js`. If you created a different Firebase project, replace those values in that file. The web config is public by design; never paste a service-account key into the frontend.
4. **Turn on email/password accounts.** In the Firebase sidebar, open **Build → Authentication** and click **Get started** if prompted. Open **Sign-in method** (sometimes shown as **Sign-in providers**), select **Email/Password**, turn on the Email/Password switch, and click **Save**. The game sends verification emails itself; you do not need to enable email-link sign-in.
5. **Authorize your website domain.** In Authentication, open **Settings → Authorized domains** and click **Add domain**. For this repository, add `noice-svg.github.io` (do not include `https://` or `/Tank-Turn-Tactics/`). If using a custom domain, add that hostname too. Keep `localhost` if you plan to test from a local web server.
6. **Create the Firestore database.** In the sidebar, open **Build → Firestore Database** and click **Create database**. Choose **Start in production mode**, select a location near your players, and finish setup. The game does not need Realtime Database or Firebase Storage.
7. **Publish the game's Firestore rules.** In Firestore, open the **Rules** tab. Replace the editor contents with everything in this repository's `firestore.rules`, then click **Publish**. These rules restrict play to verified `@pleasantonusd.net` accounts, enforce the single 20 × 20 room and 20-player cap, and allow joined players to read and send War Room chat messages. Do not leave Firestore in test mode.

## Publish with GitHub Pages

1. **Push the site to GitHub.** Commit and push `index.html`, `styles.css`, `app.js`, `firebase-config.js`, and the other project files to the repository's default branch. The Firebase web config is intended to be visible in this static frontend.
2. **Open Pages settings.** On GitHub, open the repository → **Settings** → **Pages**. You need repository admin access to change this setting.
3. **Choose the deployment source.** Under **Build and deployment**, set **Source** to **Deploy from a branch**. Set **Branch** to the default branch (usually `main`) and folder to **`/ (root)`**, then click **Save**. No GitHub Actions workflow or build command is required.
4. **Wait for the publish.** Refresh the Pages settings page until GitHub shows that the site is live, then open the URL it displays. For this project it should be `https://noice-svg.github.io/Tank-Turn-Tactics/`; Firebase's authorized domain is just `noice-svg.github.io`.
5. **Try the account flow.** On the live site, create an account with a `@pleasantonusd.net` address. Open the verification email and return to the site; click **I've verified — continue**. The first verified player can start the one shared game. If Firebase reports an unauthorized domain, add the hostname from step 4 to Authentication's **Authorized domains** and try again.

The site uses Firebase's browser ES modules from Google's CDN. GitHub Pages serves these static files directly; opening `index.html` as a `file://` URL is not supported. Firebase Hosting is an optional alternative host, not an additional setup requirement.

### If you see “Firebase denied that action”

1. In the Firebase Console, confirm you have selected project **`tankgame-a2d64`**.
2. Open **Build → Firestore Database → Rules**. Replace the rules with this repository's complete `firestore.rules` file and click **Publish**. Wait for the console to confirm the rules are published; do not switch to test mode or add a broad `allow read, write: if true` rule.
3. In **Build → Authentication → Sign-in method**, confirm **Email/Password** is enabled.
4. Sign in with an email ending in **`@pleasantonusd.net`**. Open the verification email's link, return to the game, and click **I've verified — continue**. If the email was verified in another tab, refresh the game page or sign out and back in so Firebase refreshes the account's verification status.
5. If it still fails, open the browser developer tools (**F12 → Console**) and check the Firebase error. Make sure `firebase-config.js` points at project `tankgame-a2d64` and that the browser is online.

## Start playing

- Create an account with a `@pleasantonusd.net` email, password (at least six characters), and display name. The game sends a Firebase verification email; open its link and choose **I've verified — continue** before joining. Unverified accounts cannot read or change game data. Sign-in persists on that device.
- There is exactly one shared game, on a 20 × 20 board, with a maximum of 20 players. The first verified player starts it and becomes host; everyone else joins that same board. The game cannot be deleted or replaced from the app.
- The host can use **Host tools → Generate invite code** to make a one-time code. A new player can enter it while signing up; the code is claimed afterqwe their email is verified. Players can also join the shared board from the lobby without a code.
- Everyone starts on a random free tile with 3 hearts, 1 AP, and range 4. Click an action, then a board square or target as prompted. Movement includes diagonal neighbors; attack range is a circle. Range upgrades cost 3 AP and add up to 3 extra range, for a maximum of 7.
- Moving and shooting cost 1 AP. A range upgrade costs 3 AP. Gifts transfer the selected AP or hearts themselves, with no extra AP fee. A heart gift can eliminate its giver.
- Every day at **00:00 UTC**, each living player receives +1 AP. Hosts can use **Trigger daily +1 AP drop** to test or change the pace; manual drops do not move the UTC timer.
- Eliminated players become tombstones and join the Jury. Each gets one vote per UTC day; every third Jury vote for the same living player awards that player +1 AP.
- The last living player wins. The host can enable a World Peace vote; when every living player agrees, the game ends in a shared victory.
- The board and War Room chat update live for everyone in a room. Moves and other game actions are not posted to chat; players can still see the shared board.

## Important trust and privacy notes

This is a static, browser-only implementation: game actions are applied in Firestore transactions by the players' browsers. The included Firestore rules require a verified `@pleasantonusd.net` account, enforce the single 20 × 20 game and 20-player cap, protect invite creation/claiming, and restrict who can update room metadata. They cannot authoritatively verify every game action. A technically skilled participant with Firebase access could bypass the normal UI and alter game state. Use it for casual games with people you trust. Preventing client tampering requires a trusted backend (for example, Firebase Cloud Functions) to validate actions.

The Firebase web config is visible to every site visitor by design. Do not put service-account keys or other server secrets in this repository. Firebase Auth stores the account email; game rooms store display names and game state, not email addresses. Any verified `@pleasantonusd.net` account can read the shared game, so do not use it for confidential information.
