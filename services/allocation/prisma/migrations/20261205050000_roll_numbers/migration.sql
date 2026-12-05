-- Roll numbers: R + 9 digits, from a sequence. Printed on the admit card and
-- used (with date of birth) to look up results.
CREATE SEQUENCE "roll_number_seq" START 100000001;

-- A volatile default is evaluated per existing row, so every existing
-- application gets its own roll number too.
ALTER TABLE "applications" ADD COLUMN "roll_number" TEXT NOT NULL
  DEFAULT ('R'::text || lpad((nextval('roll_number_seq'::regclass))::text, 9, '0'::text));

CREATE UNIQUE INDEX "applications_roll_number_key" ON "applications"("roll_number");
