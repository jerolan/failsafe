# Members

1. Complete setup and open **Members**. Check your email and **Owner (you)**. You cannot edit your own role.
2. At 360 px wide, tab to **Leave organization** and confirm. Expect the message that the only remaining owner or manager cannot leave. Reload and verify you still have access.
3. With another member present, choose **manager** next to their email and **Save role**. Reload and check their role. Sign in as that manager in another browser. Verify they cannot edit or remove an owner.
4. Keep the manager's Members tab open. As the owner, change the manager to **member**. In the other browser attempt a management action and check that it fails. Reload and verify only **Leave organization** remains.
5. As the owner, choose **Remove member** and confirm. The other browser must lose access on reload. Repeat with the member leaving voluntarily.

To get another member, follow **Invite by link**. Automated proof: `cd e2e && npx playwright test members invitations`.

## Invite by link

1. In Members, enter an unused address, select a role and team, and choose Invite member. Check the delivery message and pending expiry. Verify the selected team on the pending invitation.
2. Copy the link privately. Choose New link and verify the first link is unavailable. Avoid recording the link in screenshots or logs.
3. Open the replacement in a signed-out browser. Register with the invited address. Refresh Members in the original tab and check the email and role. In the new session open Teams and verify membership in the selected team.
4. Invite an existing user. Check the wrong-account instructions, then switch accounts, log in and accept. Cancel another invitation and verify its link no longer works.
