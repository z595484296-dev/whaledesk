import { createElement, useEffect, useRef, useState } from 'react';

type PulseValue = string | number | null | undefined;

function isValue(value: PulseValue) {
  if (typeof value === 'number') return Number.isFinite(value);
  return typeof value === 'string' && value.trim() !== '' && value.trim() !== '--';
}

/** 0 is idle. Alternating 1 and 2 replays the animation on the same element. */
export function useValuePulse(value: PulseValue): number {
  const previous = useRef(value);
  const [phase, setPhase] = useState(0);

  useEffect(() => {
    const before = previous.current;
    previous.current = value;
    if (!isValue(before) || !isValue(value) || Object.is(before, value)) {
      setPhase(0);
      return;
    }
    setPhase(current => current === 1 ? 2 : 1);
    const reset = setTimeout(() => setPhase(0), 460);
    return () => clearTimeout(reset);
  }, [value]);

  return phase;
}

/** Compare the displayed value so rounding never flashes an unchanged quote. */
export function PulsingValue({ children }: { children: string | number }) {
  const phase = useValuePulse(children);
  const className = phase === 2 ? 'wd-num-pulse wd-num-pulse-replay' : phase === 1 ? 'wd-num-pulse' : undefined;
  return createElement('span', { className }, children);
}
