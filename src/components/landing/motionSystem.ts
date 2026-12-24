import { useState, useEffect, useCallback } from 'react';
import { Transition, MotionValue, useTransform } from 'motion/react';

const REDUCE_MOTION_STORAGE_KEY = 'havn-reduce-motion';
const MOTION_PREFERENCE_EVENT = 'havn-motion-preference-change';

/**
 * Reads the visitor's explicit Reduce Motion preference from localStorage.
 * Always defaults to `false` (cinematic animations enabled) in both dev and prod.
 */
export function getExplicitReduceMotion(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(REDUCE_MOTION_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

export function setExplicitReduceMotion(enabled: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(REDUCE_MOTION_STORAGE_KEY, String(enabled));
  } catch {
    // Ignore storage errors in restricted browsing contexts
  }
  window.dispatchEvent(new CustomEvent<boolean>(MOTION_PREFERENCE_EVENT, { detail: enabled }));
}

export function useMotionPreference() {
  const [reduceMotion, setReduceMotionState] = useState<boolean>(() => getExplicitReduceMotion());

  useEffect(() => {
    const syncPreference = () => setReduceMotionState(getExplicitReduceMotion());
    const handleCustom = (e: Event) => {
      const detail = (e as CustomEvent<boolean>).detail;
      setReduceMotionState(typeof detail === 'boolean' ? detail : getExplicitReduceMotion());
    };

    window.addEventListener(MOTION_PREFERENCE_EVENT, handleCustom);
    window.addEventListener('storage', syncPreference);
    return () => {
      window.removeEventListener(MOTION_PREFERENCE_EVENT, handleCustom);
      window.removeEventListener('storage', syncPreference);
    };
  }, []);

  const setReduceMotion = useCallback((next: boolean) => {
    setExplicitReduceMotion(next);
    setReduceMotionState(next);
  }, []);

  return { reduceMotion, setReduceMotion };
}

/**
 * Premium quintic-style deceleration curve.
 * Calibrated for calm, technical, high-end motion with zero bouncy overshoot.
 */
export const EASE_PREMIUM: [number, number, number, number] = [0.16, 1, 0.3, 1];

/**
 * Standard transition configurations across the landing page motion system.
 */
export const TRANSITION_FAST: Transition = {
  duration: 0.45,
  ease: EASE_PREMIUM,
};

export const TRANSITION_NORMAL: Transition = {
  duration: 0.65,
  ease: EASE_PREMIUM,
};

export const TRANSITION_SLOW: Transition = {
  duration: 0.85,
  ease: EASE_PREMIUM,
};

/**
 * Viewport trigger configuration for subtle supporting reveals in natural flow.
 */
export const VIEWPORT_ONCE = {
  once: true,
  amount: 0.15,
};

export const VIEWPORT_SECTION = {
  once: true,
  amount: 0.1,
};

/**
 * Master Scene Timeline Intervals across the unified cinematic landing sequence.
 * Range: [0.00, 1.00] corresponding to master scroll container progress.
 */
export const SCENE_INTERVALS = {
  // Scene 1: Hero (Code to Cloud)
  HERO: {
    enter: 0.00,
    hold: 0.15,
    exit: 0.30,
  },
  // Scene 2: TechStrip (Supported DevOps Stacks Marquee)
  TECH_STRIP: {
    enter: 0.13,
    focus: 0.24,
    exit: 0.48,
  },
  // Scene 3: Features (Platform Capabilities Bento Grid)
  FEATURES: {
    enter: 0.34,
    focus: 0.46,
    exit: 0.78,
  },
  // Scene 4: WhyChooseUs & ProductTrust (Developer-First Philosophy)
  TRUST: {
    enter: 0.62,
    focus: 0.76,
    exit: 0.96,
  },
} as const;

/**
 * Hook to detect responsive desktop breakpoint and explicit visitor motion preference.
 * Cinematic animations are enabled by default in both development and production.
 */
export function useMotionEnvironment() {
  const { reduceMotion, setReduceMotion } = useMotionPreference();
  const [isDesktop, setIsDesktop] = useState<boolean>(() => {
    if (typeof window === 'undefined') return true;
    return window.innerWidth >= 768;
  });

  useEffect(() => {
    const handleResize = () => {
      const nextDesktop = window.innerWidth >= 768;
      setIsDesktop((prev) => (prev !== nextDesktop ? nextDesktop : prev));
    };

    window.addEventListener('resize', handleResize, { passive: true });
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  const isCinematicActive = isDesktop && !reduceMotion;

  return {
    isDesktop,
    prefersReduced: reduceMotion,
    reduceMotion,
    setReduceMotion,
    isCinematicActive,
  };
}

/**
 * Responsive scroll motion scale hook for natural flow sections.
 */
export function useMotionScale(): number {
  const { reduceMotion: shouldReduceMotion } = useMotionPreference();
  const [scale, setScale] = useState<number>(() => {
    if (typeof window === 'undefined') return 1;
    if (window.innerWidth < 640) return 0.4;
    if (window.innerWidth < 1024) return 0.65;
    return 1.0;
  });

  useEffect(() => {
    const handleResize = () => {
      const nextScale = window.innerWidth < 640 ? 0.4 : window.innerWidth < 1024 ? 0.65 : 1.0;
      setScale((prev) => (prev !== nextScale ? nextScale : prev));
    };

    window.addEventListener('resize', handleResize, { passive: true });
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  return shouldReduceMotion ? 0 : scale;
}

/**
 * Helper hook for responsive vertical scroll transforms.
 * Dynamically scales travel distances according to screen size and reduced motion.
 */
export function useResponsiveY(
  progress: MotionValue<number>,
  input: number[],
  output: number[],
  scale: number
): MotionValue<number> {
  const scaledOutput = output.map((val) => val * scale);
  return useTransform(progress, input, scaledOutput);
}
