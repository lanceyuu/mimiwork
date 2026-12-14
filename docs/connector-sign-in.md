# Browser sign-in for Google Drive, Gmail and Slack

Open **Settings → Connectors**, choose **Connect**, then **Sign in with Slack** or **Sign in with Google**. Approve access in the system browser and return to MimiWork. The connection appears automatically. Closing the sign-in dialog cancels the attempt.

- **Google Drive** can search, browse and read files. Choose **Add account** to connect another address or renew access to an existing one. The first account stays the default until you change it.
- **Gmail** lets agents search and read messages. Each draft and send requires your approval, including with Full access. Choose **Add account** for another mailbox. You can connect Gmail and Drive separately, even for the same Google address. The Mail inbox uses the separate **Email (IMAP)** connector.
- **Slack** looks up channels and sends messages and files as the signed-in person. The optional channel history setting lets you choose recent messages as private references in Mail. Existing users can reconnect to grant this access. Receiving direct messages, responding to mentions and handling Inbox approvals require a Slack bot. To use a bot, disconnect browser Slack and choose **Manual** for Socket Mode.

## Using Google in chat

Start Ollama on this computer and download a GGUF model that supports tools. Use the local Ollama address, normally `http://127.0.0.1:11434`. You can leave the model picker on Auto. MimiWork checks for a local model before using the Google tools and pauses if none is available. A Google chat, including one you reopen, uses local inference and only the Drive and Gmail tools. Start a new chat for other tools.

Your usual provider may process the initial request before a Google tool is selected. Keep private details out of that prompt. In Mail you can preview and attach a Drive file. Its preview stays out of writing requests.

## One-time setup for MimiWork maintainers

Google Drive and Gmail share one registered Google desktop client. Slack uses its own registration. Configure these once for the distributed app. Until a registration is available, the connector explains the setup requirement and keeps the manual option available.

### Slack

Create a dedicated app at [Slack apps](https://api.slack.com/apps) using [the MimiWork manifest](slack-desktop-manifest.json). Choose the workspace for testing. Under **OAuth & Permissions**, verify the following settings.

- Enable [PKCE for public clients](https://docs.slack.dev/authentication/using-pkce/). Slack treats this as a one-way change.
- Register exactly `http://localhost:43851/slack/oauth/callback`. MimiWork listens on the loopback interface during an active sign-in.
- Register the user scopes `channels:read`, `groups:read`, `chat:write`, `files:write`, `channels:history` and `groups:history`. MimiWork requests the last two only if the user opts in to reading channel history for Mail. Slack desktop redirects support user scopes only.
- Record the **Client ID** from **Basic Information**. Test in the app's original workspace. Check **Manage Distribution** before inviting other workspaces. Slack can accept the localhost callback for desktop sign-in while its public distribution checklist still requires HTTPS. See [Slack distribution requirements](https://docs.slack.dev/app-management/distribution/).

### Google Drive and Gmail

See the [Google review packet](google-workspace-review.md) for the permission justifications, current review status and recording steps. A verified app name and logo can appear alongside a warning while data access is under review.

1. Enable the [Drive API](https://console.cloud.google.com/apis/library/drive.googleapis.com) and [Gmail API](https://console.cloud.google.com/apis/library/gmail.googleapis.com) in the MimiWork project. Configure the consent screen. Under **Audience**, add each test account while the app is in testing.
2. Under **Data access**, add [Drive read-only access](https://developers.google.com/workspace/drive/api/guides/api-specific-auth) with `https://www.googleapis.com/auth/drive.readonly` and [Gmail access](https://developers.google.com/workspace/gmail/api/auth/scopes) with `https://www.googleapis.com/auth/gmail.readonly` and `https://www.googleapis.com/auth/gmail.compose`. Each sign-in requests only that connector's scopes. Complete the applicable restricted-scope verification requirements before broad distribution.
3. Create a [Desktop app OAuth client](https://developers.google.com/identity/protocols/oauth2/native-app) under [Google Auth Platform, Clients](https://console.cloud.google.com/auth/clients). Use the client ID and the accompanying Desktop client secret if issued. The desktop callback uses a temporary port on `127.0.0.1`.

## Where to configure the clients

| Setting | Local environment or MimiWork state folder's `.env` | GitHub Actions for macOS and Windows |
| --- | --- | --- |
| Slack client ID | `MIMIWORK_SLACK_CLIENT_ID` | Variable `MIMIWORK_SLACK_CLIENT_ID` |
| Google Desktop client ID | `MIMIWORK_GOOGLE_CLIENT_ID` | Variable `MIMIWORK_GOOGLE_CLIENT_ID` |
| Google Desktop client secret, if issued | `MIMIWORK_GOOGLE_CLIENT_SECRET` | Secret `MIMIWORK_GOOGLE_DESKTOP_CLIENT_SECRET` |

The state folder defaults to `~/.config/coworker` on macOS and Linux and `%APPDATA%\coworker` on Windows. Local environment variables take precedence over the state folder's settings. Both override packaged defaults. For a local distributable, pass the local environment variables to the packaging script. Both release jobs use the same PyInstaller spec.

**Anyone with the desktop app can inspect its packaged client settings.** Supply only installed-app credentials. Keep confidential web client secrets, Slack signing secrets, personal access tokens and refresh tokens out of these settings. MimiWork generates a fresh PKCE verifier and state for each sign-in and stores granted access locally in its [credential file](../PRIVACY.md). Disconnect removes local access. To revoke the provider grant, use the provider's account settings.

## Protect Google access during upgrades

Install the project's current dependencies before starting the sidecar. Google's access and refresh tokens are encrypted when saved. On macOS the key lives in the login Keychain. Linux needs an unlocked Secret Service default collection. Windows uses DPAPI for the signed-in user. An unavailable key prevents opening the grant or saving a replacement. Unlock secure storage and retry. If the key is permanently lost, remove the affected connection and sign in again.

Existing credentials are upgraded when a profile is first read, which can happen when listing connectors. Opening older Google chats can also upgrade their history. Version 0.6.55 cannot read upgraded credentials or encrypted history. A new sign-in cannot recover a lost history key. Use a separate, empty `COWORKER_STATE_DIR` for development and review. Provide client settings there or through the environment. Avoid sharing state across versions or machines. Keep older backups, saved files, past activity records and manually configured environment values secure.

## Check a configured installation

- Start each sign-in and decline access. The dialog should offer another attempt and keep existing accounts.
- Test Slack with and without channel history. In Mail, select a message from a test channel only after granting access. Check the workspace and username, ask Mimi to prepare a message to a test channel and decline the send approval. No message should be posted.
- Sign in to Drive, search for a known file, then add a second account. Confirm the original default is unchanged. Check a read again after the first access token expires.
- Sign in to Gmail, add another mailbox and check the default address and privacy filters. Check that the entire draft or send appears for approval, including with Full access. Decline the action. Verify that renewing one mailbox leaves the other signed in.
- Stop Ollama and reopen a Google conversation. Check that the app explains how to restore local processing. Restart Ollama, then retry a read.
- Disconnect each service and check that its tools disappear on the next message in an existing conversation.

For automated checks without a live account, run `pytest tests/test_connector_browser_signin.py tests/test_slack_oauth.py tests/test_drive_oauth.py tests/test_gmail_oauth.py` and, from `surfaces/gui`, `npx playwright test e2e/connector-browser-sign-in.spec.ts e2e/gmail-page.spec.ts`.
