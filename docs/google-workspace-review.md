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

## Demo recording

Use the real desktop client with both connectors, the app and consent screens in English, a clean browser profile and a dedicated Google account containing only test data. Version 0.6.55 does not include Gmail browser sign-in. Use an isolated state directory and a review build with the same OAuth client as the application. Keep the desktop release private during review. Use a test account that has no existing grant for the client. Disable notifications and close unrelated windows.

Prepare a Drive document named **Orchard visit brief** with the text “Meet at the east gate at 10 am. Bring the printed attendance list.” Prepare a Gmail message in the test mailbox with subject **Orchard visit update** and body “The group will now meet at the west gate at 10 am.” Use only addresses controlled for the test. Obtain approval before granting access, sending mail or uploading a recording.

1. **Start in MimiWork.** Show the version, model choice, permission mode, Connectors and privacy link. Explain which provider handles the task, whether QualiTaTi forwards results, and where task history is saved. Use the mode that asks before external actions.
2. **Connect Drive.** Show the access and sharing notice, then choose **Sign in with Google**. Record the entire real consent flow including the unverified-app warning, the app name, the public client ID in the browser address bar, the read-only permission and the return to MimiWork. Never record a password, token, private client secret or callback code.
3. **Find a file by its contents.** Ask “Search Google Drive for ‘printed attendance list’. Open the matching brief and tell me where and when to meet.” Show the search result and the east gate answer. Explain that searching previously unknown files and reading their contents requires more than metadata or per-file access.
4. **Connect Gmail separately.** Show the Gmail notice, actual warning and consent flow, including read and compose permissions. Show the app name and client ID again. Show the connected test address in MimiWork.
5. **Read the change.** Ask “Find the Gmail message with subject ‘Orchard visit update’. Compare the meeting point with the brief.” Show the search and message read, and the change to the west gate. Explain that the search query and message body require read access.
6. **Save a draft.** Ask “Write a Gmail draft to my test address confirming the west gate at 10 am. Leave it in Drafts.” Review the recipient, subject and full text before approving the draft. Show it in Gmail. Explain why send-only access cannot save a draft. To demonstrate sending, obtain separate approval of the exact test message and recipient before sending to the test mailbox. Show the result in Sent only if sent.
7. **Show user controls.** Show how to disconnect both connectors, remove saved history and files, and open [Google account connections](https://myaccount.google.com/connections) to revoke access. Explain that a Gmail draft stays in Gmail until the user removes it. Repeat the relevant flows for every other client included in the submission, if any.

Review the recording for private information before uploading it to YouTube as **Unlisted**. Check that the link plays when signed out. Enter it under **Demo video**, save, then check the [review summary](https://console.cloud.google.com/auth/verification/submit?project=mimiwork). Include the exact tested version and reviewer access instructions. Keep account credentials out of this document.

## Evidence to check before submission

- Compare the recorded client and requested scopes with [Drive permissions](https://developers.google.com/workspace/drive/api/guides/api-specific-auth) and [Gmail permissions](https://developers.google.com/workspace/gmail/api/auth/scopes). Verify sign-in, renewal, disconnect and revocation on the distributed clients. Exercise locked storage and upgrades on each supported operating system.
- Document which local and server records retain Google content, including chat, activity previews, saved outputs, logs and backups. Verify encryption, access controls, retention and deletion for each. Token protection covers only credentials. It does not establish that Google content is encrypted everywhere.
- Confirm each model route and processor complies with the disclosed use, including restrictions on training general-purpose models. Test that instructions embedded in Google content cannot trigger unwanted actions or disclosure. Verify the default permission mode and any preapproved or Full access behavior.
- Explain the server data flows to Google. The cloud routes can transfer restricted content. Plan for the assessment in [Google’s restricted-scope guidance](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification) and follow Google's instructions for the applicable assessment. Record evidence before confirming any compliance statements.

See [Google’s verification requirements](https://support.google.com/cloud/answer/13464321?hl=en), [submission steps](https://support.google.com/cloud/answer/13461325?hl=en) and [Google Workspace user data policy](https://developers.google.com/workspace/workspace-api-user-data-developer-policy).
