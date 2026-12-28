# Profile

1. Set up a disposable instance. Sign in with two browser contexts. Set one to 360 px wide and light mode.
2. Open **Profile**, enter a display name and `Asia/Kathmandu`, choose 24 hours, Dark and Most recent call last. Save. Reload the other browser and check the name, theme and session times. Open a multi-frame event and compare the event and raw trace.
3. End the other session. Reload it and check that it asks for a login. Sign in again, then change the password from the first browser. Only that browser should remain signed in.
4. Follow [operator recovery](../../../../docs/profile.md) against this instance. Keep the URL private. Submit a new password, then reopen the original URL and try again. Only the first submission works. Check that all browsers need to sign in again.
