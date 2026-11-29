-- Tageskarten-Kauf in der App (Erstnutzer) und Voralpsee-Tageskarte.

-- Patentart auf einzelne Gewässer der Kartengruppe beschränken (NULL = alle Gewässer der Karte).
ALTER TABLE permit_type ADD COLUMN IF NOT EXISTS water_keys text[];

-- Wann der Server ein Eventfrog-Ticket zum ersten Mal gesehen hat (für die Sofort-Freischaltung nach dem Kauf).
ALTER TABLE guest_order ADD COLUMN IF NOT EXISTS first_seen_at timestamptz NOT NULL DEFAULT now();

-- Kauf, der in der App begonnen wurde: Die App kennt die E-Mail vor dem Kauf und holt das Ticket danach ab.
CREATE TABLE IF NOT EXISTS purchase_claim (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  secret_hash text NOT NULL,
  email       text NOT NULL,
  buyer_name  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  claimed_at  timestamptz,
  person_id   uuid REFERENCES person(id)
);
CREATE INDEX IF NOT EXISTS purchase_claim_email ON purchase_claim (lower(email));

-- Startwert: Tageskarte Voralpsee. Gilt nur für den Voralpsee (aus der Karte «Aktive Fischer»).
-- Ticketart «*» = jedes Ticket aus der Eventfrog-Gruppe der Tageskarten, das keiner anderen Patentart zugeordnet ist.
INSERT INTO permit_type (name, kind, map_group, status, eventfrog_ticket_type, water_keys, description)
SELECT 'Tageskarte Voralpsee', 'tag', 'aktive', 'aktiv', '*', ARRAY['voralpsee'],
  'Tageskarte über Eventfrog (Gruppe «Tageskarten»). Gilt am Datum des Eventfrog-Events, nur am Voralpsee.'
WHERE NOT EXISTS (SELECT 1 FROM permit_type WHERE name = 'Tageskarte Voralpsee');
