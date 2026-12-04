import { useEffect, useRef, useState, type RefObject } from "react";
import { z } from "zod";

export const airplaySyncSchema = z.object({
  time: z.number().nonnegative(),
  /** 0 while paused. */
  rate: z.number().min(0).max(16),
  volume: z.number().min(0).max(1),
  muted: z.boolean(),
  /** A jump by the user, as opposed to a regular progress report. */
  seek: z.boolean(),
});
export type AirplaySync = z.infer<typeof airplaySyncSchema>;
export type AirplayApi = {
  pick(rect: { x: number; y: number; width: number; height: number }): Promise<void>;
  load(url: string | null): Promise<void>;
  sync(state: AirplaySync): Promise<void>;
  onEvent(fn: (event: string, value: boolean) => void): () => void;
};

/** Keeps the AirPlay device in step with the player, which stays in charge. */
export function useAirplay(
  video: RefObject<HTMLVideoElement | null>,
  url: string | null,
  sound: { volume: number; muted: boolean },
  onUnsupported: () => void,
  onError: (message: string) => void,
) {
  const api = window.desktop.airplay;
  const [used, setUsed] = useState(false),
    [active, setActive] = useState(false);
  const callbacks = useRef({ onUnsupported, onError });
  callbacks.current = { onUnsupported, onError };
  useEffect(
    () =>
      api?.onEvent((event, value) => {
        if (event === "active") setActive(value);
        if (event === "failed") callbacks.current.onUnsupported();
        if (event === "unavailable") {
          setUsed(false);
          callbacks.current.onError("AirPlay could not be started.");
        }
      }),
    [api],
  );
  useEffect(() => {
    if (used) void api?.load(url);
  }, [api, used, url]);
  useEffect(() => {
    const v = video.current;
    if (!api || !used || !v || !url) return;
    const send = (seek: boolean) =>
      void api
        .sync({
          time: v.currentTime,
          rate: v.paused ? 0 : v.playbackRate,
          volume: sound.volume,
          muted: sound.muted,
          seek,
        })
        .catch(() => {});
    const jump = () => send(true),
      report = () => send(false);
    const progress = setInterval(report, 1000);
    const events = ["play", "pause", "ratechange"];
    for (const event of events) v.addEventListener(event, report);
    v.addEventListener("seeking", jump);
    report();
    return () => {
      clearInterval(progress);
      for (const event of events) v.removeEventListener(event, report);
      v.removeEventListener("seeking", jump);
    };
  }, [api, used, active, url, sound.volume, sound.muted]);
  return {
    supported: !!api,
    active,
    /** Opens the system's list of AirPlay devices at the button. */
    pick: (button: HTMLElement) => {
      setUsed(true);
      const { x, y, width, height } = button.getBoundingClientRect();
      void api
        ?.load(url)
        .then(() => api.pick({ x, y, width, height }))
        .catch((e) => onError(String(e.message || e)));
    },
  };
}
