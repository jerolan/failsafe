# Teams

1. Create Shop, then open Teams and create `front-end`. Check that you belong to it.
2. Add Shop. Open Shop → Project settings. Check that both teams have access.
3. Open Organization, clear Open membership, save and reload. Check that the setting stays off.
4. Rename the team and delete it. Check that Shop still opens and the deleted team is absent.

`tests/teams.spec.ts` also checks personal tokens on another replica. `tests/organization-isolation.spec.ts` checks hidden data by route.
