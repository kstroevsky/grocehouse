CREATE INDEX stock_movements_household_lot_history
  ON stock_movements(household_id, lot_id, occurred_at DESC, id DESC);
