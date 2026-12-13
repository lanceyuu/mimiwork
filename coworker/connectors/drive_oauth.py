"""Google Drive desktop sign-in and renewal of read-only access for one account."""

from .browser_oauth import SignInError as SignInError
from .descriptors import _validate_google_drive
from .google_oauth import GoogleDesktopOAuth
from .google_oauth import client_config as client_config

_drive = GoogleDesktopOAuth(
    "google_drive",
    "Google Drive",
    "https://www.googleapis.com/auth/drive.readonly",
    _validate_google_drive,
)
authorize_url = _drive.authorize_url
exchange = _drive.exchange
access_token = _drive.access_token
