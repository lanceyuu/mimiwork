# MimiWork Google Drive and Gmail review

On 13 December 2026 Google verified the MimiWork brand and the publisher made it visible to users. The OAuth audience is in production. The [Verification centre](https://console.cloud.google.com/auth/verification?project=mimiwork) still lists data access as unverified. A warning can appear before consent. The review form requires a YouTube video before it will save the entries below.

The [MimiWork homepage](https://qualitati.com/download), [privacy notice](https://qualitati.com/privacy-policy#mimiwork-google) and [terms](https://qualitati.com/terms) are on qualitati.com. The app asks for Drive and Gmail separately. The Mail inbox uses IMAP. For Google's review, demonstrate the **Gmail connector in chat**.

## Data access form

In the [scope editor](https://console.cloud.google.com/auth/scopes;verificationMode=true?project=mimiwork), keep only the feature category named below for each service. The paragraphs match the text entered in the form. Recheck them against the version being recorded.

### Drive productivity

Requested permission `https://www.googleapis.com/auth/drive.readonly`

MimiWork is a desktop assistant. Users connect Google Drive to find existing files by name or text, list folders and read documents for a task such as summarising a project brief. drive.readonly allows the connector to search across the files the user can access, download file content and export Google documents for reading. drive.file would limit searches to files already opened with or shared with the app. Metadata alone cannot supply text for a summary. The connector does not edit or delete Drive files. Relevant results may go to the selected AI provider, directly or through the QualiTaTi gateway, and may remain in local chat history, activity previews or saved files.

### Email productivity

Requested permissions `https://www.googleapis.com/auth/gmail.readonly` and `https://www.googleapis.com/auth/gmail.compose`

Users connect Gmail in MimiWork to search their mailbox, read and summarise messages, save a draft in Gmail or send an email. gmail.readonly is needed for Gmail search queries and message bodies. gmail.metadata cannot run those queries or supply the text for a summary. gmail.compose lets the user save drafts and send messages. gmail.send alone cannot save drafts. Draft and send actions follow the user’s approval settings. The connector does not need to modify inbox labels or delete mail. Relevant results may go to the selected AI provider, directly or through the QualiTaTi gateway, and may remain in local chat history, activity previews or saved files.

## Review recording

The three-minute recording from 13 December uses the development interface with the macOS sidecar at `1ff66c9` and Qwen3 running locally. It combines real screen captures with synthetic English narration and captions. The test address is visible. The video remains local.

The draft action required one approval. A Gmail search returned one draft. Reading it back confirmed the message ID, recipient, subject, body and Draft label. No email was sent. Both connectors were disconnected. The isolated credential store had no remaining Google grants and Google confirmed removal of the app’s access. The original brief and the unsent draft remain in the test account.

## Repeating the demonstration

Use the real desktop client with both connectors, the app and consent screens in English, a clean browser profile and a dedicated Google account containing only test data. Version 0.6.55 does not include Gmail browser sign-in. Use an isolated state directory and a review build with the same OAuth client as the application. Keep the desktop release private during review. Use a test account that has no existing grant for the client. Disable notifications and close unrelated windows.

Prepare a private file named **Orchard visit brief.txt** with the text “Meet at the east gate at 10 am. Bring the printed attendance list.” Use the same dedicated mailbox for the draft and read-back. The change to the west gate is demo content. The only Gmail item needed is the draft created during this recording. Keep the approval settings and model routing visible.

1. **Start in MimiWork.** Show the version, model choice, permission mode, Connectors and privacy link. Explain which provider handles the task, whether QualiTaTi forwards results, and where task history is saved. Use **Default** permissions with no preapproved writes.
2. **Connect Drive.** Show the access and sharing notice, then choose **Sign in with Google**. Record the real consent flow including the unverified-app warning, the app name, the public client ID in the browser address bar, the read-only permission and the return to MimiWork. Keep other account identities, session parameters, passwords, private client secrets and callback codes out of the recording.
3. **Connect Gmail separately.** Show the Gmail notice, actual warning and consent flow, including read and compose permissions. Show the connected test address in MimiWork. Open Gmail’s tools and turn off **Send email**. Keep **Save draft**, **Search Gmail** and **Read message** available.
4. **Read the brief.** Ask “Search Google Drive for ‘Orchard visit brief.txt’. Read only that file. Where and when should we meet, and what should we bring?” Show the search and read actions and the east gate answer. Explain why searching for existing files and reading their contents requires more than metadata or per-file access.
5. **Save a draft.** Ask “Save one Gmail draft to [test address]. Subject ‘Orchard visit update MW13’. Body ‘The group will now meet at the west gate at 10 am. Please bring the printed attendance list.’ Leave it unsent.” Use the test address in the real prompt. Review the recipient, subject and full text before approving only the draft. Explain why send-only access cannot save a draft. Check Gmail's Draft label. If repeating the demonstration, choose a new subject suffix and use it in the search as well.
6. **Read the change.** Ask “Search Gmail for `in:drafts subject:"Orchard visit update MW13"` with a limit of 1. Read only that draft with `gmail_get_message`. Compare the meeting point with the Drive brief. Do not edit or send anything.” The recorded session used the saved message ID directly and identified the west gate as the new meeting point.
7. **Show Gmail search.** Ask “Use `gmail_search_messages` once with query `in:drafts subject:"Orchard visit update MW13"` and `max_results=1`. Confirm the number of matches. Do not open, edit or send anything.” Show the result and explain why Gmail search and message bodies require read access. Cover private file and message identifiers.
8. **Show user controls.** Disconnect both connectors. Explain that the Gmail draft and original Drive file remain in the test account and that saved chats may contain excerpts. Google also provides [account connection controls](https://myaccount.google.com/connections) to revoke access. Repeat the relevant flows for every other client included in the submission, if any.

Review the recording for private information before uploading it to YouTube as **Unlisted**. Check that the link plays when signed out. Enter it under **Demo video**, save, then check the [review summary](https://console.cloud.google.com/auth/verification/submit?project=mimiwork). Include the exact tested version and reviewer access instructions. Keep account credentials out of this document.

## Evidence to check before submission

- Compare the recorded client and requested scopes with [Drive permissions](https://developers.google.com/workspace/drive/api/guides/api-specific-auth) and [Gmail permissions](https://developers.google.com/workspace/gmail/api/auth/scopes). Verify sign-in, renewal, disconnect and revocation on the distributed clients. Exercise locked storage and upgrades on each supported operating system.
- Document which local and server records retain Google content, including chat, activity previews, saved outputs, logs and backups. Verify encryption, access controls, retention and deletion for each. Token protection covers only credentials. It does not establish that Google content is encrypted everywhere.
- Confirm each model route and processor complies with the disclosed use, including restrictions on training general-purpose models. Test that instructions embedded in Google content cannot trigger unwanted actions or disclosure. Verify the default permission mode and any preapproved rules or permission bypasses.
- Explain the server data flows to Google. The cloud routes can transfer restricted content. Plan for the assessment in [Google’s restricted-scope guidance](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification) and follow Google's instructions for the applicable assessment. Record evidence before confirming any compliance statements.

See [Google’s verification requirements](https://support.google.com/cloud/answer/13464321?hl=en), [submission steps](https://support.google.com/cloud/answer/13461325?hl=en) and [Google Workspace user data policy](https://developers.google.com/workspace/workspace-api-user-data-developer-policy).
