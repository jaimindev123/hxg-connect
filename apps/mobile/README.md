# HXG Connect mobile (field teams)

Expo SDK 57 (React Native 0.86). Android and iOS from one codebase.

**Screens:** sign in (server address + workspace, so it works before you own a domain), My Day (call through the CRM's click-to-call, WhatsApp, done with a required next step), lead search and lead page (history, notes, call), **add lead** (typed in or **scanned from a visiting card**), and selfie check-in.

**Add lead:** name and mobile are required; email, company, city, budget (85 L, 1.2 Cr), property type, where you met, note and a first follow-up call are optional. Leads you add are yours unless you switch off "Assign to me", which hands them to the company's assignment rules. A number that's already a lead is not duplicated: the server adds this enquiry to the existing lead's history.

**Visiting cards:** "Scan visiting card" opens the back camera. A QR code on the card (vCard or MeCard) is read the moment it's in view. Otherwise "Read card" reads the printed text on the phone with Google ML Kit (`@infinitered/react-native-mlkit-text-recognition`, works offline, no per-scan cost) and fills in name, mobile, other numbers, email, company, designation, city and address for the salesperson to check. The card photo is deleted straight after; only the text is saved, with the lead (`custom_fields.card_text`). The reader is a native module, so it works in installed builds, not Expo Go (the app says so instead of crashing). The parsing rules are in `src/card.ts`.

**Check-in photos are shrunk to about 1080 px (150–400 KB) before sending.** The server accepts up to 3 MB; full-size photos from current phones are bigger, and the server's refusal reached the app as a dropped connection, which it showed as "waiting for signal" for ever. Check-ins already stuck in a phone's queue are shrunk and sent on the next try. The banner now says "waiting for signal" only when the phone really is offline (expo-network); otherwise it says HXG Connect didn't answer and offers **Send now**, and if the server refuses a saved check-in it says why.

**Check-in rules:** front camera only and no gallery picker, so old photos can't be used. Location is read only at the moment of check-in (background location, microphone and photo-library permissions are blocked in `app.json`). Android's mock-location flag is sent to the server, which flags the check-in. Without signal, the photo is copied out of the cache into app storage with its original capture time and sent automatically later; the server marks it "sent late" for the manager.

## Run it
```bash
npm install
npx expo start          # scan the QR code with Expo Go on a phone on the same network
npx tsc --noEmit        # type-check
npx expo export --platform android   # production JS bundle (also what CI runs)
```
For store builds use EAS (`npx eas build`), which needs an Expo account. Release builds block plain `http://` by default on Android: point the app at an `https://` server, or add `expo-build-properties` with `usesCleartextTraffic` for internal testing only.

## Not verified yet
Type-checked and bundled for Android and iOS, and `expo prebuild` generates both native projects with the new modules linked, but **not yet compiled natively or run on a real phone or emulator**. First native build after adding ML Kit: run `bun run android:apk` and check the card reader on a few real cards (printed, embossed, dark backgrounds). Test camera, GPS, offline queue (airplane mode → check in → reconnect) and click-to-call on at least one Android and one iPhone before rollout. Navigation is a simple in-app stack; move to expo-router when the app grows beyond these screens.
