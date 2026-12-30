"""SQLite does 12 ms of work per result, including on fast CI machines."""
import os
import time

import sentry_sdk
from sentry_sdk.integrations.sqlalchemy import SqlalchemyIntegration
import sqlalchemy as db
from sqlalchemy.orm import Session, declarative_base, relationship, selectinload

Base = declarative_base()


class Team(Base):
    __tablename__ = 'teams'
    id = db.Column(db.Integer, primary_key=True)
    people = relationship('Person')


class Person(Base):
    __tablename__ = 'people'
    id = db.Column(db.Integer, primary_key=True)
    team = db.Column(db.Integer, db.ForeignKey('teams.id'))


engine = db.create_engine('sqlite://')
with engine.begin() as connection:
    connection.connection.create_function('work', 1, lambda n: time.sleep(.012) or n)
    connection.exec_driver_sql('create table teams(id integer primary key)')
    connection.exec_driver_sql('insert into teams values(1),(2),(3),(4),(5),(6)')
    connection.exec_driver_sql('create view people as select work(id) id, id team from teams')

# Start instrumentation after schema setup. SDK 3 streams standalone SQL too.
sentry_sdk.init(dsn=os.environ['SENTRY_DSN'], integrations=[SqlalchemyIntegration()], traces_sample_rate=1)
for mode in ['lazy', 'literal', 'eager']:
    operation = (sentry_sdk.start_transaction(name=mode, op='request') if sentry_sdk.VERSION.startswith('1.')
                 else sentry_sdk.start_span(name=mode, attributes={"sentry.op": "request"}))
    with Session(engine) as session, operation:
        query = db.select(Team)
        if mode == 'eager':
            query = query.options(selectinload(Team.people))
        for team in session.scalars(query).all():
            if mode == 'literal':
                session.scalars(db.select(Person).where(Person.team == db.literal_column(str(team.id)))).one()
            else:
                assert len(team.people) == 1
sentry_sdk.flush(10)
