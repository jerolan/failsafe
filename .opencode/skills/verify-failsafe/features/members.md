# Members

1. Complete setup and open **Members**. Check your email and **Owner (you)**. You cannot edit your own role.
2. At 360 px wide, tab to **Leave organization** and confirm. Expect the message that the only remaining owner or manager cannot leave. Reload and verify you still have access.
3. With another member present, choose **manager** next to their email and **Save role**. Reload and check their role. Sign in as that manager in another browser. Verify they cannot edit or remove an owner.
4. Keep the manager's Members tab open. As the owner, change the manager to **member**. In the other browser attempt a management action and check that it fails. Reload and verify only **Leave organization** remains.
5. As the owner, choose **Remove member** and confirm. The other browser must lose access on reload. Repeat with the member leaving voluntarily.

`e2e/tests/members.spec.ts` supplies the extra accounts until invitations are available.
