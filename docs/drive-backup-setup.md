# Drive backup and archive setup

Drive backup keeps an off-machine copy of each Colab stage artifact
(`whisper.json`, `qwen_raw.json`, `candidates.json`, `.done`,
`progress.json`) in Google Drive, so a lost runtime can be repaired
from Drive on retry. Drive archive keeps finished job results in
Drive as the permanent store: analysis artifacts under
`SIDE-AI-EDITOR-archive/analysis/<job>` and renders under
`SIDE-AI-EDITOR-archive/renders/<job>`, the same structure the earlier
external rclone archive used, so existing Drive copies are adopted
instead of duplicated. Both are OFF by default, and jobs work without
them: Phase 1 local durability already saves each stage to this
machine as it completes.

Setup is needed only once, before the first Drive-backed job. Do all
of it in the browser and in the app Settings; nothing here asks for a
password, a secret, or a key file, and no credential goes in this doc.

## What the app stores where

- The Google OAuth refresh token stays on this machine only, in the
  safeStorage-encrypted file `colab-auth.enc` (app data dir), together
  with the recorded consent scopes and the Drive folder ids. The token
  file is never archived. Auto-archive and auto-prune toggles are
  non-secret settings in `colab-settings.json`.
- Each archived job has an `archive_state.json` manifest in its local
  analysis folder, with a copy in Drive under
  `SIDE-AI-EDITOR-archive/analysis/<job>/`. It records every archived
  file with its Drive file id, size, MD5, verification status, prune
  time, and the renders folder it was archived from. If the local
  manifest is lost or corrupt, archive, restore, and prune rebuild it
  from the Drive copy. Prune re-verifies at delete time: the local
  file size and MD5, the Drive copy existence, size, and MD5, and the
  recorded renders folder must all still match, otherwise the local
  file is kept and the reason is recorded.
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
   - Settings, Google Account & Drive, OAuth Desktop Client ID and
     Client Secret, Save OAuth Config. This section is always visible,
     whichever Colab backend is selected. The Client ID must end in
     `.apps.googleusercontent.com`. (If a client is already saved
     there, this step is done; the same client is reused.)
6. Press "Setup Drive" in the same section. Setup signs you in if
   needed (approve both Colab and Drive access on the consent
   screen), creates or reuses the `SIDE AI Editor Colab backups` and
   `SIDE-AI-EDITOR-archive` folders, and turns on Drive backup plus
   auto-archive. Setup is idempotent: pressing it again reuses the
   same folders. It never turns on auto-prune.
7. Check the checklist in the same section: client configured, signed
   in, Drive scope granted, both folders ready, Drive ready. If
   backup or auto-archive is on while Drive is not ready, Settings
   shows a warning banner with the exact issue and a Setup Drive
   button instead of failing silently in a log.
8. Optionally turn on "Auto-prune local renders after Drive
   verification". It is OFF by default. With it on, local render
   files are deleted after a job archives successfully and every
   render copy is verified in Drive. Analysis artifacts, media, and
   the registry are never pruned.
9. Run a Colab job and a render as usual. Stage artifacts are backed
   up as they complete. When analysis finishes and when a render
   finishes, the job is archived to Drive automatically. Archiving
   never fails the analysis or render; a failure is recorded in the
   job manifest and shown in Settings.

## Turning it off

Use the toggles in Settings, Google Account & Drive: Drive backup,
auto-archive, and auto-prune are independent. Jobs keep working on
local durability alone, and already-uploaded Drive copies stay in
Drive until you delete them yourself.

## If something goes wrong

- The checklist names the exact missing piece, and the banner offers
  Setup Drive. An old token without the Drive scope, a missing
  sign-in, and missing folders are all fixed by pressing Setup Drive
  once the Client ID is saved.
- "OAuth Desktop Client ID is not saved yet": finish steps 1 to 5.
  Setup cannot create a Google Cloud OAuth client for you.
- A Drive backup upload failure mid-job never fails the job: the
  failure is recorded in `progress.json` under `drive_backup` with
  its error code, and Phase 1 local durability carries the job.
- An archive failure never fails analysis or rendering and never
  deletes local files. It is recorded in the job
  `archive_state.json` manifest and shown in Settings. Fix the cause
  and archive the job again; verified files are reused, not uploaded
  twice.

## Storage page, restore, and cleanup

The Storage page lists local sizes per category (media, analysis,
renders in the active folder, thumbnails, registry) and every job
with its archive status and location: local only, local plus Drive,
or Drive only. Per job you can Archive, Restore, Prune, and open the
Drive folder. Bulk cleanup prunes every verified local render at
once, after a confirmation.

Restore downloads the manifest files that are missing locally,
verifies size and MD5, and only then moves them into place. A
download that fails verification is removed and reported, never left
behind as if it succeeded. Files that already exist locally with a
matching checksum are skipped.

## Renders folder, reference import, media auto-clean

Settings, Local storage, can point renders at a custom folder. The
change applies to the next render and archive; existing renders are
not moved. Jobs archived from a previous renders folder stay visible
on the Storage page through the folder recorded in their manifest,
and can still be pruned and restored. Reset returns to the default
`out/renders`.

Import VOD offers Copy (default) and Reference. Reference records
the original path, size, mtime, and a partial fingerprint (size plus
SHA-256 over the start, middle, and end 1 MiB chunks, so importing a
multi-GB VOD stays fast) without copying the file. If the source is
moved or changed, the Library shows the problem and offers Relink,
which only accepts a file with matching size and fingerprint.
Deleting a reference record never deletes the original file.

Media auto-clean is OFF by default. When on, a copied VOD is deleted
only after its render archive is verified in Drive and no other job
for the same VOD still needs the media copy. Rendering again after
cleanup needs a re-import.
