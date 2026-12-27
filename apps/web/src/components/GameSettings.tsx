"use client";
// The gear button in the heading of a game page, with the player's settings for it: the sound when it is their turn and the size of the cards in the
// hand. They are kept in this browser. The size is a factor that the hand's CSS multiplies its card widths by (`--hand-scale`).
import { HAND_SCALE, useGameSettings } from "@/lib/gameSettings";
import { ting } from "@/lib/turnSound";
import { useEffect, useRef, useState } from "react";

export function GameSettings() {
  const {
    sound,
    setSound,
    handScale,
    setHandScale,
    confirmIrreversible,
    setConfirmIrreversible,
    notify,
    setNotify,
    animations,
    setAnimations,
    publicityTrack,
    setPublicityTrack,
  } = useGameSettings();
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLSpanElement>(null);

  // the animations of the board are switched off for the whole page with an attribute that the CSS looks at
  useEffect(() => {
    document.documentElement.dataset.anim = animations ? "on" : "off";
  }, [animations]);

  // the size of the cards in the hand, for the whole page
  useEffect(() => {
    document.documentElement.style.setProperty("--hand-scale", String(handScale));
  }, [handScale]);

  // the panel closes with a click outside it or with Escape
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent | TouchEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("touchstart", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("touchstart", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <span className="gamesettings" ref={box}>
      <button
        type="button"
        className="gearbtn"
        aria-label="Game settings"
        aria-expanded={open}
        title="Settings"
        onClick={() => setOpen(!open)}
      >
        ⚙
      </button>
      {open ? (
        // biome-ignore lint/a11y/useSemanticElements: a panel that opens beside its button, not a modal <dialog>
        <div className="settingspanel" role="dialog" aria-label="Game settings">
          <label className="switchrow">
            <span>Play a ting when it is my turn or a player joins my lobby</span>
            <input
              type="checkbox"
              role="switch"
              className="switch"
              checked={sound}
              aria-checked={sound}
              onChange={(e) => {
                setSound(e.target.checked);
                if (e.target.checked) ting(); // a sample of the sound
              }}
            />
          </label>
          <label className="switchrow">
            <span>Show the publicity track (it is the last panel of the right column)</span>
            <input
              type="checkbox"
              role="switch"
              className="switch"
              checked={publicityTrack}
              aria-checked={publicityTrack}
              onChange={(e) => setPublicityTrack(e.target.checked)}
            />
          </label>
          <label className="switchrow">
            <span>Short animations on the board (they are off anyway if your device asks for less motion)</span>
            <input
              type="checkbox"
              role="switch"
              className="switch"
              checked={animations}
              aria-checked={animations}
              onChange={(e) => setAnimations(e.target.checked)}
            />
          </label>
          <label className="switchrow">
            <span>Notify me when it is my turn or a player joins my lobby, and this tab is in the background</span>
            <input
              type="checkbox"
              role="switch"
              className="switch"
              checked={notify}
              aria-checked={notify}
              onChange={async (e) => {
                const on = e.target.checked;
                if (on && typeof Notification !== "undefined" && Notification.permission === "default") {
                  try {
                    await Notification.requestPermission(); // the browser asks once; without it nothing is shown
                  } catch {
                    // not available
                  }
                }
                setNotify(on);
              }}
            />
          </label>
          <label className="switchrow">
            <span>Ask me to confirm a move that cannot be undone</span>
            <input
              type="checkbox"
              role="switch"
              className="switch"
              checked={confirmIrreversible}
              aria-checked={confirmIrreversible}
              onChange={(e) => setConfirmIrreversible(e.target.checked)}
            />
          </label>
          <label className="stack">
            <span>
              Size of the cards in my hand <b>{Math.round(handScale * 100)}%</b>
            </span>
            <input
              type="range"
              min={HAND_SCALE.min}
              max={HAND_SCALE.max}
              step={HAND_SCALE.step}
              value={handScale}
              onChange={(e) => setHandScale(Number(e.target.value))}
              aria-label="Size of the cards in my hand"
            />
          </label>
          <button type="button" className="secondary small" onClick={() => setHandScale(1)} disabled={handScale === 1}>
            Reset the size
          </button>
        </div>
      ) : null}
    </span>
  );
}
