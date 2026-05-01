/**
 * Cross-cutting constants: string colors (matching Rocksmith 2014's palette),
 * MIDI base notes for guitar/bass tunings, accidental spellings, and the
 * font stacks used by the highway canvases.
 */

// Rocksmith 2014 string colors, low E (s=0) → high E (s=5):
//   red, yellow, blue, orange, green, purple
export const STRING_COLORS = [
  "#e74c3c",
  "#f1c40f",
  "#3498db",
  "#f39c12",
  "#27ae60",
  "#bc66f4",
];

// Standard tuning open-string MIDI notes, low→high (index 0 = thickest).
// Guitar starts at E2 (40); bass is one octave lower starting at E1 (28).
export const GUITAR_BASE_MIDI = [40, 45, 50, 55, 59, 64]; // E2 A2 D3 G3 B3 E4
export const BASS_BASE_MIDI = [28, 33, 38, 43]; // E1 A1 D2 G2

export const NOTE_SHARPS = [
  "C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B",
];
export const NOTE_FLATS = [
  "C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B",
];

// UI sans-serif stack — used for labels, chord names, etc.
export const HIGHWAY_FONT =
  'Inter, system-ui, -apple-system, "Segoe UI", sans-serif';

// Monospace stack chosen for digit clarity at small sizes — every glyph
// occupies the same advance, so "10", "12", "22" render with consistent
// stroke weight and never look squeezed. Modern OS shells ship at least
// one of these out of the box.
export const FRET_FONT =
  'ui-monospace, "SF Mono", "Cascadia Mono", "Consolas", "Menlo", monospace';
