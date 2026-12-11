# Drive backup setup (Phase 3)

Drive backup keeps an off-machine copy of each Colab stage artifact
(`whisper.json`, `qwen_raw.json`, `candidates.json`, `.done`,
`progress.json`) in Google Drive, so a lost runtime can be repaired
from Drive on retry. It is OFF by default, and jobs work without it:
Phase 1 local durability already saves each stage to this machine as
it completes.

Setup is needed only once, before the first Drive-backed job. Do all
of it in the browser and in the app Settings; nothing here asks for a
password, a secret, or a key file, and no credential goes in this doc.

## What the app stores where

- The Google OAuth refresh token stays on this machine only, in the
  safeStorage-encrypted file `colab-auth.enc` (app data dir), together
  with the recorded consent scopes and the Drive backup settings
  (enabled flag, folder id).
- Only a short-lived access token (1 hour) ever goes to the Colab
  runtime, at `/content/.drive_access_token` (chmod 600). It dies
  with the ephemeral runtime. The refresh token never leaves the
  local machine.
- The exact scope is `https://www.googleapis.com/auth/drive.file`
  (least privilege: the app can only open files it created itself).
  The Colab scope the app already uses is
  `https://www.googleapis.com/auth/colaboratory`; one sign-in
  requests both.
- Signing out of Colab in Settings clears the stored token and the
  Drive backup settings; set the folder up again after signing back
  in.

## Steps

1. Create a Google Cloud project (or reuse the one already used for
   the Colab OAuth client):
   - Open [Google Cloud Console](https://console.cloud.google.com/).
   - Create a new project, or select the existing project.
2. Enable the Drive API in that project:
   - In the Console, go to APIs and Services, Library.
   - Search for "Google Drive API" and enable it.
3. Set the OAuth consent screen to External and add yourself as a
   test user:
   - Go to APIs and Services, OAuth consent screen.
   - User type: External. Fill the required app fields (app name,
     user support email, developer contact email).
   - Under Test users, add the Google account you sign in with
     (the same account used for Colab). While the app is in testing
     mode, only test users can sign in.
4. Create a Desktop OAuth client:
   - Go to APIs and Services, Credentials, Create Credentials,
     OAuth client ID.
   - Application type: Desktop app. Create it and copy the client
     ID and client secret.
5. Enter the client ID and secret in the app:
   - Settings, Google Colab Worker, OAuth Desktop Client ID and
     Client Secret, Save OAuth Config. (If a client is already
     saved there, this step is done; the same client is reused.)
6. Sign in (this grants the Drive scope):
   - Settings, Google Colab Worker, Sign in with Google. Approve
     both Colab and Drive access in the Google consent screen.
   - If the app was signed in before Phase 3, sign in again: a
     token consented before Phase 3 has no Drive scope, and the
     Drive status line says "Needs re-sign-in to grant Drive
     access" until you do.
7. Enable Drive backup and set up the folder:
   - Settings, Google Colab Worker, Drive Backup section.
   - Press "Set up Drive folder". The app creates (or reuses) a
     folder named `SIDE AI Editor Colab backups` in your Drive
     and stores its id.
   - Press "Turn Drive backup on".
8. Run a Colab job as usual. Each stage artifact is uploaded to
   that Drive folder as it completes, and the poll log shows the
   Drive file ids.

## Turning it off

Press "Turn Drive backup off" in the same section. Jobs keep
working on local durability alone, and already-uploaded Drive
copies stay in the folder until you delete them yourself in Drive.

## If something goes wrong

- "Needs re-sign-in to grant Drive access": sign in again (step 6).
  The old token predates the Drive scope.
- "Sign in with Google first": the app has no stored Google sign-in
  at all; do step 6.
- "Drive backup is enabled but no Drive folder is configured": press
  "Set up Drive folder" (step 7). The job still runs; only the
  Drive copy is skipped, and the log says so.
- A Drive upload failure mid-job never fails the job: the failure
  is recorded in `progress.json` under `drive_backup` with its
  error code, and Phase 1 local durability carries the job.
