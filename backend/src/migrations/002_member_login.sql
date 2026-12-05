-- Mitglieder-Login mit Benutzername (Vorname.Nachname) und Kennwort, Mitgliederliste aus Excel/CSV.
-- Personendaten aus dem Import liegen nur verschlüsselt vor (data_enc, AES-256-GCM); gesucht wird
-- über HMAC-Werte. Kennwörter sind mit scrypt gehasht.

ALTER TABLE person DROP CONSTRAINT IF EXISTS person_source_check;
ALTER TABLE person ADD CONSTRAINT person_source_check CHECK (source IN ('fairgate','eventfrog','app','demo','import'));

CREATE TABLE member_login (
  person_id          uuid PRIMARY KEY REFERENCES person(id) ON DELETE CASCADE,
  login_key          text NOT NULL UNIQUE,   -- HMAC des Benutzernamens (tolerant normalisiert)
  name_key           text NOT NULL,          -- HMAC von Vorname|Nachname (Wiedererkennung beim nächsten Import)
  street_key         text,                   -- HMAC der Strasse ohne Hausnummer (erste Prüfung)
  data_enc           text NOT NULL,          -- verschlüsselt: Vorname, Nachname, Strasse, E-Mail, Benutzername
  password_hash      text,                   -- scrypt; NULL = Kennwort noch nicht gesetzt
  password_set_at    timestamptz,
  setup_token_hash   text,                   -- kurzlebig nach erfolgreicher Strassen-Prüfung
  setup_expires_at   timestamptz,
  reset_code_hash    text,                   -- Code zum Zurücksetzen (E-Mail oder vom Vorstand)
  reset_expires_at   timestamptz,
  reset_attempts     int NOT NULL DEFAULT 0,
  failed_attempts    int NOT NULL DEFAULT 0,
  locked_until       timestamptz,
  imported_at        timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX member_login_name_key ON member_login (name_key);
