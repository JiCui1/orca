-- One open draft/question per tracker item: older open versions of the same item are superseded by the newest.
UPDATE intake_items SET status = 'superseded'
WHERE status = 'open' AND outcome IN ('draft', 'ask')
  AND id NOT IN (SELECT MAX(id) FROM intake_items WHERE status = 'open' AND outcome IN ('draft', 'ask') GROUP BY source, item_id);
