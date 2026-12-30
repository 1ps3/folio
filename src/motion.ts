import { useCallback, useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';

/** True when the visitor has asked the OS or browser to reduce motion. */
export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** Smooth scrolling when motion is welcome, instant jump when reduced motion is active. */
export function scrollBehavior(): ScrollBehavior {
  return prefersReducedMotion() ? 'auto' : 'smooth';
}

/**
 * Two-tap confirmation state that disarms on an outside pointerdown or after `ms`
 * milliseconds (default 4.5s), avoiding fragile blur handlers on touch and keyboard.
 */
export function useArmedConfirm<E extends HTMLElement = HTMLDivElement>(ms = 4500): {
  armed: boolean;
  arm: () => void;
  disarm: () => void;
  containerRef: RefObject<E | null>;
} {
  const [armed, setArmed] = useState(false);
  const containerRef = useRef<E | null>(null);
  const timerRef = useRef<number | undefined>(undefined);

  const disarm = useCallback(() => {
    window.clearTimeout(timerRef.current);
    timerRef.current = undefined;
    setArmed(false);
  }, []);

  const arm = useCallback(() => {
    window.clearTimeout(timerRef.current);
    setArmed(true);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = undefined;
      setArmed(false);
    }, ms);
  }, [ms]);

  useEffect(() => {
    if (!armed) return;
    const onPointerDown = (e: PointerEvent) => {
      const container = containerRef.current;
      if (!container) return;
      if (e.target instanceof Node && container.contains(e.target)) return;
      disarm();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [armed, disarm]);

  useEffect(
    () => () => {
      window.clearTimeout(timerRef.current);
      timerRef.current = undefined;
    },
    []
  );

  return { armed, arm, disarm, containerRef };
}

/**
 * Keyed two-tap confirmation state for lists of removable items, disarming on an
 * outside pointerdown or after `ms` milliseconds (default 4.5s).
 */
export function useArmedConfirmKey<T extends string = string, E extends HTMLElement = HTMLDivElement>(ms = 4500): {
  armedKey: T | null;
  arm: (key: T) => void;
  disarm: () => void;
  isArmed: (key: T) => boolean;
  containerRef: RefObject<E | null>;
} {
  const [armedKey, setArmedKey] = useState<T | null>(null);
  const containerRef = useRef<E | null>(null);
  const timerRef = useRef<number | undefined>(undefined);

  const disarm = useCallback(() => {
    window.clearTimeout(timerRef.current);
    timerRef.current = undefined;
    setArmedKey(null);
  }, []);

  const arm = useCallback(
    (key: T) => {
      window.clearTimeout(timerRef.current);
      setArmedKey(key);
      timerRef.current = window.setTimeout(() => {
        timerRef.current = undefined;
        setArmedKey(null);
      }, ms);
    },
    [ms]
  );

  const isArmed = useCallback((key: T) => armedKey === key, [armedKey]);

  useEffect(() => {
    if (armedKey === null) return;
    const onPointerDown = (e: PointerEvent) => {
      const container = containerRef.current;
      if (!container) return;
      if (e.target instanceof Node && container.contains(e.target)) return;
      disarm();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [armedKey, disarm]);

  useEffect(
    () => () => {
      window.clearTimeout(timerRef.current);
      timerRef.current = undefined;
    },
    []
  );

  return { armedKey, arm, disarm, isArmed, containerRef };
}
