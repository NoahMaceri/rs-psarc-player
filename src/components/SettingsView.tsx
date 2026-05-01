/**
 * SettingsView — the dedicated settings page (one of the three top-level
 * views, alongside the library and the player). Holds everything the user
 * configures app-wide rather than per-song:
 *   - PSARC library folder (Choose / Change)
 *   - Default highway view (EOF / GP)
 *   - String order (Standard / Flipped)
 *   - Default zoom level
 *
 * All controls write through `onSettingsChange` so the debounced save in
 * App.tsx persists everything to disk. The player's in-session toggles for
 * view, zoom, and string-flip route to the same fields, so changes there
 * are reflected here on the way back.
 */
import type { Settings, ViewMode } from "../types";

export function SettingsView({
  settings,
  onSettingsChange,
  onChooseFolder,
  onBack,
}: {
  settings: Settings;
  onSettingsChange: (next: Settings) => void;
  onChooseFolder: () => Promise<void>;
  onBack: () => void;
}) {
  function update<K extends keyof Settings>(key: K, value: Settings[K]) {
    onSettingsChange({ ...settings, [key]: value });
  }

  return (
    <main className="app settings-page">
      <header className="settings-header">
        <button className="back-btn" onClick={onBack}>← Library</button>
        <h1>Settings</h1>
      </header>

      <section className="settings-section">
        <h2>Library</h2>
        <div className="settings-row">
          <label>PSARC folder</label>
          <div className="settings-row-control">
            <code className="folder-path" title={settings.psarcFolder ?? "(not set)"}>
              {settings.psarcFolder ?? "(no folder set)"}
            </code>
            <button onClick={onChooseFolder}>
              {settings.psarcFolder ? "Change…" : "Choose folder…"}
            </button>
          </div>
          <p className="settings-hint">
            Recursively scanned for <code>.psarc</code> files when you return
            to the library.
          </p>
        </div>
      </section>

      <section className="settings-section">
        <h2>Display</h2>

        <div className="settings-row">
          <label>Highway view</label>
          <div className="settings-radio-group">
            <label className="radio">
              <input
                type="radio"
                name="viewMode"
                checked={settings.viewMode === "eof"}
                onChange={() => update("viewMode", "eof" as ViewMode)}
              />
              <span>EOF — horizontal-scrolling tab highway</span>
            </label>
            <label className="radio">
              <input
                type="radio"
                name="viewMode"
                checked={settings.viewMode === "gp"}
                onChange={() => update("viewMode", "gp" as ViewMode)}
              />
              <span>GP — paginated Guitar-Pro-style tab</span>
            </label>
          </div>
        </div>

        <div className="settings-row">
          <label>String order</label>
          <div className="settings-radio-group">
            <label className="radio">
              <input
                type="radio"
                name="stringFlip"
                checked={!settings.stringFlip}
                onChange={() => update("stringFlip", false)}
              />
              <span>Standard — low E at the bottom</span>
            </label>
            <label className="radio">
              <input
                type="radio"
                name="stringFlip"
                checked={settings.stringFlip}
                onChange={() => update("stringFlip", true)}
              />
              <span>Flipped — low E at the top</span>
            </label>
          </div>
        </div>

        <div className="settings-row">
          <label htmlFor="settings-zoom">Default zoom</label>
          <div className="settings-row-control">
            <select
              id="settings-zoom"
              value={settings.viewScale}
              onChange={(e) => update("viewScale", Number(e.target.value))}
            >
              {[0.25, 0.5, 1, 1.5, 2].map((s) => (
                <option key={s} value={s}>
                  {s}× zoom
                </option>
              ))}
            </select>
          </div>
          <p className="settings-hint">
            1× is each view's comfortable default. The player has its own
            zoom dropdown for in-session changes.
          </p>
        </div>
      </section>
    </main>
  );
}
