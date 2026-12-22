-- Purchase totals now leave out planned Expense lines; recompute every stored one.
INSERT INTO "DerivedDirtyTarget" (compute, "entityId", op, "dirtyAt")
VALUES ('sweep:purchase.readSnapshot', '00000000-0000-0000-0000-000000000000'::uuid, 'sweep', clock_timestamp())
ON CONFLICT (compute, "entityId") DO NOTHING;
