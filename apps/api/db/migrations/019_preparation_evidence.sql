CREATE TABLE recipe_preparation_evidence (
  preparation_id text PRIMARY KEY REFERENCES recipe_preparations(id) ON DELETE CASCADE,
  cost_status text NOT NULL CHECK (cost_status IN ('exact','incomplete')),
  cost_known_minor numeric NOT NULL CHECK (cost_known_minor >= 0),
  cost_total_minor numeric CHECK (cost_total_minor IS NULL OR cost_total_minor >= 0),
  cost_currency text NOT NULL CHECK (cost_currency='EUR'),
  cost_json jsonb NOT NULL,
  nutrition_status text NOT NULL CHECK (nutrition_status IN ('exact','estimated','incomplete')),
  nutrition_json jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
