/**
 * Library grid — the home-screen card view of every song in the user's
 * folder. Each card has the cover art, song meta, an arrangement-pill
 * row, a "last played" badge, a favorite toggle, and a popover for
 * adding/removing from playlists.
 */
import { useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import type { LibraryEntry, Playlist } from "../types";
import { fmtDuration, fmtRelativeTime } from "../utils";

export function LibraryGrid({
  entries,
  onOpen,
  favorites,
  onToggleFavorite,
  playlists,
  onTogglePlaylist,
  lastPlayed,
}: {
  entries: LibraryEntry[];
  onOpen: (e: LibraryEntry) => void;
  favorites: string[];
  onToggleFavorite: (key: string) => void;
  playlists: Playlist[];
  onTogglePlaylist: (playlistName: string, key: string) => void;
  lastPlayed: Record<string, number>;
}) {
  const favSet = new Set(favorites);
  return (
    <div className="library-grid">
      {entries.map((e) => {
        const isFav = favSet.has(e.key);
        const playedAt = lastPlayed[e.key];
        return (
          <div
            key={e.psarcPath}
            className={`song-card ${e.error ? "song-card-error" : ""} ${
              e.error ? "" : "song-card-clickable"
            }`}
            onClick={() => !e.error && onOpen(e)}
            title={e.error ?? `${e.title} — ${e.artist}`}
          >
            <div className="song-card-overlay">
              <button
                className={`fav-btn ${isFav ? "active" : ""}`}
                onClick={(ev) => {
                  ev.stopPropagation();
                  onToggleFavorite(e.key);
                }}
                title={isFav ? "Remove from favorites" : "Add to favorites"}
              >
                {isFav ? "★" : "☆"}
              </button>
              {playlists.length > 0 && (
                <PlaylistAddMenu
                  playlists={playlists}
                  songKey={e.key}
                  onToggle={onTogglePlaylist}
                />
              )}
            </div>
            <div className="cover">
              {e.coverPath ? (
                <img src={convertFileSrc(e.coverPath)} alt="" loading="lazy" />
              ) : (
                <div className="cover-fallback">{e.title.slice(0, 1) || "?"}</div>
              )}
            </div>
            <div className="song-meta">
              <div className="song-title" title={e.title}>{e.title || "(unknown)"}</div>
              <div className="song-artist" title={e.artist}>{e.artist || "—"}</div>
              <div className="song-sub">
                {e.album && <span title={e.album}>{e.album}</span>}
                {e.year > 0 && <span>{e.year}</span>}
                <span>{fmtDuration(e.songLength)}</span>
                {playedAt && (
                  <span
                    className="song-last-played"
                    title={new Date(playedAt * 1000).toLocaleString()}
                  >
                    {fmtRelativeTime(playedAt)}
                  </span>
                )}
              </div>
              {e.arrangementNames.length > 0 && (
                <div className="song-arrs">
                  {e.arrangementNames.slice(0, 4).map((n) => (
                    <span key={n} className="arr-pill">{n}</span>
                  ))}
                </div>
              )}
              {e.error && <div className="song-error">⚠ {e.error}</div>}
            </div>
          </div>
        );
      })}
    </div>
  );
}

/**
 * Tiny popover for adding/removing a song from playlists. Click the "+"
 * button to expand the list of playlists with checkmarks for membership.
 */
function PlaylistAddMenu({
  playlists,
  songKey,
  onToggle,
}: {
  playlists: Playlist[];
  songKey: string;
  onToggle: (playlistName: string, key: string) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="playlist-add-menu" onClick={(e) => e.stopPropagation()}>
      <button
        className="playlist-add-btn"
        onClick={(e) => {
          e.stopPropagation();
          setOpen((v) => !v);
        }}
        title="Add to playlist"
      >
        +
      </button>
      {open && (
        <div className="playlist-popover">
          {playlists.map((p) => {
            const isIn = p.keys.includes(songKey);
            return (
              <button
                key={p.name}
                className={`playlist-popover-item ${isIn ? "active" : ""}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onToggle(p.name, songKey);
                }}
              >
                <span className="check">{isIn ? "✓" : ""}</span>
                <span>{p.name}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
