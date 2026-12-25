-- Who confirmed a project's test setup: 'you' (orca project confirm-tests) or 'orca' (fixed rules, settings projects.auto_confirm_tests).
ALTER TABLE projects ADD COLUMN verify_confirmed_by TEXT;
