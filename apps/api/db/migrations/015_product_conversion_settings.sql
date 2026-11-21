CREATE TABLE product_conversion_edges (
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  product_id text NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  id text NOT NULL,
  from_unit text NOT NULL CHECK (from_unit IN ('piece','g','kg','ml','l')),
  to_unit text NOT NULL CHECK (to_unit IN ('piece','g','kg','ml','l')),
  factor double precision,
  status text NOT NULL CHECK (status IN ('exact','estimated','incomplete')),
  provenance_kind text NOT NULL,
  provenance_reference text,
  provenance_note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (household_id, product_id, id),
  CHECK (from_unit <> to_unit),
  CHECK (
    (status='incomplete' AND factor IS NULL)
    OR (status IN ('exact','estimated') AND factor IS NOT NULL AND factor > 0)
  )
);

CREATE TABLE product_unit_preferences (
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  product_id text NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  preferred_use_unit text CHECK (preferred_use_unit IS NULL OR preferred_use_unit IN ('piece','g','kg','ml','l')),
  preferred_shopping_unit text CHECK (preferred_shopping_unit IS NULL OR preferred_shopping_unit IN ('piece','g','kg','ml','l')),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (household_id, product_id)
);
