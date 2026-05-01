/**
 * Settings defaults and migration helpers. Older settings.json files (from
 * before favorites/playlists/string-flip were added) only had `psarcFolder`;
 * `normalizeSettings` fills in defaults so the rest of the app can rely on
 * every field being present.
 */
import type { Settings } from "./types";

export const DEFAULT_SETTINGS: Settings = {
  psarcFolder: null,
  lastPlayed: {},
  favorites: [],
  playlists: [],
  stringFlip: false,
  viewMode: "eof",
  viewScale: 1,
};

export function normalizeSettings(
  s: Partial<Settings> | null | undefined,
): Settings {
  // Defensive on viewMode: if a malformed file persisted something other
  // than the two valid values, snap back to "eof".
  const rawMode = s?.viewMode;
  const viewMode = rawMode === "eof" || rawMode === "gp" ? rawMode : "eof";
  const rawScale = s?.viewScale;
  const viewScale = typeof rawScale === "number" && isFinite(rawScale) && rawScale > 0
    ? rawScale
    : 1;
  return {
    psarcFolder: s?.psarcFolder ?? null,
    lastPlayed: s?.lastPlayed ?? {},
    favorites: s?.favorites ?? [],
    playlists: s?.playlists ?? [],
    stringFlip: s?.stringFlip ?? false,
    viewMode,
    viewScale,
  };
}
