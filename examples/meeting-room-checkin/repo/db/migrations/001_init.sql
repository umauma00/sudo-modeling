CREATE TABLE rooms (
  id         SERIAL PRIMARY KEY,
  name       TEXT    NOT NULL UNIQUE,  -- 例: 7F-A
  floor      INTEGER NOT NULL,
  capacity   INTEGER NOT NULL
);

CREATE TABLE reservations (
  id              SERIAL PRIMARY KEY,
  room_id         INTEGER     NOT NULL REFERENCES rooms(id),
  organizer_email TEXT        NOT NULL,
  title           TEXT        NOT NULL,
  start_at        TIMESTAMPTZ NOT NULL,
  end_at          TIMESTAMPTZ NOT NULL,
  status          TEXT        NOT NULL DEFAULT 'active',  -- active | cancelled
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
