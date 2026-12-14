# MimiWork desktop privacy notice

Last updated 14 December 2026.

MimiWork is provided by QUALITATI, 47 rue Vivienne, 75002 Paris, France.
For privacy questions or requests about data held by QUALITATI, contact
contact@qualitati.com.

## What stays on your computer

The desktop app stores conversation records, preferences, memory and activity
records locally. Outputs are saved in a conversation workspace or a folder you
choose. You can grant additional folders read-only or read-write access. The
interface connects to a backend running on your computer.

Operating-system file permissions protect the local credential file. This
version uses your operating system's secure storage to encrypt saved Google
Drive and Gmail tokens, protected chat records, their pending approvals and
saved Drive references in Mail. It upgrades older records as it reads them
when secure storage is available. Keep access to your system key store.
Signing in again can restore account access, but cannot recover chat history
if you lose the encryption key. Account names, other chats, IMAP mail, files
you saved, older exports, activity records and backups have separate protections.
Check your device, backup and folder-sync settings.

## When information leaves your computer

Cloud model requests send relevant conversation context to the model service you
select. Depending on the task, this can include messages, file contents,
attachments, extracted text or images, tool results and folder paths. A local
workspace does not mean that a cloud model processes information locally.

If you configure a local model endpoint, model processing occurs at that endpoint.
Other enabled features, such as web searches and connected cloud services, can
still send information outside your computer. Requests to websites, model
providers and connected services expose connection information to those services.

Using QualiTaTi account features sends authentication and account requests to the
selected QualiTaTi service. The desktop retains tokens and a personal API
credential for subsequent requests; it does not retain the account password.
The global QualiTaTi and China services use separate accounts and model routes.

Connecting a service or MCP server allows the corresponding operations to send
necessary information to that service. Review the selected service's privacy
terms, permissions and processing location. The desktop's configurable providers
are not all covered by the website's hosting or EU-processing arrangements.

Update checks contact the app's GitHub release endpoint. App distribution and
installation through Microsoft Store are also subject to Microsoft's applicable
privacy notice.

## Google Drive, Gmail and Slack

You choose each connection separately. MimiWork opens the provider's sign-in
page in your browser. The desktop app uses a temporary local callback and
stores the resulting tokens in its local credential file.

- Google Drive allows MimiWork to search, download and read files. Access is read-only.
- Gmail allows MimiWork to search and read email, save drafts and send messages.
  MimiWork asks for approval each time an agent saves a draft or sends email.
  You can connect multiple mailboxes. The
  separate Mail inbox uses the email account you set up through IMAP.
- Slack allows channel lookup and approved messages and file uploads as you.
  You can opt in to reading public and private channel history for Mail.

MimiWork uses your Google email address to identify the connected account.
When a chat uses the Google Drive or Gmail connector, MimiWork processes the
results with a downloaded model in Ollama on this computer. The rest of the
chat uses that local route and only has access to Drive and Gmail tools.
If the model is unavailable, the task pauses. Your selected model may see your
initial instructions before MimiWork recognises a Google task. Avoid putting
private content in a cloud chat, including copies of Google files or messages.

The separate Mail inbox can preview Drive files and attach them to outgoing
mail. Sending an attachment shares it with the recipients. Mail leaves Drive
previews out of writing requests. If you enable Mail sorting or drafting,
IMAP messages and selected Slack excerpts can go to the configured model.
See the [Google data notice](https://qualitati.com/privacy-policy#mimiwork-google)
for how Google’s Limited Use rules apply.

Disconnect an account in Connectors to remove its local credentials. You can
also revoke access in the provider's account settings, including
[Google account connections](https://myaccount.google.com/connections).
Local chats and activity previews may contain excerpts. Saved chats, drafts
and exported files remain until you remove them where they are stored.

## Browser and computer use

Browser opens a separate, temporary window for each conversation. While Browser
is enabled, Mimi can open public pages, read page text and send screenshots to
your selected model. It asks for approval before interacting with page controls
or uploading a file from a folder you granted. Sign in yourself. Keep passwords,
verification codes and sensitive pages out of view. **Close browser** ends the
current browser session. Turning off Browser also removes its tools from the chat.

On Mac and Windows, **Choose a window** lists eligible windows locally. Sharing
one window allows Mimi to request a screenshot of that window or a specific
action. Each step needs your approval, even with Full access. Use **Stop sharing**
before handling private information. Sharing also ends when the last live view
of the chat disconnects or when you switch to Inbox approvals.

Screenshots from these tools go to the next model request. The app keeps the
image bytes out of its conversation history and activity records. Page text,
window titles, addresses, typed text and descriptions of what was visible can
still appear in local records or model responses. Stopping access cannot recall
information already sent.

## Local deletion and service-held copies

Deleting a conversation removes its local conversation record and, where
applicable, its managed scratch folder. It does not remove files in a
user-selected project folder or establish deletion of memory, audit records,
backups or copies held by external services. Signing out clears local QualiTaTi
credential profiles and attempts to revoke the remote personal API key. If that
request cannot reach the service, remote revocation may not complete.

Contact QUALITATI about service-held data. For providers or services you configure
independently, their applicable privacy notices and deletion controls govern
copies they hold. Local deletion is not a request to every external service.

## Relationship to the QualiTaTi service notice

The [QualiTaTi privacy policy](https://qualitati.com/privacy-policy) describes
account and hosted-platform processing. Statements there about hosted storage,
encryption and processing regions must not be read as promises about your local
device or every independently configured provider in MimiWork.


For account and hosted-platform data, consult that service notice for purposes and
legal bases, service providers, international transfers, retention and rights
requests. It currently provides a privacy contact for access, correction, deletion,
restriction, portability and objection requests. These hosted-service provisions
do not impose the same retention periods on files you keep on your own computer.

Independent model providers, websites and connected services may process data in
other countries and retain it under their own terms. The provider, endpoint and
services you configure determine those recipients; selecting a provider in
MimiWork is not a guarantee of EU-only processing or a particular training or
retention policy. Review their terms before sending personal or confidential data.
