import importlib.util
import json
import pathlib
import unittest
import urllib.parse
from unittest.mock import patch

SCRIPT = (
    pathlib.Path(__file__).resolve().parents[1]
    / "tools"
    / "get-google-refresh-token.py"
)
spec = importlib.util.spec_from_file_location("get_refresh_token", SCRIPT)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)


class AuthUrlTest(unittest.TestCase):
    def test_auth_url_has_offline_pkce_and_drive_file_scope(self):
        verifier, challenge = mod.pkce_pair()
        url = mod.build_auth_url(
            "client-123", "http://127.0.0.1:49152", "state-abc", challenge
        )
        params = urllib.parse.parse_qs(urllib.parse.urlparse(url).query)
        self.assertEqual(params["client_id"], ["client-123"])
        self.assertEqual(params["redirect_uri"], ["http://127.0.0.1:49152"])
        self.assertEqual(params["response_type"], ["code"])
        self.assertEqual(params["scope"], ["https://www.googleapis.com/auth/drive.file"])
        self.assertEqual(params["access_type"], ["offline"])
        self.assertEqual(params["prompt"], ["consent"])
        self.assertEqual(params["state"], ["state-abc"])
        self.assertEqual(params["code_challenge_method"], ["S256"])
        self.assertNotEqual(verifier, challenge)


class CallbackTest(unittest.TestCase):
    def test_parse_callback_returns_code(self):
        self.assertEqual(
            mod.parse_callback("/?code=4%2Fabc&state=s1", "s1"), "4/abc"
        )

    def test_parse_callback_rejects_wrong_state(self):
        with self.assertRaises(ValueError):
            mod.parse_callback("/?code=4%2Fabc&state=other", "s1")

    def test_parse_callback_surfaces_google_error(self):
        with self.assertRaises(ValueError):
            mod.parse_callback("/?error=access_denied&state=s1", "s1")


class ExchangeTest(unittest.TestCase):
    def test_exchange_posts_code_verifier_and_returns_tokens(self):
        captured = {}

        class FakeResponse:
            def __enter__(self):
                return self

            def __exit__(self, *_args):
                return False

            def read(self):
                return json.dumps(
                    {"access_token": "a", "refresh_token": "r"}
                ).encode()

        def fake_urlopen(request, timeout):
            captured["url"] = request.full_url
            captured["body"] = urllib.parse.parse_qs(request.data.decode())
            captured["timeout"] = timeout
            return FakeResponse()

        with patch.object(mod.urllib.request, "urlopen", fake_urlopen):
            tokens = mod.exchange_code(
                "code-1",
                "client-123",
                "secret-xyz",
                "http://127.0.0.1:49152",
                "verifier-1",
            )

        self.assertEqual(tokens["refresh_token"], "r")
        self.assertEqual(captured["url"], "https://oauth2.googleapis.com/token")
        self.assertEqual(captured["body"]["grant_type"], ["authorization_code"])
        self.assertEqual(captured["body"]["code_verifier"], ["verifier-1"])
        self.assertEqual(captured["body"]["redirect_uri"], ["http://127.0.0.1:49152"])


if __name__ == "__main__":
    unittest.main()
