-- What intake found while gathering context (brain lookups): JSON [{ref, url?, note}], shown with the item and added to the task.
ALTER TABLE intake_items ADD COLUMN context_json TEXT;
