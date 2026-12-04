/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installNumberInputGuard } from '../numberInputGuard';

describe('number input guard', () => {
  let uninstall: () => void;
  let scroller: HTMLDivElement;
  let numberInput: HTMLInputElement;
  let textInput: HTMLInputElement;

  beforeEach(() => {
    document.body.innerHTML = `<div id="scroller" style="overflow-y: auto"><input id="n" type="number" value="5"><input id="t" type="text"></div>`;
    scroller = document.getElementById('scroller') as HTMLDivElement;
    numberInput = document.getElementById('n') as HTMLInputElement;
    textInput = document.getElementById('t') as HTMLInputElement;
    // jsdom has no layout: make the container scrollable.
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 2000 });
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 });
    (scroller as any).scrollBy = vi.fn();
    uninstall = installNumberInputGuard(window);
  });

  afterEach(() => {
    uninstall();
    document.body.innerHTML = '';
  });

  const wheel = (target: Element, init: WheelEventInit = { deltaY: 120 }) => {
    const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(event);
    return event;
  };
  const key = (target: Element, name: string) => {
    const event = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true });
    target.dispatchEvent(event);
    return event;
  };

  it('stops the wheel stepping a focused number input and scrolls its container instead', () => {
    numberInput.focus();
    expect(wheel(numberInput).defaultPrevented).toBe(true);
    expect(scroller.scrollBy).toHaveBeenCalledWith({ left: 0, top: 120 });
    // Focus, and so any unsaved draft, stays in the input.
    expect(document.activeElement).toBe(numberInput);
  });

  it('scales line-based wheel deltas to pixels', () => {
    numberInput.focus();
    wheel(numberInput, { deltaY: 3, deltaMode: 1 });
    expect(scroller.scrollBy).toHaveBeenCalledWith({ left: 0, top: 48 });
  });

  it('leaves the wheel alone over an unfocused number input and over other elements', () => {
    expect(wheel(numberInput).defaultPrevented).toBe(false);
    textInput.focus();
    expect(wheel(textInput).defaultPrevented).toBe(false);
    expect(scroller.scrollBy).not.toHaveBeenCalled();
  });

  it('stops ArrowUp and ArrowDown stepping a number input, and only that', () => {
    expect(key(numberInput, 'ArrowUp').defaultPrevented).toBe(true);
    expect(key(numberInput, 'ArrowDown').defaultPrevented).toBe(true);
    expect(key(numberInput, 'ArrowLeft').defaultPrevented).toBe(false);
    expect(key(numberInput, '5').defaultPrevented).toBe(false);
    expect(key(textInput, 'ArrowDown').defaultPrevented).toBe(false);
  });

  it('still lets components handle the arrow keys, e.g. to move between cells', () => {
    const moveToNextCell = vi.fn();
    numberInput.addEventListener('keydown', (event) => { if (event.key === 'ArrowDown') moveToNextCell(); });
    key(numberInput, 'ArrowDown');
    expect(moveToNextCell).toHaveBeenCalledTimes(1);
  });

  it('stops guarding once uninstalled', () => {
    uninstall();
    numberInput.focus();
    expect(wheel(numberInput).defaultPrevented).toBe(false);
    expect(key(numberInput, 'ArrowUp').defaultPrevented).toBe(false);
    uninstall = () => {};
  });
});
