import { act, createElement, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useValuePulse } from './useValuePulse';

type Value = Parameters<typeof useValuePulse>[0];

describe('useValuePulse', () => {
  let root: Root | undefined;
  let phase: number;

  function Probe({ value }: { value: Value }) {
    phase = useValuePulse(value);
    return null;
  }

  function render(value: Value) {
    act(() => root!.render(createElement(StrictMode, null, createElement(Probe, { value }))));
    return phase;
  }

  function advance(ms: number) {
    act(() => { vi.advanceTimersByTime(ms); });
    return phase;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    // A null-rendering probe only needs a root event target and a document for focus tracking.
    const ownerDocument = Object.assign(new EventTarget(), { defaultView: { HTMLIFrameElement: class {} } });
    vi.stubGlobal('window', ownerDocument.defaultView);
    const fragment = Object.assign(new EventTarget(), { nodeType: 11, ownerDocument });
    root = createRoot(fragment as unknown as DocumentFragment);
  });

  afterEach(() => {
    act(() => root?.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('stays idle on mount and equal values, then resets 460 ms after a change', () => {
    expect(render(0)).toBe(0);
    expect(render(0)).toBe(0);
    expect(render(1)).toBe(1);
    expect(advance(250)).toBe(1);
    expect(render(1)).toBe(1);
    expect(advance(210)).toBe(0);
  });

  it('replays immediately and cancels the previous deadline', () => {
    render('10.00');
    expect(render('10.01')).toBe(1);
    advance(300);
    expect(render('10.02')).toBe(2);
    expect(advance(160)).toBe(2);
    expect(render('10.03')).toBe(1);
    expect(advance(459)).toBe(1);
    expect(advance(1)).toBe(0);
  });

  it('treats missing values as a break in the series', () => {
    for (const missing of [null, undefined, '', '--', NaN]) {
      expect(render(missing)).toBe(0);
      expect(render(12)).toBe(0);
      expect(render(13)).toBe(1);
    }
  });

  it('cleans up a pending flash on unmount', () => {
    render(1);
    render(2);
    act(() => root!.unmount());
    root = undefined;
    expect(vi.getTimerCount()).toBe(0);
    expect(() => advance(460)).not.toThrow();
  });
});
