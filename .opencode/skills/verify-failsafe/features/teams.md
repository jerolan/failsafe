# Teams

1. Create Shop, then open Teams and create `front-end`. Check that you belong to it.
2. Add Shop. Open Shop → Project settings. Check that both teams have access.
3. Open Organization, clear Open membership, save and reload. Check that the setting stays off. As an ordinary member outside the team, check that **Join #front-end** is unavailable. Reopen membership and verify that the member can join and leave.
4. Rename the team and delete it. Check that Shop still opens and the deleted team is absent.

`tests/teams.spec.ts` also checks personal tokens on another replica. `tests/organization-isolation.spec.ts` checks hidden data by route.

With a debug ID bundle from a pre-teams replica, open Organization. Check that a re-upload warning appears next to Open membership. A new organization without legacy uploads should have no warning.
