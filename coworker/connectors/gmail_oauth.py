"""Gmail desktop sign-in for a mailbox verified by the Gmail API."""

from .browser_oauth import SignInError as SignInError
from .descriptors import _validate_gmail
from .google_oauth import GoogleDesktopOAuth
from .google_oauth import client_config as client_config

# gmail.compose already permits sending. The connector never modifies labels,
# archives or deletes email, so it does not need gmail.modify or IMAP access.
_gmail = GoogleDesktopOAuth(
    "gmail",
    "Gmail",
    "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.compose",
    _validate_gmail,
)
authorize_url = _gmail.authorize_url
exchange = _gmail.exchange
access_token = _gmail.access_token
