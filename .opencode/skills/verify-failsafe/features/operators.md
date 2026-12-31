# Operator pages

1. Complete setup and sign in. At 360 px in dark mode, use Tab and Enter to open **Operator**. Check **System** shows configuration states without values for credentials or the setup code.
2. Open **Users**, search for the email used at setup and verify the setup account has operator access. Try removing that access on a disposable instance with a single operator. Expect a refusal.
3. Open **Organizations**, search by slug and inspect the members. Check that your own role cannot be changed.
4. With a second test user, cancel **Suspend** once, then confirm it. Check a second browser loses access. Restore the user and sign in again. `e2e/tests/operator.spec.ts` also exercises the published upgrade and two-replica races.
