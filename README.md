# Uber Dashboard (Android)

Driver dashboard for trips, earnings, mileage, expenses with receipt scanning, and tax estimates.
All records are stored only on your phone.

## Install on your phone

1. On your Android phone, open this link:
   **https://github.com/IALBERTI001/uber-dashboard-android/releases/latest/download/UberDashboard.apk**
2. If Chrome says the file might be harmful, tap **Download anyway**. (It says this for every app that doesn't come from the Play Store.)
3. Open the downloaded file. If asked, allow your browser to **install unknown apps**, then tap **Install**.

## Updates

Every time the app opens, its loading screen checks for a newer version. If there is one, it offers to download it.
The first time, Android asks you to let Uber Dashboard install apps; turn on **Allow from this source** and press Back.
You can also check manually on the **Data** tab.

Updating keeps all of your driving days, goals, expenses, receipts and tax settings. This works because every release is
signed with the same permanent key. The app checks that key before installing, and refuses any update that would require uninstalling.
A backup from the **Data** tab is still a good idea in case the phone is lost or replaced.

## How releases are made

Every push to `main` runs `.github/workflows/build-apk.yml`, which:

1. runs the feature tests in `tests/` (the dashboard is loaded in a simulated browser and every tab is exercised),
2. builds the APK signed with the permanent release key (repository secrets `ANDROID_KEYSTORE_BASE64`,
   `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`),
3. publishes a GitHub Release with `UberDashboard.apk` and `update.json`, which the app reads to find updates.

Version numbers come from the workflow run number (`1.7.<run>`), so each release is newer than the last.

**Never change or lose the signing key.** A phone can't update to an APK signed with a different key without uninstalling, and uninstalling erases the app's data.

Run the tests locally with `cd tests && npm ci && npm test`.

## Updating the IRS mileage rate

Add each new period to `MILEAGE_RATES` at the top of `app/src/main/assets/app.js` when the IRS announces it.
Until then, the tax tab uses the latest published rate and labels it as an estimate.
