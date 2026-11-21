CREATE TABLE recipe_versions (
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  id text NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  name text NOT NULL,
  servings double precision NOT NULL CHECK (servings > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (household_id, id, version)
);

CREATE TABLE recipe_ingredients (
  household_id text NOT NULL,
  recipe_id text NOT NULL,
  recipe_version integer NOT NULL,
  id text NOT NULL,
  position integer NOT NULL CHECK (position >= 0),
  kind text NOT NULL CHECK (kind IN ('product','recipe')),
  product_id text REFERENCES products(id),
  quantity double precision,
  unit text CHECK (unit IS NULL OR unit IN ('piece','g','kg','ml','l')),
  subrecipe_id text,
  subrecipe_version integer,
  subrecipe_servings double precision,
  PRIMARY KEY (household_id, recipe_id, recipe_version, id),
  UNIQUE (household_id, recipe_id, recipe_version, position),
  FOREIGN KEY (household_id, recipe_id, recipe_version)
    REFERENCES recipe_versions(household_id, id, version) ON DELETE CASCADE,
  CHECK (
    (kind='product'
      AND product_id IS NOT NULL
      AND quantity IS NOT NULL AND quantity > 0
      AND unit IS NOT NULL
      AND subrecipe_id IS NULL AND subrecipe_version IS NULL AND subrecipe_servings IS NULL)
    OR
    (kind='recipe'
      AND product_id IS NULL AND quantity IS NULL AND unit IS NULL
      AND subrecipe_id IS NOT NULL
      AND subrecipe_version IS NOT NULL AND subrecipe_version > 0
      AND subrecipe_servings IS NOT NULL AND subrecipe_servings > 0)
  )
);

CREATE TABLE recipe_substitutions (
  household_id text NOT NULL,
  recipe_id text NOT NULL,
  recipe_version integer NOT NULL,
  ingredient_id text NOT NULL,
  id text NOT NULL,
  position integer NOT NULL CHECK (position >= 0),
  product_id text NOT NULL REFERENCES products(id),
  quantity double precision NOT NULL CHECK (quantity > 0),
  unit text NOT NULL CHECK (unit IN ('piece','g','kg','ml','l')),
  status text NOT NULL CHECK (status IN ('exact','estimated')),
  provenance_kind text NOT NULL,
  provenance_reference text,
  provenance_note text,
  PRIMARY KEY (household_id, recipe_id, recipe_version, ingredient_id, id),
  UNIQUE (household_id, recipe_id, recipe_version, ingredient_id, position),
  FOREIGN KEY (household_id, recipe_id, recipe_version, ingredient_id)
    REFERENCES recipe_ingredients(household_id, recipe_id, recipe_version, id) ON DELETE CASCADE
);

CREATE INDEX recipe_versions_household_name
  ON recipe_versions(household_id, name, id, version);

CREATE INDEX recipe_ingredients_product
  ON recipe_ingredients(household_id, product_id)
  WHERE product_id IS NOT NULL;
