-- Mirror globalGtin for stored codes (UPC-E is expanded at input).
-- Keep the literal barcode index for legacy codes outside this global scope.
CREATE FUNCTION product_global_gtin(raw_code text) RETURNS text
LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE AS $$
DECLARE
  digits text := regexp_replace(raw_code, '[[:space:]-]', '', 'g');
  total integer := 0;
BEGIN
  IF length(digits) NOT IN (8, 12, 13, 14) OR digits ~ '[^0-9]' THEN
    RETURN NULL;
  END IF;
  digits := lpad(digits, 14, '0');
  IF digits ~ '^0(02|04|2)' OR digits ~ '^000000[02]' THEN
    RETURN NULL;
  END IF;
  FOR i IN 1..14 LOOP
    total := total + substr(digits, i, 1)::integer * CASE WHEN i % 2 = 1 THEN 3 ELSE 1 END;
  END LOOP;
  RETURN CASE WHEN total % 10 = 0 THEN digits END;
END;
$$;

-- Fail atomically on existing collisions. Reconcile from evidence before retrying.
CREATE UNIQUE INDEX products_global_gtin_unique ON products (product_global_gtin(barcode))
  WHERE product_global_gtin(barcode) IS NOT NULL;
