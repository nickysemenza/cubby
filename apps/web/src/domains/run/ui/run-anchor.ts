import { createContext, useContext } from "react";

// Overview and Telemetry can show the same calls and repairs in Full Record's
// All tab. Keep links local to each copy and preserve the main trace's anchors.
export const RunAnchorPrefix = createContext("");
export const useRunAnchorPrefix = () => useContext(RunAnchorPrefix);
