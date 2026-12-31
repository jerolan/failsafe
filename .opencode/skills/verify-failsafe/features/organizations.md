# Organizations

1. Start the instance with `ENABLE_ORGANIZATION_CREATION=true`. Complete setup as Acme.
2. Open Projects in one tab. In another, open Organization, enter Beta under New organization and choose Create organization.
3. Check that the address ends in `/organizations/beta/issues`. Create a project called Shop in each tab. Compare the DSNs: they must differ.
4. In Beta, open Organization. Change the name and slug, save and reopen the previous address. Check that the new slug replaces the old one.
5. Choose Acme in Switch organization. Check the address and the original project DSN.

On a disposable organization, enter a wrong name, then the correct name and choose **Delete organization**. Check that its DSN returns 403 and a second session cannot open projects. As an owner, choose **Cancel deletion** within 24 hours from Organization settings or the empty account page. Send a fresh event and check that only the fresh event appears.
