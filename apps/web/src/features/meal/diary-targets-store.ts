import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import { useCallback, useEffect, useState } from "react";

import type { DiaryTargets, DiaryTargetsByParty } from "./diary-model";

const STORAGE_KEY = "cubby.diary.targets.v1";

type StoredTargetValues = {
  kcal: number | null;
  protein: number | null;
  carbs: number | null;
  fat: number | null;
  fiber: number | null;
};

type StoredTargetsMap = Record<string, StoredTargetValues>;

function safeNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : null;
}

function readStoredTargets(): StoredTargetsMap {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    const out: StoredTargetsMap = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (!value || typeof value !== "object") continue;
      const record = value as Record<string, unknown>;
      out[key] = {
        kcal: safeNumber(record.kcal),
        protein: safeNumber(record.protein),
        carbs: safeNumber(record.carbs),
        fat: safeNumber(record.fat),
        fiber: safeNumber(record.fiber),
      };
    }
    return out;
  } catch {
    // SILENT: corrupted or blocked localStorage falls back to unset targets.
    return {};
  }
}

function writeStoredTargets(map: StoredTargetsMap) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch {
    // SILENT: private-browsing quota errors should never block logging.
  }
}

/**
 * Per-member daily macro targets.
 *
 * When the parent supplies `programTargets` (from the future Coaching Program
 * endpoint), those take precedence and are labeled `source: "program"`. Until
 * then, members can optionally enter local browser targets (`source: "local"`)
 * so remaining budgets, projections, and both-budgets portion balancing work
 * immediately without inventing silent defaults.
 */
export function useDiaryTargets(programTargets?: DiaryTargetsByParty) {
  const [localTargets, setLocalTargets] = useState<StoredTargetsMap>({});

  useEffect(() => {
    setLocalTargets(readStoredTargets());
  }, []);

  const targetsByParty: DiaryTargetsByParty = (() => {
    const merged: Record<string, DiaryTargets> = {};
    for (const [partyId, stored] of Object.entries(localTargets)) {
      merged[partyId] = { ...stored, source: "local" };
    }
    if (programTargets) {
      for (const [partyId, program] of Object.entries(programTargets)) {
        if (program) merged[partyId] = program;
      }
    }
    return merged;
  })();

  const saveLocalTarget = useCallback(
    (partyId: LedgerPartyShortcode, values: StoredTargetValues) => {
      setLocalTargets((previous) => {
        const next: StoredTargetsMap = {
          ...previous,
          [partyId]: values,
        };
        writeStoredTargets(next);
        return next;
      });
    },
    [],
  );

  const clearLocalTarget = useCallback((partyId: LedgerPartyShortcode) => {
    setLocalTargets((previous) => {
      const { [partyId]: _removed, ...rest } = previous;
      writeStoredTargets(rest);
      return rest;
    });
  }, []);

  return {
    targetsByParty,
    saveLocalTarget,
    clearLocalTarget,
  };
}
